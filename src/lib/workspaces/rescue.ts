import { isMissingInstallation, resolveGithubInstallation } from './github-installations';
import { jobRepo, sameRepository, workerRemote, workspaceRepos } from './repositories';
import type { LifecycleQueue } from './WorkspaceLifecycle';
import type { IWorkspace, IWorkspaceCheckout } from './types';
import { redactSensitive } from '../utils/redact-sensitive';
import { rescueGit, rescueBranch, type RescueStatus } from './rescue-git';

export interface RescueReport {
  repository: string;
  status: RescueStatus;
  branch: string;
  /** A short sentence from the node, when it gave one. */
  reason?: string;
}

/** Statuses a node may answer with. Anything else counts as failed. */
const NODE_STATUSES: RescueStatus[] = ['saved', 'clean', 'pushed', 'exists', 'secret', 'too-large', 'missing', 'failed'];

/** One sentence per repository; empty when nothing needs saying. */
export function describeRescue(report: RescueReport): string {
  const { repository, status, branch } = report;
  switch (status) {
    case 'clean': case 'pushed': return '';
    case 'saved': return repository + ': unsaved work was pushed to ' + branch + '.';
    case 'denied': return repository + ': this lane may not push, so its unsaved work stays on the kept volume.';
    case 'secret': return repository + ': unsaved work looks like it contains a secret, so it was not pushed and stays on the kept volume.';
    case 'exists': return repository + ': ' + branch + ' already exists, so nothing was pushed and the work stays on the kept volume.';
    case 'too-large': return repository + ': unsaved work is too large to push automatically and stays on the kept volume.';
    case 'missing': return repository + ': nothing was left to save because the checkout is gone.';
    case 'pending': return repository + ': saving to ' + branch + ' is queued until the machine returns, so the push is unconfirmed.';
    case 'unsupported': return repository + ': the machine holding this checkout cannot save work yet, so it stays on the kept volume.';
    default: return repository + ': saving to ' + branch + ' failed' + (report.reason ? ' (' + report.reason.replace(/[.\s]+$/, '') + ')' : '') + ', so the work stays on the kept volume.';
  }
}

/**
 * redRun entry point. The node resolves and fences the mounted checkout
 * and supplies the authenticated push URL exactly as for workspace_ship.
 * Never derive a filesystem path, credential or Git boundary from job input.
 */
export interface FencedRescueTarget {
  workspaceId: string;
  checkoutId: string;
  volumeName: string;
  runId: string;
  ownerUserId: string;
  repo: { url: string; path: string; branch: string; commit?: string };
  cwd: string;
  remote: string;
}

export async function handleWorkspaceRescue(job: Record<string, unknown>, target: FencedRescueTarget) {
  const branch = rescueBranch(target.runId);
  if (job.action !== 'rescue' || job.branch !== branch || job.workspaceId !== target.workspaceId ||
      job.checkoutId !== target.checkoutId || job.runId !== target.runId ||
      job.volumeName !== target.volumeName || job.ownerUserId !== target.ownerUserId ||
      (job.repoPath ?? '') !== target.repo.path || job.base !== target.repo.branch ||
      typeof job.repoUrl !== 'string' || !sameRepository(job.repoUrl, target.repo.url)) {
    throw new Error('Rescue target does not match the verified checkout');
  }
  const status = await rescueGit(target.cwd, target.remote, target.runId, target.repo.commit);
  return { branch, status };
}

/** Same owner, installation and pinned checkout as workspace_ship. A distinct
 * job prevents old workers from opening a PR or pushing without a lease.
 * No retries against a different node or a replacement checkout. */
export async function rescueCheckout(
  queue: LifecycleQueue, nodeQueue: string, workspace: IWorkspace, checkout: IWorkspaceCheckout,
): Promise<RescueReport[]> {
  const branch = rescueBranch(checkout.runId);
  let repos: ReturnType<typeof workspaceRepos>;
  try {
    repos = workspaceRepos(workspace.config);
  } catch {
    return [{ repository: workspace.workspaceId, branch, status: 'failed' }];
  }
  return Promise.all(repos.map(async target => {
    const repository = target.path || workspace.workspaceId;
    const report = (status: RescueStatus) => ({ repository, branch, status });
    if (checkout.rescueOnRelease !== true) return report('denied');
    const held = checkout.repos?.find(repo => repo.path === target.path);
    if (!held || !sameRepository(held.url, target.url) || held.branch !== target.branch) return report('failed');
    try {
      const installation = await resolveGithubInstallation(workspace.userId, target.url);
      if (isMissingInstallation(installation.code) || installation.code === 'repository_renamed') return report('failed');
      const remote = workerRemote(workspace.config, target);
      const data = {
        action: 'rescue', workspaceId: workspace.workspaceId, checkoutId: checkout.checkoutId,
        checkoutKey: checkout.checkoutKey, mode: checkout.mode, runId: checkout.runId,
        volumeName: checkout.volumeName, ownerUserId: workspace.userId, branch,
        repoUrl: target.url, base: target.branch,
        repos: repos.map(repo => repo === target ? jobRepo(remote, installation.installationId) : repo),
        ...(repos.length === 1 ? { gitRepoUrl: remote.url } : { repoPath: target.path }),
        githubInstallationId: installation.installationId,
      };
      if (queue.hasWorkers && !await queue.hasWorkers(nodeQueue) && queue.enqueue) {
        await queue.enqueue(nodeQueue, 'rescue', data);
        return report('pending');
      }
      const result = await queue.runJob(nodeQueue, 'rescue', data, 5 * 60_000);
      if (result?.branch !== branch || !NODE_STATUSES.includes(result.status)) return report('failed');
      const reason = typeof result.reason === 'string' && result.reason
        ? redactSensitive(result.reason).replace(/\s+/g, ' ').slice(0, 200) : undefined;
      return { ...report(result.status), ...(reason ? { reason } : {}) };
    } catch (error) {
      // A node that predates the rescue job rejects it by name.
      return report(/Unknown workspace lifecycle action/.test(String((error as Error)?.message)) ? 'unsupported' : 'failed');
    }
  }));
}
