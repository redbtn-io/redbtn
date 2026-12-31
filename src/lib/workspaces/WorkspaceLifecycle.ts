import { endLane, type RescueDeps, type RescueReport } from './rescue';
import { checkoutRepos, jobRepo, REPOSITORY_RENAMED, repositoryFields, stripRepoCredentials, workerRemote, workspaceRepos } from './repositories';
import type { WorkspaceRepo, WorkspaceRepoStatus } from './types';
/**
 * The workspace PRODUCER.
 *
 * Everything under src/lib/workspaces existed with zero non-test callers: the
 * redrun worker listened on `workspace-lifecycle` and nothing ever enqueued a
 * job, so the "consumer half" shipped and the subsystem never ran (48a). This is
 * the missing half.
 *
 *   acquire()  checkout (CAS)  →  enqueue workspace.spawn  →  wait for the
 *              container to REGISTER  →  adopt the environmentId the GATEWAY
 *              assigned  →  start renewing the lease
 *   release()  stop renewing  →  enqueue workspace.snapshot on the node that
 *              holds the volume  →  release the checkout
 *
 * Three tiers of warmth, each the previous one's fallback: the CONTAINER
 * survives a release for `config.hotIdleSeconds` and the next acquire adopts it
 * (no start, no registration); the VOLUME survives for `config.warmTtlSeconds`
 * and the next acquire reuses the working copy on that node; the SNAPSHOT
 * survives everything and is restored from object storage anywhere — for as
 * long as `config.snapshotRetention` says, which the release job carries to the
 * node so the backup and the forget happen in the same place.
 *
 * The engine never touches the docker socket. It talks to the per-node redrun
 * worker over BullMQ, which is the one process on each node that already holds
 * /var/run/docker.sock.
 */
import type { Db } from 'mongodb';
import { WorkspaceRepository, warmTtlSeconds, hotIdleSeconds } from './WorkspaceRepository.js';
import { createWorkspaceRegistrationToken } from './workspace-token.js';
import { resolveGithubInstallation } from './github-installations.js';
import { waitAtMost } from '../run/RunControlRegistry.js';
import { WorkspaceLeaseLostError, WorkspaceLockedError } from './types.js';
import type {
  IWorkspace,
  IWorkspaceCheckout,
  IParkedCheckout,
  IWorkspaceSnapshotRetention,
  IReleaseRetention,
  CheckoutMode,
} from './types.js';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Queue: BullQueue } = require('bullmq');

export const WORKSPACE_QUEUE = 'workspace-lifecycle';
/** Snapshot/reap must return to the node that holds the container and volume. */
export const workspaceNodeQueue = (nodeId: string) => `${WORKSPACE_QUEUE}--${nodeId}`;

/** Longer than a CLI step's realistic runtime, and renewed while the step runs. */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000;
export const LEASE_RENEW_INTERVAL_MS = 60 * 1000;
/**
 * How long a run waits for its workspace, every machine tried included. redRun
 * splits it, so a machine that stalls leaves time for another one.
 * WORKSPACE_SPAWN_TIMEOUT_MS overrides.
 */
const DEFAULT_SPAWN_TIMEOUT_MS = 10 * 60 * 1000;
export function spawnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.WORKSPACE_SPAWN_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 60_000 ? n : DEFAULT_SPAWN_TIMEOUT_MS;
}
/**
 * A machine drops a spawn this long before the wait for it ends, so the same
 * checkout is never coming up on two machines at once.
 */
const NODE_GIVES_UP_EARLY_MS = 10_000;

/** So many runs that wait for each other are looked at for the one that holds a checkout. */
const MAX_WAITING_RUNS = 10;
const REGISTER_TIMEOUT_MS = 3 * 60 * 1000;
const SNAPSHOT_TIMEOUT_MS = 15 * 60 * 1000;
/**
 * Bound on the teardown of a container the spawn already brought up but no
 * session will ever own. Shorter than a release: `skipSnapshot` makes it a
 * stop-and-remove, and the acquire that is failing behind it should not wait a
 * snapshot's worth of time to report why.
 */
const ORPHAN_TEARDOWN_TIMEOUT_MS = 2 * 60 * 1000;

export class WorkspaceSpawnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSpawnError';
  }
}

function connectionFromEnv(): { host: string; port: number; password?: string; username?: string; db?: number; tls?: object } {
  const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
  try {
    const parsed = new URL(url);
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const db = parsed.pathname && parsed.pathname !== '/' ? parseInt(parsed.pathname.slice(1), 10) : 0;
    return {
      host: parsed.hostname || 'localhost',
      port: parseInt(parsed.port || '6379', 10),
      ...(password && { password }),
      ...(username && { username }),
      ...(db && { db }),
      ...(parsed.protocol === 'rediss:' && { tls: {} }),
    };
  } catch {
    return { host: 'localhost', port: 6379 };
  }
}

/**
 * Workspace lifecycle jobs are consumed by the redRun workers, which are
 * shared by every redbtn release channel and listen on BullMQ's default
 * `bull` prefix. This deliberately does NOT follow BULLMQ_PREFIX /
 * REDBTN_CHANNEL (a beta webapp with BULLMQ_PREFIX=beta used to enqueue to
 * `beta:workspace-lifecycle`, which nothing consumes). Override only if redRun
 * itself moves: REDRUN_BULLMQ_PREFIX.
 */
export function redrunBullmqPrefix(): string {
  return (process.env.REDRUN_BULLMQ_PREFIX ?? '').trim() || 'bull';
}

