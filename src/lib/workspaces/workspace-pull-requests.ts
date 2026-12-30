import type { Db } from 'mongodb';
import type { IWorkspace } from './types';
import { repoSlugFromPullRequestUrl } from '../permissions/workspace-grants';

/**
 * A retry can land on another worker, and a step may already have released
 * its checkout. Read both places before filling gaps from this worker.
 */
export async function runPullRequests(
  db: Db | null,
  runId: string,
  workspaceId?: string | null,
  reported: string[] = [],
  multiple = false,
  userId?: string | null,
) {
  let workspace: IWorkspace | null = null;
  if (db && userId) {
    try {
      workspace = await db.collection<IWorkspace>('agentWorkspaces').findOne(
        workspaceId ? { workspaceId, userId } : {
          userId, $or: [{ 'activeCheckouts.runId': runId }, { 'checkoutHistory.runId': runId }],
        },
        { projection: { userId: 1, 'config.repos': 1, activeCheckouts: 1, checkoutHistory: 1 }, maxTimeMS: 5000 },
      );
      if (workspace?.userId !== userId) workspace = null;
    } catch {
      // A reporting failure must not turn a successful ship into a failed step.
    }
  }
  const urls = new Set<string>();
  let latest: string | undefined;
  for (const checkout of [...(workspace?.checkoutHistory ?? []), ...(workspace?.activeCheckouts ?? [])]) {
    if (checkout.runId !== runId) continue;
    // Old history entries have no repo list. Distinct repositories on
    // one checkout still establish that it was a multi-repo workspace.
    multiple ||= new Set((checkout.prUrls ?? []).map(repoSlugFromPullRequestUrl).filter(Boolean)).size > 1;
    for (const url of checkout.prUrls ?? []) {
      if (typeof url !== 'string' || !url) continue;
      latest = url;
      urls.add(url);
    }
    if (checkout.pr?.url) {
      latest = checkout.pr.url;
      urls.add(latest);
    }
  }
  multiple ||= (workspace?.config?.repos?.length ?? 0) > 1;
  // A retry can report just the tail of a multi-repo checkout. Otherwise
  // prefer the run's ship order across workspaces, then fill any gaps.
  const retry = multiple && [...urls].some(url => !reported.includes(url));
  const prUrls = [...new Set(retry ? [...urls, ...reported] : [...reported, ...urls])];
  for (const url of reported) if (!urls.has(url)) latest = url;
  const prUrl = multiple ? prUrls[0] : latest ?? prUrls[prUrls.length - 1];
  return { prUrls, prUrl, multiple, visible: !!workspace };
}
