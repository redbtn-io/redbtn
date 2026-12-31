import { normalizeRepos, repositoryFields, workspaceRepos } from './repositories';
import type { RescueDeps, RescueReport } from './rescue';
import { rescueDue } from './rescue-git';
import type { WorkspaceRepo, WorkspaceRepoStatus } from './types';
import { decideRepositoryChange, normalizePullRequestUrl } from '../permissions/workspace-grants';
import type { CapabilityProfile } from '../permissions/types';
import type { Db, Collection, Filter } from 'mongodb';
import { randomBytes } from 'node:crypto';
import {
  IWorkspace,
  IParkedCheckout,
  IWorkspaceCheckout,
  ICheckoutHistoryEntry,
  ICheckoutOptions,
  IReleaseOptions,
  CreateWorkspaceInput,
  WorkspaceNotFoundError,
  WorkspaceLockedError,
  WorkspaceLeaseLostError,
  WorkspaceVersionConflictError,
} from './types.js';
import {
  applyTierPolicy,
  clampMaxConcurrentCheckouts,
  workspaceTierPolicy,
} from './tiers.js';

const NANOID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

function generateRandomString(length: number): string {
  const bytes = randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i++) {
    result += NANOID_ALPHABET[bytes[i] & 0x3f];
  }
  return result;
}

export function generateWorkspaceId(): string {
  return `ws_${generateRandomString(12)}`;
}

export function generateCheckoutId(): string {
  return `chk_${generateRandomString(10)}`;
}

/**
 * 30 minutes, renewed every 60 s by the holder. The old 15-minute default was
 * shorter than real runs (Red Coder allows 50 tool iterations), so a second run
 * could check the same workspace out while the first was still writing.
 */
export const DEFAULT_LEASE_DURATION_MS = 30 * 60 * 1000;

/**
 * How long a node pin is worth following, in seconds. Matches the node-side
 * volume reaper's default TTL: past it the idle volume has been deleted, so the
 * pin points at a node with nothing warm on it.
 */
export const DEFAULT_WARM_TTL_SECONDS = 24 * 60 * 60;

/** A workspace's warm window in seconds: its own config, or the 24 h default. */
export function warmTtlSeconds(config?: { warmTtlSeconds?: number } | null): number {
  const configured = config?.warmTtlSeconds;
  return typeof configured === 'number' && configured > 0 ? configured : DEFAULT_WARM_TTL_SECONDS;
}

/**
 * The ceiling on a hot (parked-container) window, in seconds.
 *
 * An hour, because a parked runner is memory this node is holding for nobody,
 * and because the container keeps the registration token it was spawned with —
 * a park long enough to outlive that token buys a runner that cannot reconnect.
 */
export const MAX_HOT_IDLE_SECONDS = 60 * 60;

/**
 * A workspace's hot window in seconds: its own config, clamped to
 * 0..MAX_HOT_IDLE_SECONDS. Zero — the default — means the release destroys the
 * container as it always has.
 */
export function hotIdleSeconds(config?: { hotIdleSeconds?: number } | null): number {
  const configured = config?.hotIdleSeconds;
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) return 0;
  return Math.min(Math.floor(configured), MAX_HOT_IDLE_SECONDS);
}

export function generateEnvironmentId(): string {
  return `env_${generateRandomString(12)}`;
}

/**
 * How many finished checkouts a workspace remembers.
 *
 * Fifty is a few weeks of a busy workspace and a couple of kilobytes on the
 * document — enough for "did this ship?" without turning `agentWorkspaces` into
 * a run log. The cap is enforced by the `$slice` on the push, so it holds
 * whatever the document arrived with; nothing has to prune.
 */
export const CHECKOUT_HISTORY_LIMIT = 50;

export class WorkspaceRepository {
  private collectionName = 'agentWorkspaces';

  constructor(readonly db: Db) {}

