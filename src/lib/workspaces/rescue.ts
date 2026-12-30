import { isMissingInstallation, resolveGithubInstallation } from './github-installations';
import { jobRepo, sameRepository, workerRemote, workspaceRepos } from './repositories';
import type { LifecycleQueue } from './WorkspaceLifecycle';
import type { IWorkspace, IWorkspaceCheckout } from './types';
import { rescueGit, rescueBranch, type RescueStatus } from './rescue-git';

export interface RescueReport {
  repository: string;
  status: RescueStatus;
  branch: string;
}

export function describeRescue(report: RescueReport): string {
  const { repository, status, branch } = report;
  switch (status) {
    case 'clean': case 'pushed': return '';
    case 'saved': return repository + ' work saved on ' + branch;
    case 'denied': return repository + ' rescue skipped because the lane lacks workspace write permission. Check the retained volume.';
    case 'secret': return repository + ' rescue skipped because the changes contain a suspected secret.';
    case 'exists': return repository + ' rescue skipped because ' + branch + ' already exists.';
    case 'pending': return repository + ' rescue queued for ' + branch + ' when the machine returns. Push unconfirmed.';
    default: return repository + ' rescue to ' + branch + ' failed. Check the retained volume.';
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
  const repos = workspaceRepos(workspace.config);
  const branch = rescueBranch(checkout.runId);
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
      if (result?.branch !== branch || !['clean', 'pushed', 'secret', 'exists', 'saved'].includes(result.status)) return report('failed');
      return report(result.status);
    } catch {
      return report('failed');
    }
  }));
}
