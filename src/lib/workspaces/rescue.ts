import type { Db } from 'mongodb';
import { isMissingInstallation, resolveGithubInstallation } from './github-installations';
import { jobRepo, sameRepository, workerRemote, workspaceRepos } from './repositories';
import { rescueBranch, rescueDue, rescueInRunner, type RescueStatus, type Runner } from './rescue-git';
import { acquireWorkspace, bullLifecycleQueue, buildReleaseJobData, workspaceNodeQueue, type LifecycleQueue, type WorkspaceSession } from './WorkspaceLifecycle';
import { WorkspaceRepository } from './WorkspaceRepository';
import { WorkspaceLockedError, type ICheckoutHistoryEntry, type IWorkspace, type IWorkspaceCheckout, type WorkspaceRepo } from './types';

export { rescueBranch, type RescueStatus };

export interface RescueReport {
  /** The repository's folder in the workspace; empty for a single repository. */
  repository: string;
  status: RescueStatus;
  branch: string;
  /** The machine holding the volume. */
  node?: string;
  reason?: string;
  /** Only while waiting: the tries that failed so far and the time of the next one. */
  attempts?: number;
  nextTryAt?: Date;
}

/** How long a rescue waits, for its machine or for a try that works. Afterwards the volume's normal cleaning applies. */
export const RESCUE_WAIT_MS = 7 * 24 * 60 * 60_000;
/** The pause after a failed try, doubled each time up to the longest one. */
const FIRST_PAUSE_MS = 5 * 60_000;
const LONGEST_PAUSE_MS = 6 * 60 * 60_000;
const PUSH_TIMEOUT_MS = 5 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 15 * 60_000;