const queues = new Map<string, any>();
function getQueue(name: string): any {
  const prefix = redrunBullmqPrefix();
  const key = `${prefix}:${name}`;
  if (!queues.has(key)) {
    queues.set(key, new BullQueue(name, { connection: connectionFromEnv(), prefix }));
  }
  return queues.get(key);
}

/** Injectable so tests never need Redis. */
export interface LifecycleQueue {
  runJob(queueName: string, jobName: string, data: Record<string, unknown>, timeoutMs: number): Promise<any>;
  /**
   * Whether any worker is consuming `queueName`. A node-scoped queue with no
   * consumer swallows the job until the spawn timeout, so placement asks before
   * it pins. Optional: a queue injected by an older caller cannot answer, and
   * an unanswerable probe keeps the pin rather than throwing warmth away.
   */
  hasWorkers?(queueName: string): Promise<boolean>;
  /**
   * Add a job and return. `runJob` waits for the result, which is right for a
   * spawn the caller cannot proceed without and wrong for fan-out work nobody
   * is waiting on (see workspace-destroy).
   */
  enqueue?(queueName: string, jobName: string, data: Record<string, unknown>): Promise<void>;
  /**
   * Every per-node workspace queue Redis knows about, discovered from the
   * BullMQ keyspace. The engine has no fleet registry of its own, so this is how
   * a fan-out finds nodes a workspace document never named.
   */
  listNodeQueues?(): Promise<string[]>;
}

