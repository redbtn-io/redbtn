import type { Db } from 'mongodb';
import { isMissingInstallation, resolveGithubInstallation } from './github-installations';
import { jobRepo, sameRepository, workerRemote, workspaceRepos } from './repositories';
import { rescueBranch, rescueInRunner, type RescueStatus, type Runner } from './rescue-git';
import type { LifecycleQueue, WorkspaceSession } from './WorkspaceLifecycle';
import type { WorkspaceRepository } from './WorkspaceRepository';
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
}

/** How long a rescue waits for its machine. Afterwards the volume's normal cleaning applies. */
export const RESCUE_WAIT_MS = 7 * 24 * 60 * 60_000;
const PUSH_TIMEOUT_MS = 5 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 15 * 60_000;

const WHY: Partial<Record<RescueStatus, string>> = {
  denied: 'this lane may not push',
  secret: 'it looks like it contains a secret',
  'too-large': 'it is too large to push automatically',
  missing: 'the folder is gone',
  reused: 'a newer run used the folder after this lane ended',
};

/** What the run shows: "Work saved to <branch>", "Waiting for <machine>" or "Not saved: <reason>". */
export function describeRescue({ repository, status, branch, node, reason }: RescueReport): string {
  const prefix = repository ? repository + ': ' : '';
  const machine = node || 'the machine';
  if (status === 'clean') return '';
  if (status === 'saved') return prefix + 'Work saved to ' + branch + '.';
  if (status === 'waiting') return prefix + 'Waiting for ' + machine + '.';
  const why = status === 'exists' ? branch + ' already holds other work'
    : status === 'expired' ? machine + ' did not come back within 7 days'
    : WHY[status] ?? (reason ? reason.replace(/[.\s]+$/, '') : 'the rescue failed');
  const kept = ['missing', 'reused', 'expired'].includes(status) ? '' : '; it stays on the kept volume';
  return prefix + 'Not saved: ' + why + kept + '.';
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

const ok = (status: RescueStatus) => status === 'saved' || status === 'clean';

/**
 * A lane that did not end normally. Its checkout is released with the volume
 * kept and the rescue recorded on the history entry; then the rescue is tried.
 * A lane without a write grant keeps the volume and pushes nothing.
 */
export async function endLane(
  repo: WorkspaceRepository, deps: RescueDeps, workspace: IWorkspace, checkout: IWorkspaceCheckout,
): Promise<RescueReport[]> {
  const branch = rescueBranch(checkout.runId);
  const status: RescueStatus = checkout.rescueOnRelease === true ? 'waiting' : 'denied';
  const reports = (checkout.repos ?? []).map(r => ({
    repository: r.path, branch, status, ...(checkout.nodeId ? { node: checkout.nodeId } : {}),
  }));
  const { workspaceId, checkoutId, runId } = { ...checkout, workspaceId: workspace.workspaceId };
  await repo.releaseWorkspace({ workspaceId, checkoutId, runId, outcome: 'error', rescue: reports });
  await noteRun(repo.db, runId, workspace.userId, reports);
  if (status === 'waiting') return retryRescue(repo, deps, workspaceId, checkoutId);
  const entry = { checkoutId, mode: checkout.mode, checkoutKey: checkout.checkoutKey, nodeId: checkout.nodeId };
  if (await reachable(deps.queue, entry.nodeId)) await stopRunner(deps.queue, workspaceId, entry).catch(() => {});
  return reports;
}

/**
 * Open the lane's kept volume again as an ordinary workspace on the same
 * machine, save the work from there and close it. Repeatable; one at a time
 * per volume, because the reopened checkout holds the volume's checkout key.
 */
export async function retryRescue(
  repo: WorkspaceRepository, deps: RescueDeps, workspaceId: string, checkoutId: string,
): Promise<RescueReport[]> {
  const workspace = await repo.getWorkspace(workspaceId);
  const entry = workspace?.checkoutHistory?.find(h => h.checkoutId === checkoutId);
  const reports: RescueReport[] = entry?.rescue ?? [];
  if (!workspace || !entry || !reports.some(r => r.status === 'waiting')) return reports;
  const finish = async (next: RescueReport[]) => {
    if (await repo.recordRescue(workspaceId, checkoutId, next)) await noteRun(repo.db, entry.runId, workspace.userId, next);
    return next;
  };
  const all = (status: RescueStatus, reason?: string) =>
    finish(reports.map(r => r.status === 'waiting' ? { ...r, status, ...(reason ? { reason } : {}) } : r));

  if ((deps.now?.() ?? Date.now()) - new Date(entry.releasedAt).getTime() > RESCUE_WAIT_MS) return all('expired');
  const since = (c: { acquiredAt?: Date; createdAt?: Date }) => new Date(c.acquiredAt ?? c.createdAt ?? 0).getTime();
  const newer = [...workspace.activeCheckouts ?? [], ...workspace.checkoutHistory ?? []].some(c =>
    c.checkoutKey === entry.checkoutKey && c.mode === entry.mode && c.runId !== entry.runId && since(c) > since(entry));
  if (newer) return all('reused');
  if (!entry.nodeId) return all('missing');
  if (!await reachable(deps.queue, entry.nodeId)) return reports;

  let session: WorkspaceSession;
  try {
    // One writer: the lane's runner is gone before the folder opens again.
    await stopRunner(deps.queue, workspaceId, entry);
    const { acquireWorkspace } = await import('./WorkspaceLifecycle');
    session = await acquireWorkspace(repo.db, {
      workspaceId, userId: workspace.userId, runId: entry.runId, workerId: process.env.HOSTNAME || 'engine',
      checkoutKey: entry.checkoutKey, mode: entry.mode, nodeId: entry.nodeId, reopen: true,
    }, { queue: deps.queue });
  } catch (error) {
    // Held by another rescue or a newer run, or the machine left again: the next sweep decides.
    if (error instanceof WorkspaceLockedError || !await reachable(deps.queue, entry.nodeId)) return reports;
    return all('failed', 'the folder could not be opened again');
  }

  let next = reports;
  try {
    const runner = await (deps.connect ?? connectRunner)(session.environmentId, workspace.userId);
    next = [];
    for (const report of reports) {
      if (report.status !== 'waiting') { next.push(report); continue; }
      const held = entry.repos?.find(r => r.path === report.repository);
      const target = workspaceRepos(workspace.config).find(r => r.path === report.repository);
      const result = held && target && sameRepository(held.url, target.url)
        ? await rescueInRunner(runner, report.repository ? '/workspace/' + report.repository : '/workspace',
          entry.runId, held.commit, () => push(deps.queue, workspace, session.acquired.checkout, target, report.branch))
        : { status: 'failed' as const, reason: 'the workspace repositories changed' };
      next.push({ ...report, ...result });
    }
  } catch {
    next = reports.map(r => r.status === 'waiting' ? { ...r, status: 'failed', reason: 'the workspace did not answer' } : r);
  } finally {
    await session.release({ skipSnapshot: true, keep: !next.every(r => ok(r.status)) })
      .catch(error => console.warn('[rescue] could not close the reopened workspace', workspaceId, (error as Error)?.message));
  }
  return finish(next);
}

/** Every engine's orphan sweep: lanes whose engine died, then rescues waiting for a machine. */
export async function recoverLanes(db: Db, deps: Partial<RescueDeps> = {}): Promise<void> {
  const { WorkspaceRepository } = await import('./WorkspaceRepository');
  const { bullLifecycleQueue } = await import('./WorkspaceLifecycle');
  const repo = new WorkspaceRepository(db);
  const full = { queue: bullLifecycleQueue, ...deps };
  await repo.reapStaleCheckouts(undefined, { lanesOnly: true, rescue: full });
  for (const { workspaceId, checkoutId } of await repo.waitingRescues()) {
    await retryRescue(repo, full, workspaceId, checkoutId)
      .catch(error => console.warn('[rescue] retry failed', workspaceId, checkoutId, (error as Error)?.message));
  }
}

async function reachable(queue: LifecycleQueue, nodeId?: string): Promise<boolean> {
  if (!nodeId) return false;
  const { workspaceNodeQueue } = await import('./WorkspaceLifecycle');
  return queue.hasWorkers ? queue.hasWorkers(workspaceNodeQueue(nodeId)) : true;
}

/** Stop and remove the lane's runner; the volume stays. Harmless when it is already gone. */
async function stopRunner(
  queue: LifecycleQueue, workspaceId: string,
  entry: Pick<ICheckoutHistoryEntry, 'checkoutId' | 'mode' | 'checkoutKey' | 'nodeId'>,
): Promise<void> {
  const { buildReleaseJobData, workspaceNodeQueue } = await import('./WorkspaceLifecycle');
  await queue.runJob(workspaceNodeQueue(entry.nodeId!), 'snapshot', {
    ...buildReleaseJobData({ workspaceId, checkoutId: entry.checkoutId, mode: entry.mode, checkoutKey: entry.checkoutKey, skipSnapshot: true }),
    removeVolume: false,
  }, SNAPSHOT_TIMEOUT_MS);
}

/** The lane's own way to GitHub: the node's push, with the owner's installation. */
async function push(
  queue: LifecycleQueue, workspace: IWorkspace, checkout: IWorkspaceCheckout, target: WorkspaceRepo, branch: string,
): Promise<unknown> {
  const { workspaceNodeQueue } = await import('./WorkspaceLifecycle');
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