/** What the run shows: "Work saved to <branch>", "Waiting: <reason>, next try <when>" or "Not saved: <reason>". */
export function describeRescue({ repository, status, branch, node = 'the machine', reason, nextTryAt }: RescueReport): string {
  const why = {
    denied: 'this lane may not push', secret: 'it looks like it contains a secret', exists: branch + ' already holds other work',
    'too-large': 'it is too large to push automatically', missing: 'the folder is gone',
    reused: 'a newer run used the folder after this lane ended',
    expired: reason ? reason + ', tried for 7 days' : node + ' did not come back within 7 days',
  }[status as string] ?? reason?.replace(/[.\s]+$/, '') ?? 'the rescue failed';
  const kept = ['missing', 'reused', 'expired'].includes(status) ? '' : '; it stays on the kept volume';
  // Without a time nothing could be tried yet, and every sweep looks again.
  const next = nextTryAt ? new Date(nextTryAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : reason ? 'when it is free' : 'when it is back';
  const text = status === 'saved' ? 'Work saved to ' + branch
    : status === 'waiting' ? 'Waiting: ' + (reason ?? node + ' is away') + ', next try ' + next : 'Not saved: ' + why + kept;
  return status === 'clean' ? '' : (repository ? repository + ': ' : '') + text + '.';
}

export interface RescueDeps {
  queue: LifecycleQueue;
  /** The reopened workspace's runner. Defaults to the environment the lane's own commands use. */
  connect?: (environmentId: string, userId: string) => Promise<Runner>;
  now?: () => number;
}

async function connectRunner(environmentId: string, userId: string): Promise<Runner> {
  const { loadAndResolveEnvironment } = await import('../environments/loadAndResolveEnvironment');
  const { environmentManager } = await import('../environments/EnvironmentManager');
  const { env, sshKey } = await loadAndResolveEnvironment(environmentId, userId);
  return environmentManager.acquire(env, sshKey, userId);
}

const ok = (status: RescueStatus) => status === 'saved' || status === 'clean' || status === 'missing';

/**
 * A lane that did not end normally. Its runner is stopped with the volume
 * kept, its checkout released with the rescue recorded on the history entry,
 * then the rescue is tried. A lane without a write grant pushes nothing.
 */
export async function endLane(
  repo: WorkspaceRepository, deps: RescueDeps, workspace: IWorkspace, checkout: IWorkspaceCheckout,
): Promise<RescueReport[]> {
  const branch = rescueBranch(checkout.runId);
  const status: RescueStatus = checkout.rescueOnRelease === true ? 'waiting' : 'denied';
  const reports = (checkout.repos ?? []).map(r => ({
    repository: r.path, branch, status, ...(checkout.nodeId ? { node: checkout.nodeId } : {}),
    ...(status === 'waiting' ? { reason: 'the lane has just ended', nextTryAt: new Date(deps.now?.() ?? Date.now()) } : {}),
  }));
  const { workspaceId } = workspace;
  const { checkoutId, runId } = checkout;
  const stopped = await reachable(deps.queue, checkout.nodeId) &&
    await stopRunner(deps.queue, workspaceId, checkout).then(() => true, () => false);
  await repo.releaseWorkspace({ workspaceId, checkoutId, runId, outcome: 'error', rescue: reports });
  await noteRun(repo.db, runId, workspace.userId, reports);
  return status === 'waiting' ? retryRescue(repo, deps, workspaceId, checkoutId, stopped) : reports;
}

/**
 * Open the lane's kept volume again as an ordinary workspace on the same
 * machine, save the work from there and close it. Repeatable; one at a time
 * per volume, because the reopened checkout holds the volume's checkout key.
 * A try that fails for a passing reason stays `waiting` for the next one; any
 * other result is final.
 */
export async function retryRescue(
  repo: WorkspaceRepository, deps: RescueDeps, workspaceId: string, checkoutId: string, stopped = false,
): Promise<RescueReport[]> {
  const workspace = await repo.getWorkspace(workspaceId);
  const entry = workspace?.checkoutHistory?.find(h => h.checkoutId === checkoutId);
  const reports: RescueReport[] = entry?.rescue ?? [];
  const now = () => deps.now?.() ?? Date.now();
  if (!workspace || !entry || !reports.some(r => rescueDue(r, now()))) return reports;
  const until = new Date(entry.releasedAt).getTime() + RESCUE_WAIT_MS;
  const finish = async (next: RescueReport[]) => {
    if (await repo.recordRescue(workspaceId, checkoutId, next)) await noteRun(repo.db, entry.runId, workspace.userId, next);
    return next;
  };
  const all = (change: (report: RescueReport) => RescueReport) => finish(reports.map(r => r.status === 'waiting' ? change(r) : r));
  const plain = ({ repository, branch, node }: RescueReport) => ({ repository, branch, ...(node ? { node } : {}) });
  const ended = (status: RescueStatus) => all(r => ({ ...plain(r), status }));
  // Nothing was tried: every sweep looks again. Recorded once, not at every sweep.
  const hold = async (reason?: string) => reports.some(r => r.status === 'waiting' && (r.reason !== reason || r.nextTryAt))
    ? all(r => ({ ...plain(r), status: 'waiting', ...(reason ? { reason } : {}), ...(r.attempts ? { attempts: r.attempts } : {}) })) : reports;
  // Tried, and it failed for a reason that can pass. The last try falls inside the 7 days.
  const again = (report: RescueReport, reason = 'the rescue failed'): RescueReport => {
    const attempts = (report.attempts ?? 0) + 1;
    const pause = Math.min(FIRST_PAUSE_MS * 2 ** (attempts - 1), LONGEST_PAUSE_MS, until - FIRST_PAUSE_MS - now());
    if (pause < FIRST_PAUSE_MS) return { ...plain(report), status: 'expired', reason };
    return { ...plain(report), status: 'waiting', reason, attempts, nextTryAt: new Date(now() + pause) };
  };

  // A rescue that was due and never looked at has no reason worth showing.
  if (now() > until) return all(r => ({ ...plain(r), status: 'expired', ...(r.reason && (r.attempts || !r.nextTryAt) ? { reason: r.reason } : {}) }));
  const since = (c: { acquiredAt?: Date; createdAt?: Date }) => new Date(c.acquiredAt ?? c.createdAt ?? 0).getTime();
  const newer = [...workspace.activeCheckouts ?? [], ...workspace.checkoutHistory ?? []].some(c =>
    c.checkoutKey === entry.checkoutKey && c.mode === entry.mode && c.runId !== entry.runId && since(c) > since(entry));
  if (newer) return ended('reused');
  if (!entry.nodeId) return ended('missing');
  if (!await reachable(deps.queue, entry.nodeId)) return hold();

  let session: WorkspaceSession;
  try {
    // One writer: the lane's runner is gone before the folder opens again.
    if (!stopped) await stopRunner(deps.queue, workspaceId, entry);
    session = await acquireWorkspace(repo.db, {
      workspaceId, userId: workspace.userId, runId: entry.runId, workerId: process.env.HOSTNAME || 'engine',
      checkoutKey: entry.checkoutKey, mode: entry.mode, nodeId: entry.nodeId, reopen: true,
    }, { queue: deps.queue });
  } catch (error) {
    // Held by another rescue or a newer run, or the machine left again: the next sweep decides.
    if (error instanceof WorkspaceLockedError) return hold('the workspace is in use');
    if (!await reachable(deps.queue, entry.nodeId)) return hold();
    return all(r => again(r, 'the folder could not be opened again'));
  }

  let next = reports;
  try {
    const runner = await (deps.connect ?? connectRunner)(session.environmentId, workspace.userId);
    next = [];
    for (const report of reports) {
      if (report.status !== 'waiting') { next.push(report); continue; }
      const held = entry.repos?.find(r => r.path === report.repository);
      const target = workspaceRepos(workspace.config).find(r => r.path === report.repository);
      const result = session.acquired.volumeMissing ? { status: 'missing' as const }
        : held && target && sameRepository(held.url, target.url) ? await rescueInRunner(runner, report.repository, entry.runId, held.commit,
          () => push(deps.queue, workspace, session.acquired.checkout, target, report.branch))
        : { status: 'failed' as const, reason: 'the workspace repositories changed' };
      next.push(result.status === 'waiting' ? again(report, result.reason) : { ...plain(report), ...result });
    }
  } catch {
    next = reports.map(r => r.status === 'waiting' ? again(r, 'the workspace did not answer') : r);
  } finally {
    await session.release({ skipSnapshot: true, keep: !next.every(r => ok(r.status)) })
      .catch(error => console.warn('[rescue] could not close the reopened workspace', workspaceId, (error as Error)?.message));
  }
  return finish(next);
}

/** Every engine's orphan sweep: lanes whose engine died, then the waiting rescues that are due. */
export async function recoverLanes(db: Db, deps: Partial<RescueDeps> = {}): Promise<void> {
  const repo = new WorkspaceRepository(db);
  const full = { queue: bullLifecycleQueue, ...deps };
  await repo.reapStaleCheckouts(undefined, { lanesOnly: true, rescue: full });
  for (const { workspaceId, checkoutId } of await repo.waitingRescues(full.now?.())) {
    await retryRescue(repo, full, workspaceId, checkoutId)
      .catch(error => console.warn('[rescue] retry failed', workspaceId, checkoutId, (error as Error)?.message));
  }
}

const reachable = async (queue: LifecycleQueue, nodeId?: string) =>
  !!nodeId && (await queue.hasWorkers?.(workspaceNodeQueue(nodeId)) ?? true);

/** Stop and remove the lane's runner; the volume stays. Harmless when it is already gone. */
async function stopRunner(
  queue: LifecycleQueue, workspaceId: string,
  entry: Pick<ICheckoutHistoryEntry, 'checkoutId' | 'mode' | 'checkoutKey' | 'nodeId'>,
): Promise<void> {
  await queue.runJob(workspaceNodeQueue(entry.nodeId!), 'snapshot', {
    ...buildReleaseJobData({ workspaceId, checkoutId: entry.checkoutId, mode: entry.mode, checkoutKey: entry.checkoutKey, skipSnapshot: true }),
    removeVolume: false,
  }, SNAPSHOT_TIMEOUT_MS);
}

/** The lane's own way to GitHub: the node's push, with the owner's installation. */
async function push(
  queue: LifecycleQueue, workspace: IWorkspace, checkout: IWorkspaceCheckout, target: WorkspaceRepo, branch: string,
): Promise<unknown> {
  const installation = await resolveGithubInstallation(workspace.userId, target.url);
  if (isMissingInstallation(installation.code) || installation.code === 'repository_renamed') {
    throw new Error('No GitHub installation for ' + target.url);
  }
  const repos = workspaceRepos(workspace.config);
  const remote = workerRemote(workspace.config, target);
  return queue.runJob(workspaceNodeQueue(checkout.nodeId!), 'push', {
    action: 'push', workspaceId: workspace.workspaceId, checkoutId: checkout.checkoutId,
    mode: checkout.mode, checkoutKey: checkout.checkoutKey, branch, base: target.branch,
    // A rescue saves a branch and opens no pull request.
    pullRequest: false,
    title: 'Unsaved work from run ' + checkout.runId,
    body: 'A run ended before it saved this work. Nothing was merged.',
    repos: repos.map(repo => repo === target ? jobRepo(remote, installation.installationId) : repo),
    ...(repos.length === 1 ? { gitRepoUrl: remote.url } : { repoPath: target.path }),
    ownerUserId: workspace.userId, githubInstallationId: installation.installationId,
  }, PUSH_TIMEOUT_MS);
}

/** The run's archive (what get_recent_runs shows its owner). */
async function noteRun(db: Db, runId: string, userId: string, rescue: RescueReport[]): Promise<void> {
  await db.collection('runEvents').updateOne({ runId, userId }, { $set: { rescue } })
    .catch(() => console.warn('[rescue] could not note the rescue on run', runId));
}
