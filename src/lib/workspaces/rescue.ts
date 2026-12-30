import { isMissingInstallation, resolveGithubInstallation } from './github-installations';
import { jobRepo, sameRepository, workerRemote, workspaceRepos } from './repositories';
import type { LifecycleQueue } from './WorkspaceLifecycle';
import type { IWorkspace, IWorkspaceCheckout } from './types';
import { rescueBranch, type RescueStatus } from './rescue-git';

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
    case 'secret': return repository + ' rescue skipped because the changes contain a suspected secret.';
    case 'exists': return repository + ' rescue skipped because ' + branch + ' already exists.';
    case 'pending': return repository + ' rescue queued for ' + branch + ' when the machine returns. Push unconfirmed.';
    default: return repository + ' rescue to ' + branch + ' failed. Check the retained volume.';
  }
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