  private get collection(): Collection<IWorkspace> {
    return this.db.collection<IWorkspace>(this.collectionName);
  }

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex({ workspaceId: 1 }, { unique: true });
    await this.collection.createIndex({ userId: 1, name: 1 }, { unique: true });
    await this.collection.createIndex({ 'activeCheckouts.checkoutId': 1 });
    await this.collection.createIndex({ 'activeCheckouts.checkoutKey': 1 });
    await this.collection.createIndex({ 'activeCheckouts.environmentId': 1 });
    await this.collection.createIndex({ 'checkoutHistory.rescue.status': 1 }, { sparse: true });
    await this.collection.createIndex({ 'activeCheckouts.leaseExpiresAt': 1 });
  }

  async createWorkspace(input: CreateWorkspaceInput): Promise<IWorkspace> {
    const now = new Date();
    const workspaceId = input.workspaceId || generateWorkspaceId();
    // Who is paying decides how long this workspace may stay warm, how long a
    // runner may stay parked for it, how many checkouts it may hold at once, and
    // how much snapshot history its releases leave behind.
    // A caller with no tier in hand gets the lowest policy — see ./tiers.ts.
    const policy = workspaceTierPolicy(input.accountTier);
    const tiered = applyTierPolicy(input.config, policy);
    // The node's redrun worker derives the real repository from its own
    // WORKSPACE_S3_* env; this field is informational. It carries no IP literal:
    // the endpoint is node configuration, not code (48a P2-6).
    const resticRepo =
      input.resticRepository ||
      `s3:${(process.env.WORKSPACE_S3_ENDPOINT || 's3-endpoint-unset').replace(/\/$/, '')}/${process.env.WORKSPACE_S3_BUCKET || 'workspaces'}/${workspaceId}`;

    // The legacy single-remote API also accepts non-GitHub remotes and older
    // branch names. Keep those in their original shape, outside the strict list.
    const repos = workspaceRepos(input.config);
    const fields = input.config?.repos === undefined && repos.length
      ? { gitRepoUrl: input.config?.gitRepoUrl?.trim(), gitBranch: repos[0].branch }
      : { ...repositoryFields(repos), ...(!repos.length ? { gitBranch: input.config?.gitBranch || 'main' } : {}) };
    const doc: IWorkspace = {
      workspaceId,
      userId: input.userId,
      name: input.name,
      description: input.description,
      resticRepository: resticRepo,
      currentSnapshotId: null,
      config: {
        dockerImage: input.config?.dockerImage || 'workspace-runner:latest',
        cpuLimit: input.config?.cpuLimit || '2.0',
        memLimit: input.config?.memLimit || '4096m',
        defaultCwd: '/workspace',
        ...fields,
        warmTtlSeconds: tiered.warmTtlSeconds,
        hotIdleSeconds: tiered.hotIdleSeconds,
        snapshotRetention: tiered.snapshotRetention,
      },
      stats: {
        snapshotSizeBytes: 0,
        lastSnapshotAt: null,
        fileCount: 0,
        totalRunCount: 0,
        totalComputeSeconds: 0,
      },
      version: 1,
      maxConcurrentCheckouts: clampMaxConcurrentCheckouts(input.maxConcurrentCheckouts, policy),
      activeCheckouts: [],
      createdAt: now,
      updatedAt: now,
    };

    await this.collection.insertOne(doc as any);
    return doc;
  }

  /** Lookup by the (userId, name) unique key — how a repo's managed workspace is found. */
  async findByName(userId: string, name: string): Promise<IWorkspace | null> {
    return (await this.collection.findOne({ userId, name } as Filter<IWorkspace>)) as IWorkspace | null;
  }

  /**
   * Record a repository and base branch on an existing workspace that has no
   * repository recorded and has never been used (no snapshot, no active
   * checkout). Runs as one atomic conditional update; returns null if the
   * workspace already has a repository, has been used, or no longer exists.
   */
  async bindRepositoryIfUnused(
    workspaceId: string,
    url: string,
    branch: string
  ): Promise<IWorkspace | null> {
    const now = new Date();
    const filter: Record<string, any> = {
      workspaceId,
      $and: [
        { $or: [
          { 'config.repos': { $size: 0 } },
          { 'config.repos': { $exists: false }, $or: [{ 'config.gitRepoUrl': null }, { 'config.gitRepoUrl': /^\s*$/ }] },
        ] },
        { $or: [{ currentSnapshotId: null }, { currentSnapshotId: /^\s*$/ }] },
        { 'activeCheckouts.0': { $exists: false } },
      ],
    };
    const doc = await this.collection.findOneAndUpdate(
      filter as Filter<IWorkspace>,
      {
        $set: {
          'config.repos': normalizeRepos([{ url, branch, path: '' }]),
          'config.gitRepoUrl': url,
          'config.gitBranch': branch,
          updatedAt: now,
        },
        $inc: { version: 1 },
      },
      { returnDocument: 'after' }
    );
    return (doc as IWorkspace | null) ?? null;
  }

  /** Change only the configuration. redRun reconciles files at the next open. */
  async updateRepositories(
    workspaceId: string, userId: string, input: WorkspaceRepo[], profile: CapabilityProfile,
  ): Promise<IWorkspace | null> {
    const current = await this.getWorkspace(workspaceId);
    if (!current || current.userId !== userId) return null;
    const repos = normalizeRepos(input);
    const decision = decideRepositoryChange(profile, workspaceId, workspaceRepos(current.config), repos);
    if (!decision.allowed) throw new Error(decision.reason);
    const fields = repositoryFields(repos);
    // A concurrent edit or checkout invalidates the list we authorized.
    return this.collection.findOneAndUpdate(
      { workspaceId, userId, version: current.version, 'activeCheckouts.0': { $exists: false } },
      {
        $set: { ...Object.fromEntries(Object.entries(fields).map(([key, value]) => ['config.' + key, value])), updatedAt: new Date() },
        // A parked container still has the previous folder layout.
        $unset: { parkedCheckout: '', ...(repos.length === 1 ? {} : { 'config.gitRepoUrl': '', 'config.gitBranch': '' }) } as const,
        $inc: { version: 1 },
      },
      { returnDocument: 'after' },
    );
  }

  async getWorkspace(workspaceId: string): Promise<IWorkspace | null> {
    return await this.collection.findOne({ workspaceId } as Filter<IWorkspace>);
  }

  /** Match the same principal used by findByName, including org:<id> runs. */
  async getWorkspaceForUser(workspaceId: string, userId: string | null): Promise<IWorkspace | null> {
    if (!userId) return null;
    const workspace = await this.collection.findOne({ workspaceId, userId });
    return workspace?.userId === userId ? workspace : null;
  }

  /** The checkout a run holds right now, as `<workspaceId>/<checkoutId>`. */
  async checkoutHeldBy(runId: string): Promise<string | null> {
    const held = { runId, leaseExpiresAt: { $gt: new Date() } };
    const workspace = await this.collection.findOne(
      { activeCheckouts: { $elemMatch: held } } as Filter<IWorkspace>,
      { projection: { workspaceId: 1, 'activeCheckouts.$': 1 } },
    );
    const checkout = workspace?.activeCheckouts?.[0];
    return checkout ? `${workspace.workspaceId}/${checkout.checkoutId}` : null;
  }

  async checkoutWorkspace(
    options: ICheckoutOptions
  ): Promise<{ workspace: IWorkspace; checkout: IWorkspaceCheckout }> {
    const {
      workspaceId,
      runId,
      workerId,
      checkoutKey = 'trunk',
      mode = 'exclusive',
      branch = mode === 'branch' ? `task/${checkoutKey}` : 'main',
      leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
    } = options;

    const existing = await this.getWorkspace(workspaceId);
    if (!existing || (options.userId !== undefined && existing.userId !== options.userId)) {
      throw new WorkspaceNotFoundError(workspaceId);
    }

    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const checkoutId = generateCheckoutId();
    const installId = `ws_${workspaceId}_${checkoutId}`;
    const volumeName = `ws_${workspaceId}_${checkoutId}_data`;
    const environmentId = generateEnvironmentId();

    const newCheckout: IWorkspaceCheckout = {
      ...(options.rescueOnRelease ? { rescueOnRelease: options.rescueOnRelease } : {}),
      checkoutId,
      checkoutKey,
      mode,
      branch,
      runId,
      workerId,
      environmentId,
      installId,
      volumeName,
      leaseExpiresAt,
      createdAt: now,
    };

    // Concurrency CAS filter:
    // 1. Workspace ID matches
    // 2. No active non-expired checkout has the SAME checkoutKey (idempotency)
    // 3. If requesting 'exclusive', no active non-expired checkout is 'exclusive'
    // 4. Total active checkouts is below maxConcurrentCheckouts
    // The comments used to claim "non-expired" filtering the filter did not
    // implement, so a single expired checkout blocked the workspace forever and
    // only a hand edit could free it (48a). These now genuinely ignore expired
    // checkouts: an expired lease holds nothing.
    const filter: Record<string, any> = {
      workspaceId,
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      activeCheckouts: {
        $not: { $elemMatch: { checkoutKey, leaseExpiresAt: { $gt: now } } },
      },
      $expr: {
        $lt: [
          {
            $size: {
              $filter: {
                input: '$activeCheckouts',
                as: 'c',
                cond: { $gt: ['$$c.leaseExpiresAt', now] },
              },
            },
          },
          '$maxConcurrentCheckouts',
        ],
      },
    };

    if (mode === 'exclusive') {
      filter.$and = [
        {
          activeCheckouts: {
            $not: { $elemMatch: { mode: 'exclusive', leaseExpiresAt: { $gt: now } } },
          },
        },
      ];
    }

    const doc = await this.collection.findOneAndUpdate(
      filter as Filter<IWorkspace>,
      {
        $push: { activeCheckouts: newCheckout } as any,
        $inc: { version: 1 },
        $set: { updatedAt: now },
      },
      { returnDocument: 'after' }
    );

    if (!doc) {
      throw new WorkspaceLockedError(
        `Cannot checkout workspace "${workspaceId}" with key "${checkoutKey}" (mode: ${mode}): slot busy, key active, or concurrency limit reached`
      );
    }

    return { workspace: doc, checkout: newCheckout };
  }

  /**
   * Record what the spawn produced: the environmentId the GATEWAY assigned (not
   * the one minted at checkout — see WorkspaceLifecycle), and the node that
   * holds the container and volume, so snapshot/reap can be routed back to it.
   */
  async bindCheckoutRuntime(
    workspaceId: string,
    checkoutId: string,
    runId: string,
    runtime: { environmentId: string; nodeId: string; containerName?: string; volumeName?: string; installId?: string; repos?: WorkspaceRepoStatus[] }
  ): Promise<void> {
    const now = new Date();
    const set: Record<string, any> = {
      'activeCheckouts.$[elem].environmentId': runtime.environmentId,
      'activeCheckouts.$[elem].nodeId': runtime.nodeId,
      updatedAt: now,
    };
    if (runtime.repos) set['activeCheckouts.$[elem].repos'] = runtime.repos;
    if (runtime.containerName) set['activeCheckouts.$[elem].containerName'] = runtime.containerName;
    if (runtime.volumeName) set['activeCheckouts.$[elem].volumeName'] = runtime.volumeName;
    // An ADOPTED checkout inherits the parked runner's install id: the
    // environment on the hub is registered under that one, and the freshly
    // minted id belongs to a container that was never started.
    if (runtime.installId) set['activeCheckouts.$[elem].installId'] = runtime.installId;

    const res = await this.collection.updateOne(
      { workspaceId, activeCheckouts: { $elemMatch: { checkoutId, runId } } } as Filter<IWorkspace>,
      { $set: set },
      { arrayFilters: [{ 'elem.checkoutId': checkoutId, 'elem.runId': runId }] }
    );

    if (res.matchedCount === 0) {
      throw new WorkspaceLeaseLostError(
        `Cannot bind runtime to checkout "${checkoutId}" on workspace "${workspaceId}": the checkout is gone`
      );
    }
  }

  /**
   * Record what this checkout shipped, on the checkout itself.
   *
   * The pull request is known exactly once — inside `workspace_ship`'s reply,
   * and again inside `workspace_merge`'s — and both are mid-checkout, long
   * before the release that writes the history entry. Parking it on the active
   * checkout is what lets the release copy it across without the two tools
   * having to know a history exists.
   *
   * A re-ship keeps the merge SHA only when it names the same PR. The
   * filtered unset tests the previous URL in the same atomic update.
   * Returns whether it landed: a checkout that has already been released (or
   * reaped) is not an error worth failing a successful push over, and the
   * callers treat a false as "nothing to record it on".
   */
  async noteCheckoutShip(
    workspaceId: string,
    checkoutId: string,
    pr: { prUrl?: string | null; mergedSha?: string | null }
  ): Promise<boolean> {
    if (!pr.prUrl) return false;
    if (pr.mergedSha) {
      // Merging is not shipping. Only annotate the PR this checkout actually
      // opened, atomically, even if a newer push races the merge.
      const url = normalizePullRequestUrl(pr.prUrl);
      if (!url) return false;
      const match = new RegExp('^' + url.replace(/\./g, '\\.') + '(?:[/?#]|$)', 'i');
      const result = await this.collection.updateOne(
        { workspaceId, activeCheckouts: { $elemMatch: { checkoutId, 'pr.url': match } } },
        { $set: { 'activeCheckouts.$.pr.mergedSha': pr.mergedSha, updatedAt: new Date() } },
      );
      return result.matchedCount > 0;
    }
    const res = await this.collection.updateOne(
      { workspaceId, activeCheckouts: { $elemMatch: { checkoutId } } },
      {
        $set: { 'activeCheckouts.$[elem].pr.url': pr.prUrl, updatedAt: new Date() },
        $addToSet: { 'activeCheckouts.$[elem].prUrls': pr.prUrl },
        $unset: { 'activeCheckouts.$[changed].pr.mergedSha': '' },
      },
      { arrayFilters: [
        { 'elem.checkoutId': checkoutId },
        { 'changed.checkoutId': checkoutId, 'changed.pr.url': { $ne: pr.prUrl } },
      ] }
    );
    return res.matchedCount > 0;
  }

  /**
   * Record the node whose docker daemon holds this workspace's named volume,
   * and how long that is worth following. Callers holding the workspace pass
   * `pinnedUntil` (they already know its warm window); without one it is read
   * from the stored config, so the older two-argument call still means
   * "pinned for the configured warm window from now".
   */
  async setWorkspaceNode(workspaceId: string, nodeId: string, pinnedUntil?: Date): Promise<void> {
    const now = new Date();
    let until = pinnedUntil;
    if (!until) {
      const doc = await this.collection.findOne(
        { workspaceId } as Filter<IWorkspace>,
        { projection: { config: 1 }, maxTimeMS: 5000 }
      );
      until = new Date(now.getTime() + warmTtlSeconds(doc?.config) * 1000);
    }
    await this.collection.updateOne(
      { workspaceId } as Filter<IWorkspace>,
      { $set: { nodeId, nodePinnedUntil: until, updatedAt: now } as any }
    );
  }

  /**
   * Forget where the volume lived. The node reports `volumeRemoved` when it
   * deletes the working copy: nothing warm is left there, so the pin has to go
   * with it or every later run pays a cold restore on that one node — or waits
   * out the spawn timeout on a queue nobody consumes, if the node has left. Any
   * parked runner went with the volume, so its record goes too.
   */
  async clearWorkspaceNode(workspaceId: string): Promise<void> {
    await this.collection.updateOne({ workspaceId } as Filter<IWorkspace>, {
      $unset: { nodeId: '', nodePinnedUntil: '', parkedCheckout: '' },
      $set: { updatedAt: new Date() },
    } as any);
  }

  /**
   * Remember the runner the node left alive, so the next acquire can go back to
   * it. It rides with the node pin: both describe what is still warm where, and
   * both are worthless the moment the node says otherwise.
   */
  async setParkedCheckout(workspaceId: string, parked: IParkedCheckout): Promise<void> {
    await this.collection.updateOne({ workspaceId } as Filter<IWorkspace>, {
      $set: { parkedCheckout: parked, updatedAt: new Date() } as any,
    });
  }

  /** Forget it — the park expired, was not adopted, or went with its volume. */
  async clearParkedCheckout(workspaceId: string): Promise<void> {
    await this.collection.updateOne({ workspaceId } as Filter<IWorkspace>, {
      $unset: { parkedCheckout: '' },
      $set: { updatedAt: new Date() },
    } as any);
  }

  async renewWorkspaceLease(
    workspaceId: string,
    checkoutId: string,
    runId: string,
    extensionMs = 15 * 60 * 1000
  ): Promise<void> {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + extensionMs);

    const res = await this.collection.updateOne(
      {
        workspaceId,
        activeCheckouts: {
          $elemMatch: { checkoutId, runId, rescueClaimed: { $ne: true } },
        },
      } as Filter<IWorkspace>,
      {
        $set: {
          'activeCheckouts.$[elem].leaseExpiresAt': leaseExpiresAt,
          updatedAt: now,
        },
      },
      {
        arrayFilters: [{ 'elem.checkoutId': checkoutId, 'elem.runId': runId }],
      }
    );

    if (res.matchedCount === 0) {
      throw new WorkspaceLeaseLostError(
        `Failed to renew lease for checkout "${checkoutId}" on workspace "${workspaceId}": lease lost or checkout completed`
      );
    }
  }

  /**
   * The history entry for a checkout that is about to be pulled.
   *
   * Read separately because the `$pull` that ends the checkout destroys the
   * only copy of its acquisition time, node and pull request; the write that
   * follows is still guarded on the checkout, so a checkout reaped between the
   * two reads as the conflict it already was rather than as a silent no-op.
   */
  private async buildHistoryEntry(
    workspaceId: string,
    checkoutId: string,
    runId: string,
    releasedAt: Date,
    options: IReleaseOptions,
    snapshotId: string | null
  ): Promise<ICheckoutHistoryEntry | null> {
    const doc = await this.collection.findOne(
      { workspaceId, activeCheckouts: { $elemMatch: { checkoutId, runId } } } as Filter<IWorkspace>,
      { projection: { activeCheckouts: 1 }, maxTimeMS: 5000 }
    );
    const checkout = doc?.activeCheckouts?.find(
      (c) => c.checkoutId === checkoutId && c.runId === runId
    );
    if (!checkout) return null;

    const acquiredAt = checkout.createdAt ? new Date(checkout.createdAt) : releasedAt;
    return {
      checkoutId,
      runId,
      mode: checkout.mode,
      checkoutKey: checkout.checkoutKey,
      branch: checkout.branch,
      ...(checkout.nodeId ? { nodeId: checkout.nodeId } : {}),
      acquiredAt,
      releasedAt,
      durationMs: Math.max(0, releasedAt.getTime() - acquiredAt.getTime()),
      outcome: options.outcome === 'error' ? 'error' : 'released',
      // A rescue tried later works from this entry: the repositories and
      // their base commits, and the volume it keeps.
      ...(options.rescue?.length ? { rescue: options.rescue, repos: checkout.repos ?? [], volumeName: checkout.volumeName } : {}),
      ...(options.volumeRemoved === true ? { volumeRemoved: true } : {}),
      ...(options.parked === true ? { parked: true } : {}),
      ...(snapshotId ? { snapshotId } : {}),
      ...(checkout.prUrls?.length ? { prUrls: checkout.prUrls } : {}),
      ...(checkout.pr?.url ? { pr: { ...checkout.pr } } : {}),
    };
  }

  async releaseWorkspace(options: IReleaseOptions): Promise<void> {
    const {
      workspaceId,
      checkoutId,
      runId,
      expectedVersion,
      commitTrunkSnapshot,
      snapshotMeta,
    } = options;
    const now = new Date();
    const snapshotId = commitTrunkSnapshot && snapshotMeta ? snapshotMeta.snapshotId : null;
    // Best effort, and deliberately so: a history that cannot be written must
    // never be the reason a checkout stays held. The release below is the part
    // that matters.
    const historyEntry = options.reopened ? null : await this.buildHistoryEntry(
      workspaceId,
      checkoutId,
      runId,
      now,
      options,
      snapshotId
    ).catch((err: Error) => {
      console.warn('[WorkspaceRepository] could not read the checkout for history:', err.message);
      return null;
    });

    const update: Record<string, any> = {
      $pull: { activeCheckouts: { checkoutId, runId } },
      $inc: {
        version: 1,
        'stats.totalRunCount': options.reopened ? 0 : 1,
        ...(snapshotMeta?.computeSeconds
          ? { 'stats.totalComputeSeconds': snapshotMeta.computeSeconds }
          : {}),
      },
      $set: { updatedAt: now },
      ...(historyEntry
        ? {
            $push: {
              checkoutHistory: { $each: [historyEntry], $slice: -CHECKOUT_HISTORY_LIMIT },
            },
          }
        : {}),
    };

    if (commitTrunkSnapshot && snapshotMeta) {
      update.$set['currentSnapshotId'] = snapshotMeta.snapshotId;
      update.$set['stats.snapshotSizeBytes'] = snapshotMeta.snapshotSizeBytes;
      update.$set['stats.fileCount'] = snapshotMeta.fileCount;
      update.$set['stats.lastSnapshotAt'] = now;
    }

    // What the forget pass cost the repository, recorded in the SAME update as
    // the snapshot it followed — one release is one write, so a workspace page
    // never shows a snapshot from this release beside a prune from the last.
    // Absent retention writes nothing at all: see IReleaseOptions.retention.
    if (options.retention) {
      const { removed } = options.retention;
      update.$set['stats.lastSnapshotRetentionAt'] = now;
      // null is "unknown", and only a whole count of zero or more is a count.
      update.$set['stats.lastSnapshotRetentionRemoved'] =
        typeof removed === 'number' && Number.isFinite(removed) && removed >= 0
          ? Math.floor(removed)
          : null;
    }

    // Guarded on the CHECKOUT, not on the document version. `version` is $inc'd
    // by every other checkout, by the reaper and by the UI's PATCH, so with
    // parallel branch checkouts a whole-document CAS was guaranteed to conflict
    // and the checkout then leaked forever, filling the workspace's slots
    // (48a P1-9). `expectedVersion` is accepted for callers that genuinely want
    // the stricter guard, but it is no longer required.
    const filter: Record<string, any> = {
      workspaceId,
      activeCheckouts: { $elemMatch: { checkoutId, runId } },
    };
    if (typeof expectedVersion === 'number' && options.enforceVersion) {
      filter.version = expectedVersion;
    }

    const res = await this.collection.updateOne(filter as Filter<IWorkspace>, update);

    if (res.matchedCount === 0) {
      throw new WorkspaceVersionConflictError(
        `Failed to release checkout "${checkoutId}" on workspace "${workspaceId}": no matching active checkout for this run`
      );
    }
  }

  /** Only while the rescue still waits: a later attempt never overwrites an earlier result. */
  async recordRescue(workspaceId: string, checkoutId: string, rescue: RescueReport[]): Promise<boolean> {
    const res = await this.collection.updateOne(
      { workspaceId, checkoutHistory: { $elemMatch: { checkoutId, 'rescue.status': 'waiting' } } } as Filter<IWorkspace>,
      { $set: { 'checkoutHistory.$.rescue': rescue, updatedAt: new Date() } } as any,
    );
    return res.modifiedCount === 1;
  }

  /** Only what is due: rescues waiting for a later try never fill the page. */
  async waitingRescues(now = Date.now()): Promise<Array<{ workspaceId: string; checkoutId: string }>> {
    const docs = await this.collection
      .find({
        'checkoutHistory.rescue': { $elemMatch: { status: 'waiting', nextTryAt: { $not: { $gt: new Date(now) } } } },
      } as Filter<IWorkspace>, { projection: { workspaceId: 1, checkoutHistory: 1 } })
      .limit(200).maxTimeMS(5000).toArray();
    return docs.flatMap(ws => (ws.checkoutHistory ?? [])
      .filter(h => h.rescue?.some(r => rescueDue(r, now)))
      .map(h => ({ workspaceId: ws.workspaceId, checkoutId: h.checkoutId })));
  }

  async reapStaleCheckouts(
    workspaceId?: string,
    options: { lanesOnly?: boolean; rescue?: RescueDeps } = {},
  ): Promise<{ reapedCount: number }> {
    const now = new Date();
    const query: Record<string, any> = {
      'activeCheckouts.leaseExpiresAt': { $lt: now },
    };
    if (workspaceId) query.workspaceId = workspaceId;
    if (options.lanesOnly) query.activeCheckouts = {
      $elemMatch: { leaseExpiresAt: { $lt: now }, rescueOnRelease: { $exists: true } },
    };

    const workspacesWithExpired = await this.collection
      .find(query)
      .limit(200)
      .maxTimeMS(5000)
      .toArray();
    let reapedCount = 0;

    for (const ws of workspacesWithExpired) {
      const expiredCheckouts = ws.activeCheckouts.filter(
        (c) => c.leaseExpiresAt < now && (!options.lanesOnly || c.rescueOnRelease)
      );
      if (expiredCheckouts.length === 0) continue;

      const expiredIds = [];
      for (const checkout of expiredCheckouts) {
        if (checkout.rescueOnRelease && checkout.nodeId && checkout.repos?.length) {
          // Only the owner of the expired lease can initiate rescue.
          const claimed = await this.collection.updateOne(
            { workspaceId: ws.workspaceId, activeCheckouts: { $elemMatch: {
              checkoutId: checkout.checkoutId, runId: checkout.runId, leaseExpiresAt: { $lt: now },
            } } } as Filter<IWorkspace>,
            { $set: {
              'activeCheckouts.$.leaseExpiresAt': new Date(Date.now() + DEFAULT_LEASE_DURATION_MS),
              'activeCheckouts.$.rescueClaimed': true,
            } },
          );
          if (claimed.modifiedCount !== 1) continue;
          // One checkout must never stop the sweep. A throw before the release
          // leaves the claim to expire, and the next sweep takes it again.
          try {
            const { endLane } = await import('./rescue');
            await endLane(this, options.rescue ?? { queue: (await import('./WorkspaceLifecycle')).bullLifecycleQueue }, ws, checkout);
            reapedCount++;
          } catch (err) {
            console.warn('[WorkspaceRepository] expired lane not ended', checkout.runId, (err as Error)?.message);
          }
        } else expiredIds.push(checkout.checkoutId);
      }
      if (!expiredIds.length) continue;
      const res = await this.collection.updateOne(
        { workspaceId: ws.workspaceId, version: ws.version },
        {
          $pull: {
            activeCheckouts: { checkoutId: { $in: expiredIds }, leaseExpiresAt: { $lt: now } },
          } as any,
          $inc: { version: 1 },
          $set: { updatedAt: now },
        }
      );

      if (res.modifiedCount > 0) {
        reapedCount += expiredIds.length;
      }
    }

    return { reapedCount };
  }

  async deleteWorkspace(workspaceId: string): Promise<boolean> {
    const res = await this.collection.deleteOne({ workspaceId });
    return res.deletedCount > 0;
  }
}