export const bullLifecycleQueue: LifecycleQueue = {
  async runJob(queueName, jobName, data, timeoutMs) {
    const queue = getQueue(queueName);
    const job = await queue.add(jobName, data, {
      removeOnComplete: 200,
      removeOnFail: 500,
      attempts: 1,
    });
    const started = Date.now();
    // Poll rather than QueueEvents: one short-lived listener per spawn is a
    // connection per run, and the poll is bounded by the same timeout.
    for (;;) {
      const state = await job.getState();
      if (state === 'completed') return await job.returnvalue ?? (await queue.getJob(job.id!))?.returnvalue;
      if (state === 'failed') {
        const failed = await queue.getJob(job.id!);
        throw new WorkspaceSpawnError(
          `${jobName} failed on ${queueName}: ${failed?.failedReason || 'unknown reason'}`
        );
      }
      if (Date.now() - started > timeoutMs) {
        throw new WorkspaceSpawnError(`${jobName} on ${queueName} did not complete within ${timeoutMs}ms (state: ${state})`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  },

  async hasWorkers(queueName) {
    try {
      const workers = await getQueue(queueName).getWorkers();
      return Array.isArray(workers) && workers.length > 0;
    } catch {
      // Could not prove a consumer exists; treat the node as gone. The global
      // queue always has one, and a cold restore beats a five-minute timeout.
      return false;
    }
  },

  async enqueue(queueName, jobName, data) {
    // Retried, unlike the jobs above: nothing is waiting on the result, so a
    // node that is briefly unreachable should be tried again rather than lost.
    await getQueue(queueName).add(jobName, data, {
      removeOnComplete: 200,
      removeOnFail: 500,
      attempts: 3,
      backoff: { type: 'exponential', delay: 30_000 },
    });
  },

  async listNodeQueues() {
    const prefix = redrunBullmqPrefix();
    const pattern = `${prefix}:${WORKSPACE_QUEUE}--*:meta`;
    const found = new Set<string>();
    try {
      const client = await getQueue(WORKSPACE_QUEUE).client;
      let cursor = '0';
      do {
        const [next, keys]: [string, string[]] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        for (const key of keys) {
          const name = key.slice(prefix.length + 1, key.length - ':meta'.length);
          if (name.startsWith(`${WORKSPACE_QUEUE}--`)) found.add(name);
        }
      } while (cursor !== '0');
    } catch {
      // No Redis, or a keyspace this cannot walk. An empty list means "nothing
      // discovered", which every caller already has a fallback for.
      return [];
    }
    return [...found];
  },
};

/**
 * Everything the node needs to hand a running container back.
 *
 * Two callers compose this job: `WorkspaceSession.release`, at the end of a
 * healthy checkout, and `acquireWorkspace`, when something after the spawn
 * resolved leaves a container nobody owns. They MUST agree — a second,
 * hand-rolled version of this job is how the orphan gets left behind — so the
 * shape lives here and both go through `buildReleaseJobData`.
 */
export interface ReleaseJobInput {
  repos?: WorkspaceRepo[];
  workspaceId: string;
  checkoutId: string;
  mode: CheckoutMode;
  checkoutKey: string;
  /** True on the teardown paths: nothing worth keeping was produced. */
  skipSnapshot: boolean;
  /**
   * Keep the runner alive for the next checkout. Only a healthy release parks:
   * a checkout that died before it was handed out has no warm container to
   * offer, and parking one would leave the very orphan this is tearing down.
   */
  park?: { idleSeconds: number; environmentId: string };
  /** See `AcquireOptions.delegatedFromUserId`. Audit only; usually absent. */
  delegatedFromUserId?: string;
  /**
   * The forget policy the node applies after the backup — `config.snapshotRetention`,
   * resolved from the owner's tier at create.
   *
   * Absent on every workspace created before retention existed, and absent is
   * carried through as absent: the worker's old behaviour (keep everything) is
   * the only safe reading of a document that never agreed to a policy, and
   * substituting the FREE numbers would prune a paying account's history on a
   * guess. Those workspaces pick one up the next time their config is saved.
   *
   * `keepWithinDays: 0` travels verbatim and means "no time bound": the node
   * runs the forget with `--keep-last N` and no `--keep-within`.
   */
  snapshotRetention?: IWorkspaceSnapshotRetention;
}

/**
 * A retention the worker can actually act on, or nothing at all.
 *
 * `keepWithinDays: 0` is the one zero that passes: it is "no time bound, keep
 * the latest `keepLast`", and the worker turns it into a `restic forget` with
 * no `--keep-within` at all. Everything else — an absent half, a zero
 * `keepLast`, a string — is no policy, because a half-written one reaches the
 * node as `--keep-last undefined`.
 */
function usableRetention(
  value: IWorkspaceSnapshotRetention | null | undefined,
): IWorkspaceSnapshotRetention | null {
  if (!value || typeof value !== 'object') return null;
  const { keepLast, keepWithinDays } = value;
  const whole = (n: unknown, min: number): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= min;
  if (!whole(keepLast, 1) || !whole(keepWithinDays, 0)) return null;
  return { keepLast: Math.floor(keepLast), keepWithinDays: Math.floor(keepWithinDays) };
}

/**
 * The forget outcome a release may RECORD, read back off the job result.
 *
 * The result is JSON off a queue, not a type. A worker that predates the field
 * sends nothing, and anything that is not the policy it claims to have applied
 * is treated as nothing: the alternative is stamping a timestamp and a null over
 * the last real count on the strength of a malformed message.
 *
 * `removed` stays as it came when it is a whole count of zero or more — 0 is a
 * real "nothing was old enough" — and becomes null otherwise, which is what the
 * worker already means by "it ran, restic did not say".
 */
export function usableRetentionOutcome(value: unknown): IReleaseRetention | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { keepLast, keepWithinDays, removed } = value as Record<string, unknown>;
  const policy = usableRetention({ keepLast, keepWithinDays } as IWorkspaceSnapshotRetention);
  if (!policy) return null;
  const counted =
    typeof removed === 'number' && Number.isFinite(removed) && removed >= 0
      ? Math.floor(removed)
      : null;
  return { ...policy, removed: counted };
}

export function buildReleaseJobData(input: ReleaseJobInput): Record<string, unknown> {
  // Only a job that will actually back something up carries a forget policy: a
  // teardown release (`skipSnapshot`) adds no snapshot, so pruning on its way
  // past would delete history this release did nothing to earn.
  const retention = input.skipSnapshot ? null : usableRetention(input.snapshotRetention);
  const removeVolume = input.mode === 'branch';
  return {
    action: 'snapshot',
    ...(input.repos?.length ? { repos: input.repos } : {}),
    workspaceId: input.workspaceId,
    checkoutId: input.checkoutId,
    mode: input.mode,
    checkoutKey: input.checkoutKey,
    skipSnapshot: input.skipSnapshot,
    // A branch checkout's volume is that checkout's own working copy and dies
    // with it; trunk (exclusive) keeps it warm on the node for the next one.
    removeVolume,
    // Branch checkouts remove their volume on release and must never be parked.
    ...(!removeVolume && input.park && input.park.idleSeconds > 0 ? { park: input.park } : {}),
    ...(input.delegatedFromUserId ? { delegatedFromUserId: input.delegatedFromUserId } : {}),
    ...(retention ? { snapshotRetention: retention } : {}),
  };
}

/** A container the spawn job brought up, addressed the way its node expects. */
interface SpawnedContainer {
  repos: WorkspaceRepo[];
  nodeId: string;
  workspaceId: string;
  checkoutId: string;
  mode: CheckoutMode;
  checkoutKey: string;
  /** A lane's kept volume, opened again for its rescue: it outlives this container. */
  reopened?: boolean;
}

/**
 * Destroy a container that came up but will never be handed to a session.
 *
 * `acquireWorkspace`'s catch used to release the checkout in Mongo and nothing
 * else, on the reasoning that the worker destroys the container on any
 * spawn-side failure. True only for failures INSIDE the spawn job. Once spawn
 * has RESOLVED the container is up and the node considers it delivered, so a
 * registration timeout — or anything else on the way to returning the session —
 * left it running with no run attached (prod 2026-09-15, ws_is8EX3zJRoEh/
 * chk_zdj49o23Sc, removed by hand).
 *
 * Failures here are swallowed. The Mongo release MUST still happen: a leaked
 * container is bad, a leaked container plus a workspace locked against every
 * future run is worse.
 */
async function teardownOrphanedSpawn(
  queue: LifecycleQueue,
  spawned: SpawnedContainer,
  reason: string,
  delegatedFromUserId?: string
): Promise<void> {
  console.error(
    `[acquireWorkspace] ${spawned.workspaceId}/${spawned.checkoutId}: ${reason} — the container is already up on ${spawned.nodeId}; tearing it down before releasing the checkout`
  );
  try {
    await queue.runJob(
      workspaceNodeQueue(spawned.nodeId),
      'snapshot',
      {
        ...buildReleaseJobData({
          repos: spawned.repos,
          workspaceId: spawned.workspaceId,
          checkoutId: spawned.checkoutId,
          mode: spawned.mode,
          checkoutKey: spawned.checkoutKey,
          skipSnapshot: true,
          ...(delegatedFromUserId ? { delegatedFromUserId } : {}),
        }),
        ...(spawned.reopened ? { removeVolume: false } : {}),
      },
      ORPHAN_TEARDOWN_TIMEOUT_MS
    );
  } catch (err) {
    console.error(
      `[acquireWorkspace] ${spawned.workspaceId}/${spawned.checkoutId}: teardown on ${spawned.nodeId} failed; releasing the checkout anyway:`,
      err
    );
  }
}

/** The Environment the GATEWAY created when the runner registered. */
export interface EnvironmentLookup {
  findByInstallId(userId: string, installId: string): Promise<{ environmentId: string } | null>;
}

export function mongoEnvironmentLookup(db: Db): EnvironmentLookup {
  return {
    async findByInstallId(userId, installId) {
      const doc = await db
        .collection('environments')
        .findOne(
          { userId, installId },
          { projection: { environmentId: 1 }, maxTimeMS: 5000 }
        );
      return doc?.environmentId ? { environmentId: doc.environmentId as string } : null;
    },
  };
}

export interface AcquireOptions {
  rescueOnRelease?: boolean | 'retain';
  /**
   * Open a lane's kept volume again for its rescue, on its machine: the spawn
   * gets no repositories and no branch, so nothing in the folder is fetched,
   * refreshed or checked out, and the runner is never parked.
   */
  reopen?: boolean;
  userId?: string;
  /** Recheck the actual document after waiting for a slot, before spawning. */
  authorize?: (workspace: IWorkspace) => void;
  workspaceId: string;
  runId: string;
  workerId: string;
  checkoutKey?: string;
  mode?: CheckoutMode;
  leaseDurationMs?: number;
  apiUrl?: string;
  /**
   * Pin the spawn to one node's queue, unconditionally. Left unset, placement
   * prefers the node that last spawned this workspace (recorded on the
   * document): the named volume lives there, so going back to it reuses the
   * working copy instead of restoring the whole repository from object storage.
   * That preference holds only while the pin is warm and the node still has a
   * worker — otherwise, and by default, the job goes to the global queue, where
   * any provisioned node may take it.
   */
  nodeId?: string;
  /**
   * Run-as-caller delegation (docs/RUN-AS-CALLER-DELEGATION-SPEC.md): the
   * OWNER of the automation, on a run that executes as somebody else.
   *
   * AUDIT ONLY, and deliberately not an identity. Every identity decision on
   * this path already reads `workspace.userId` — which IS the caller, because
   * `workspace_for_repo` created the workspace under
   * `resolveRunUserId` — so the spawn's `ownerUserId` and the installation the
   * hub resolves are the caller's without this field existing. It rides along
   * so the worker can say in one log line whose automation a caller's
   * container came from; nothing resolves against it.
   */
  delegatedFromUserId?: string;
  /**
   * How long to wait for a slot when every one of the workspace's is taken.
   * 0 (the default) fails at once. A slot comes free when another run ends, or
   * when the lease of a dead one runs out.
   */
  waitForSlotMs?: number;
  /** Stops the wait. */
  signal?: AbortSignal;
  /**
   * The run that started the given one and waits for it (`waitedForBy` in
   * run/waiting.ts). Asked right before the spawn: the wait can end earlier.
   */
  waitedForBy?: (runId: string) => Promise<string | null>;
}

export interface AcquiredWorkspace {
  repos?: WorkspaceRepoStatus[];
  workspace: IWorkspace;
  checkout: IWorkspaceCheckout;
  /** The environmentId the gateway assigned. NOT the one minted at checkout. */
  environmentId: string;
  nodeId: string;
  containerName: string;
  volumeName: string;
  reopened?: boolean;
  /** A reopening found no volume (redRun created or restored one). */
  volumeMissing?: boolean;
}

export class WorkspaceSession {
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private released = false;
  /** Recovery claimed this checkout (its lease could no longer be renewed). */
  private leaseLost = false;
  rescue: RescueReport[] = [];

  constructor(
    private readonly repo: WorkspaceRepository,
    readonly acquired: AcquiredWorkspace,
    private readonly queue: LifecycleQueue,
    private readonly leaseDurationMs: number,
    /** See `AcquireOptions.delegatedFromUserId`. Audit only; usually absent. */
    private readonly delegatedFromUserId?: string,
    private readonly connect?: RescueDeps['connect'],
  ) {}

  get environmentId(): string {
    return this.acquired.environmentId;
  }

  /**
   * Renew the lease while the step runs. Without this a 40-minute run's lease
   * expired at minute 15 and the reaper could reclaim a workspace someone was
   * still writing to (48a M5).
   */
  startRenewing(onLost?: (err: Error) => void): void {
    if (this.renewTimer) return;
    const { workspace, checkout } = this.acquired;
    this.renewTimer = setInterval(() => {
      this.repo
        .renewWorkspaceLease(workspace.workspaceId, checkout.checkoutId, checkout.runId, this.leaseDurationMs)
        .catch((err: Error) => {
          console.warn('[WorkspaceSession] lease renewal failed:', err.message);
          if (err instanceof WorkspaceLeaseLostError) this.leaseLost = true;
          onLost?.(err);
        });
    }, LEASE_RENEW_INTERVAL_MS);
    // Never hold the event loop open on the renewal alone.
    (this.renewTimer as any).unref?.();
  }

  stopRenewing(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  /**
   * Snapshot and release. Idempotent: a second call is a no-op, so a `finally`
   * and an explicit release cannot double-release.
   *
   * `rescue`: the lane did not end normally (failed, cancelled, stuck). Only
   * then is unpushed work saved, from the volume opened again after this
   * runner is gone (see rescue.ts); a lane that ended normally never pushes by
   * itself. A checkout whose lease recovery has claimed is rescued there.
   * `keep`: the volume stays whatever the mode.
   */
  async release(options: { skipSnapshot?: boolean; computeSeconds?: number; rescue?: boolean; keep?: boolean } = {}): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.stopRenewing();
    const { workspace, checkout, nodeId } = this.acquired;
    if (options.rescue && checkout.rescueOnRelease && checkout.repos?.length) {
      if (this.leaseLost) return;
      this.rescue = await endLane(this.repo, { queue: this.queue, connect: this.connect }, workspace, checkout);
      return;
    }

    // Recovery owns a claimed checkout's volume; never remove it from here.
    const retain = this.leaseLost || options.keep === true;
    const skipSnapshot = retain || (options.skipSnapshot ?? checkout.mode === 'branch');
    // Branch checkouts never update trunk snapshots and never park a runner:
    // their per-run volume is removed on release so later runs start clean.
    const allowTrunkSnapshot = !skipSnapshot && checkout.mode !== 'branch';
    // Above zero the node keeps the runner alive instead of destroying it, and
    // the next checkout adopts it. The environment id travels with the request
    // so an operator finding the marker knows what is registered in there.
    const idleSeconds = retain || this.acquired.reopened || checkout.mode === 'branch' ? 0 : hotIdleSeconds(workspace.config);
    let snapshotMeta:
      | { snapshotId: string; snapshotSizeBytes: number; fileCount: number; computeSeconds: number }
      | undefined;
    // The node says whether it deleted the volume. Anything else — a worker
    // that predates the field, a snapshot that never came back — means it kept
    // it, and the working copy is still warm where it was.
    let volumeRemoved = false;
    // And whether it kept the runner alive. Only a node that says so parks one:
    // a park nobody confirmed would send the next acquire looking for a
    // container that does not exist.
    let parked = false;
    let parkedUntil: Date | null = null;
    // What the node's forget pass did, if it ran one. Absent on every release
    // that carried no policy and on every worker older than the field, and
    // absent is carried through as absent so the recorded numbers stand.
    let retention: IReleaseRetention | null = null;
    // Whether the release ran clean. The checkout is given back either way, but
    // the history entry says which, so a workspace whose snapshots keep failing
    // is visible on its own page instead of only in a worker log.
    let outcome: 'released' | 'error' = retain ? 'error' : 'released';

    try {
      const data = {
        ...buildReleaseJobData({
          workspaceId: workspace.workspaceId,
          repos: workspaceRepos(workspace.config),
          checkoutId: checkout.checkoutId,
          mode: checkout.mode,
          checkoutKey: checkout.checkoutKey,
          skipSnapshot,
          ...(workspace.config?.snapshotRetention
            ? { snapshotRetention: workspace.config.snapshotRetention }
            : {}),
          ...(idleSeconds > 0
            ? { park: { idleSeconds, environmentId: this.acquired.environmentId } }
            : {}),
          ...(this.delegatedFromUserId ? { delegatedFromUserId: this.delegatedFromUserId } : {}),
        }),
        ...(retain ? { removeVolume: false } : {}),
      };
      const result = await this.queue.runJob(workspaceNodeQueue(nodeId), 'snapshot', data, SNAPSHOT_TIMEOUT_MS);
      volumeRemoved = result?.volumeRemoved === true;
      parked = checkout.mode !== 'branch' && result?.parked === true;
      parkedUntil = typeof result?.parkedUntil === 'number' ? new Date(result.parkedUntil) : null;
      retention = allowTrunkSnapshot ? usableRetentionOutcome(result?.retention) : null;
      if (allowTrunkSnapshot && result?.snapshotId) {
        snapshotMeta = {
          snapshotId: result.snapshotId,
          snapshotSizeBytes: result.snapshotSizeBytes ?? 0,
          fileCount: result.fileCount ?? 0,
          computeSeconds: options.computeSeconds ?? result.durationSeconds ?? 0,
        };
      }
    } catch (err) {
      // The checkout MUST still be released, or the workspace stays locked for
      // every future run. Snapshot failure is loud but not fatal to the lock.
      outcome = 'error';
      console.error('[WorkspaceSession] snapshot failed; releasing the checkout anyway:', err);
    }

    // The pin follows the warm data. A removed volume leaves nothing on that
    // node, so the workspace is cold and the next acquire places it fresh; a
    // kept one re-arms the warm window from now. Neither is worth failing the
    // release over — placement degrades to a cold spawn, nothing is lost.
    if (volumeRemoved) {
      await this.repo.clearWorkspaceNode(workspace.workspaceId).catch((err: Error) => {
        console.warn('[WorkspaceSession] could not clear the node pin:', err.message);
      });
    } else {
      const pinnedUntil = new Date(Date.now() + warmTtlSeconds(workspace.config) * 1000);
      await this.repo.setWorkspaceNode(workspace.workspaceId, nodeId, pinnedUntil).catch((err: Error) => {
        console.warn('[WorkspaceSession] could not refresh the node pin:', err.message);
      });
    }

    // The parked runner, if the node kept one. `clearWorkspaceNode` above
    // already dropped the record along with the volume, so this only has to
    // settle the case where the volume stayed and the container did not.
    if (parked && !volumeRemoved) {
      await this.repo
        .setParkedCheckout(workspace.workspaceId, {
          checkoutId: checkout.checkoutId,
          installId: checkout.installId,
          environmentId: this.acquired.environmentId,
          containerName: this.acquired.containerName,
          nodeId,
          parkedUntil: parkedUntil ?? new Date(Date.now() + idleSeconds * 1000),
        })
        .catch((err: Error) => {
          console.warn('[WorkspaceSession] could not record the parked runner:', err.message);
        });
    } else if (!volumeRemoved && checkout.mode !== 'branch') {
      await this.repo.clearParkedCheckout(workspace.workspaceId).catch(() => {});
    }

    await this.repo.releaseWorkspace({
      workspaceId: workspace.workspaceId,
      checkoutId: checkout.checkoutId,
      runId: checkout.runId,
      expectedVersion: workspace.version,
      commitTrunkSnapshot: allowTrunkSnapshot && !!snapshotMeta,
      snapshotMeta,
      outcome,
      volumeRemoved,
      parked: parked && !volumeRemoved,
      ...(this.acquired.reopened ? { reopened: true } : {}),
      ...(retention ? { retention } : {}),
    });
  }
}

/**
 * Where the spawn goes.
 *
 * An explicit `options.nodeId` is the caller's own pin and wins outright. The
 * workspace's recorded node is followed only while it is still worth following:
 * the pin has not aged out, and that node's queue still has a live consumer.
 * Nothing ever cleared `nodeId`, so a node that left the fleet kept every one
 * of its workspaces enqueueing spawns onto a queue no process reads, and each
 * run died at the five-minute spawn timeout instead of starting cold elsewhere.
 */
async function resolveSpawnQueue(
  queue: LifecycleQueue,
  workspace: IWorkspace,
  explicitNodeId: string | undefined,
  nowMs: number
): Promise<string> {
  if (explicitNodeId) return workspaceNodeQueue(explicitNodeId);

  const pinnedNode = workspace.nodeId;
  if (!pinnedNode) return WORKSPACE_QUEUE;

  // A record written before the warm window existed carries no expiry: honour
  // it, so nothing changes for an existing workspace until it releases once.
  const pinnedUntil = workspace.nodePinnedUntil ? new Date(workspace.nodePinnedUntil).getTime() : null;
  if (pinnedUntil !== null && pinnedUntil <= nowMs) {
    console.warn(`[acquireWorkspace] ${workspace.workspaceId}: pin expired; spawning on ${WORKSPACE_QUEUE}`);
    return WORKSPACE_QUEUE;
  }

  const nodeQueue = workspaceNodeQueue(pinnedNode);
  const live = queue.hasWorkers ? await queue.hasWorkers(nodeQueue) : true;
  if (!live) {
    console.warn(
      `[acquireWorkspace] ${workspace.workspaceId}: pinned node ${pinnedNode} has no live worker; spawning on ${WORKSPACE_QUEUE}`
    );
    return WORKSPACE_QUEUE;
  }
  return nodeQueue;
}

/**
 * The parked runner still worth going back to, or null.
 *
 * Expired is the same as absent: the node reaps a container the moment its park
 * window passes, so a stale record would only send the spawn to a node with
 * nothing warm on it and make the engine skip a registration wait it needs.
 */
function activeParkedCheckout(workspace: IWorkspace, nowMs: number): IParkedCheckout | null {
  const parked = workspace.parkedCheckout;
  if (!parked?.nodeId || !parked.installId) return null;
  const until = parked.parkedUntil ? new Date(parked.parkedUntil).getTime() : 0;
  return until > nowMs ? parked : null;
}

/**
 * Check out a workspace and bring its container up.
 *
 * Fails closed at every step: a failed spawn, a container that never registers,
 * or an isolation-probe breach all leave the checkout RELEASED rather than a
 * half-acquired workspace nobody can use.
 */
const SLOT_POLL_MS = 5_000;

/** Take a slot, or wait for one: two cards handed over together share a workspace. */
async function checkoutWhenFree<T>(
  checkout: () => Promise<T>,
  options: Pick<AcquireOptions, 'workspaceId' | 'runId' | 'waitForSlotMs' | 'signal'>,
  { now, sleep }: { now: () => number; sleep: (ms: number) => Promise<void> }
): Promise<T> {
  const waitMs = options.waitForSlotMs ?? 0;
  let startedAt: number | null = null;
  for (;;) {
    try {
      return await checkout();
    } catch (err) {
      if (!(err instanceof WorkspaceLockedError) || waitMs <= 0) throw err;
      if (options.signal?.aborted) throw err;
      const at = now();
      if (startedAt === null) {
        startedAt = at;
        console.log(
          `[Workspace] Run ${options.runId} is waiting for a free slot in ${options.workspaceId} (up to ${Math.round(waitMs / 60_000)} min)`
        );
      }
      if (at - startedAt >= waitMs) {
        throw new WorkspaceLockedError(
          `Workspace "${options.workspaceId}" was still in use after ${Math.round(waitMs / 60_000)} minutes of waiting. ${err.message}`
        );
      }
      await sleep(SLOT_POLL_MS);
    }
  }
}

export async function acquireWorkspace(
  db: Db,
  options: AcquireOptions,
  deps: {
    queue?: LifecycleQueue;
    environments?: EnvironmentLookup;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    connect?: RescueDeps['connect'];
  } = {}
): Promise<WorkspaceSession> {
  const queue = deps.queue ?? bullLifecycleQueue;
  const environments = deps.environments ?? mongoEnvironmentLookup(db);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());

  const repo = new WorkspaceRepository(db);
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_MS;

  const { workspace, checkout } = await checkoutWhenFree(
    () =>
      repo.checkoutWorkspace({
        workspaceId: options.workspaceId,
        userId: options.userId,
        runId: options.runId,
        workerId: options.workerId,
        rescueOnRelease: options.rescueOnRelease,
        checkoutKey: options.checkoutKey,
        mode: options.mode,
        leaseDurationMs,
      }),
    options,
    { now, sleep }
  );

  const rregToken = createWorkspaceRegistrationToken({
    workspaceId: workspace.workspaceId,
    checkoutId: checkout.checkoutId,
    installId: checkout.installId,
    userId: workspace.userId,
    ttlSeconds: Math.ceil(leaseDurationMs / 1000) * 4,
    lane: !!options.rescueOnRelease,
  });

  // Set the moment the spawn job RESOLVES, and from then on a container is
  // running on that node whether or not this acquire ever returns a session.
  let spawned: SpawnedContainer | null = null;
  // Whether this acquire aimed its spawn at the parked runner. Hoisted out of
  // the try because the failure path has to know: a spawn that aimed at a park
  // and did not come back leaves a record nothing on the node can retract —
  // the container the sweep would have reported is already gone.
  let preferParked = false;

  try {
    options.authorize?.(workspace);
    const repos = options.reopen ? [] : workspaceRepos(workspace.config);
    // A branch checkout starts from a fresh clone, so the machine that ran this
    // repository last has nothing for it. Following the pin put four lanes of one
    // repository on one machine. The shared queue knows how busy each machine is,
    // and which one still holds the kept copy of the same checkout key.
    const spawnQueue = checkout.mode === 'branch' && !options.nodeId
      ? WORKSPACE_QUEUE
      : await resolveSpawnQueue(queue, workspace, options.nodeId, now());
    // A parked runner only counts for exclusive trunk checkouts on the node
    // holding it. Branch checkouts start clean and never adopt a parked runner.
    const parked = checkout.mode === 'exclusive' && !options.reopen ? activeParkedCheckout(workspace, now()) : null;
    preferParked = !!parked && spawnQueue === workspaceNodeQueue(parked.nodeId);
    const jobRepos = await Promise.all(repos.map(async repo => {
      const installation = await resolveGithubInstallation(workspace.userId, repo.url);
      if (installation.code === 'repository_renamed') throw new WorkspaceSpawnError(REPOSITORY_RENAMED);
      return jobRepo(workerRemote(workspace.config, repo), installation.installationId);
    }));
    // Only a hint for redRun: without it the spawn is an ordinary one, so it is not
    // waited for long. A run in between can wait without a checkout of its own.
    const startedBy = await waitAtMost((async () => {
      let run: string | null | undefined = options.runId;
      for (let depth = 0; depth < MAX_WAITING_RUNS; depth++) {
        run = await options.waitedForBy?.(run);
        if (!run || run === options.runId) return null;
        const held = await repo.checkoutHeldBy(run);
        if (held) return held;
      }
      return null;
    })().catch((err: unknown) => {
      console.warn(`[acquireWorkspace] ${workspace.workspaceId}: could not look up who waits for run ${options.runId}:`, err);
      return null;
    }), 1_000);
    const spawnData = {
      action: 'spawn',
      workspaceId: workspace.workspaceId,
      checkoutId: checkout.checkoutId,
      installId: checkout.installId,
      rregToken,
      mode: checkout.mode,
      checkoutKey: checkout.checkoutKey,
      ...(options.reopen ? {} : { branch: checkout.branch }),
      apiUrl: options.apiUrl ?? process.env.WEBAPP_PUBLIC_URL ?? 'https://app.redbtn.io',
      ...repositoryFields(jobRepos),
      ...(!repos.length && !options.reopen ? { gitBranch: workspace.config?.gitBranch || 'main' } : {}),
      // The workspace's own user: the caller on a delegated run, and the
      // only identity the worker resolves credentials against.
      ownerUserId: workspace.userId,
      githubInstallationId: jobRepos.length === 1 ? jobRepos[0].githubInstallationId ?? null : null,
      // Audit only (see AcquireOptions.delegatedFromUserId).
      ...(options.delegatedFromUserId ? { delegatedFromUserId: options.delegatedFromUserId } : {}),
      ...(preferParked ? { preferParked: true } : {}),
      // redRun may give this lane one place more than its machine has: the lane
      // in this checkout waits for it and keeps its own place meanwhile.
      ...(startedBy ? { startedBy } : {}),
      dockerImage: workspace.config?.dockerImage,
      cpuLimit: workspace.config?.cpuLimit,
      memLimit: workspace.config?.memLimit,
    };
    const budgetMs = spawnTimeoutMs();
    // On the shared queue redRun picks the machine and tries another when one
    // fails. A machine's own queue has only that machine behind it.
    const spawn: any = await queue.runJob(
      spawnQueue,
      'spawn',
      spawnQueue === WORKSPACE_QUEUE
        ? { ...spawnData, spawnTimeoutMs: budgetMs }
        : { ...spawnData, deadlineAt: Date.now() + budgetMs - NODE_GIVES_UP_EARLY_MS },
      budgetMs
    ).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const safe = stripRepoCredentials(message);
      throw safe === message ? err : new WorkspaceSpawnError(safe);
    });

    if (!spawn?.ok || !spawn?.nodeId) {
      // The spawn itself failed: the worker already destroyed whatever it had
      // started, and without a node id there is nowhere to send a teardown.
      throw new WorkspaceSpawnError(
        `Workspace spawn for ${workspace.workspaceId} returned no node (${stripRepoCredentials(JSON.stringify(spawn) ?? 'unknown')})`
      );
    }

    // The container is up. Everything below this line runs with something
    // real on a node, so every exit from here has to go through the teardown.
    spawned = {
      repos,
      nodeId: spawn.nodeId as string,
      workspaceId: workspace.workspaceId,
      checkoutId: checkout.checkoutId,
      mode: checkout.mode,
      checkoutKey: checkout.checkoutKey,
      ...(options.reopen ? { reopened: true } : {}),
    };

    // An adopted container was never restarted, so it is still registered under
    // the install id it was SPAWNED with — not the one minted for this checkout,
    // which belongs to a container that never existed. The node's id wins.
    const adopted = spawn.adopted === true && typeof spawn.installId === 'string' && !!spawn.installId;
    const installId = adopted ? (spawn.installId as string) : checkout.installId;

    // The park is spent the moment the spawn answers: adopted, the container
    // belongs to THIS checkout now; not adopted, the node has already destroyed
    // whatever was on that volume (`adoptParkedContainer`'s discard) before
    // starting a fresh one. Either way the record describes something that no
    // longer exists, and the release re-establishes it if the workspace still
    // runs a hot tier.
    //
    // Cleared HERE rather than after the registration wait below, which can
    // throw: an acquire that died waiting for a fresh container to register
    // used to leave `parkedCheckout` naming a container the node had already
    // removed, so the workspace read as warm when it was cold and every later
    // acquire aimed its spawn at a park that was not there. `parked` above is
    // read from the in-memory document, so the adoption shortcut underneath is
    // unaffected by this write.
    if (checkout.mode === 'exclusive' && workspace.parkedCheckout) {
      if (preferParked && !adopted) {
        console.warn(
          `[acquireWorkspace] ${workspace.workspaceId}: parked runner on ${parked?.nodeId} was not adopted; clearing the record`
        );
      }
      await repo.clearParkedCheckout(workspace.workspaceId).catch(() => {});
    }

    // Adopt the environmentId the GATEWAY assigned on register.
    // The checkout mints one locally and the gateway independently upserts its
    // own on (userId, installId, kind); nothing reconciled them, so every bridge
    // call targeted an environment that does not exist (48a P0-5).
    // The one case with nothing to wait for is the container we parked
    // ourselves: its runner never disconnected, so the environment recorded
    // against that install id is still the live one.
    let environmentId: string | null =
      adopted && parked?.installId === installId ? parked.environmentId : null;
    const deadline = now() + REGISTER_TIMEOUT_MS;
    while (!environmentId && now() < deadline) {
      const env = await environments.findByInstallId(workspace.userId, installId);
      if (env?.environmentId) {
        environmentId = env.environmentId;
        break;
      }
      await sleep(2000);
    }
    if (!environmentId) {
      throw new WorkspaceSpawnError(
        `Workspace container for ${workspace.workspaceId} never registered an environment for installId ${installId}`
      );
    }

    const statuses = checkoutRepos(repos, spawn);
    await repo.bindCheckoutRuntime(workspace.workspaceId, checkout.checkoutId, checkout.runId, {
      repos: statuses,
      environmentId,
      nodeId: spawn.nodeId,
      containerName: spawn.containerName,
      volumeName: spawn.volumeName,
      ...(adopted ? { installId } : {}),
    });
    // Remember where the volume lives and for how long that is worth trusting,
    // so the next checkout goes back to it while it is still warm.
    const pinnedUntil = new Date(now() + warmTtlSeconds(workspace.config) * 1000);
    await repo.setWorkspaceNode(workspace.workspaceId, spawn.nodeId, pinnedUntil).catch(() => {});

    const acquired: AcquiredWorkspace = {
      workspace,
      repos: statuses,
      checkout: {
        ...checkout, environmentId, installId, repos: statuses,
        nodeId: spawn.nodeId, volumeName: spawn.volumeName ?? checkout.volumeName,
      },
      environmentId,
      nodeId: spawn.nodeId,
      containerName: spawn.containerName,
      volumeName: spawn.volumeName,
      ...(options.reopen ? { reopened: true, ...(spawn.volumeExisted === false ? { volumeMissing: true } : {}) } : {}),
    };
    return new WorkspaceSession(repo, acquired, queue, leaseDurationMs, options.delegatedFromUserId, deps.connect);
  } catch (err) {
    // A spawn-side failure leaves nothing running — the worker destroys the
    // container itself — but a failure AFTER the spawn resolved leaves one up
    // with no run attached. Give the node its container back first; the Mongo
    // release happens either way.
    if (spawned) {
      await teardownOrphanedSpawn(
        queue,
        spawned,
        err instanceof Error ? err.message : String(err),
        options.delegatedFromUserId
      );
    }
    // A spawn that never resolved still ran the adoption probe on the node, and
    // that probe destroys a parked container it cannot take over. Nothing will
    // ever report that one — the sweep only speaks for containers it finds —
    // so the record has to go from this side or the workspace reads warm until
    // some later acquire happens to succeed. Only when this acquire actually
    // aimed at the park: a record on another node is that node's to retract.
    if (preferParked) await repo.clearParkedCheckout(workspace.workspaceId).catch(() => {});
    // Then give the slot back.
    await repo
      .releaseWorkspace({
        workspaceId: workspace.workspaceId,
        checkoutId: checkout.checkoutId,
        runId: checkout.runId,
        expectedVersion: workspace.version,
        // A checkout that never got a container still happened, and a run that
        // died before it started is exactly what a person looking at the
        // activity list needs to see.
        outcome: 'error',
        ...(options.reopen ? { reopened: true } : {}),
      })
      .catch(() => {});
    throw err;
  }
}
