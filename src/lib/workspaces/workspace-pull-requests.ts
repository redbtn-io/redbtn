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
) {
  let workspace: IWorkspace | null = null;
  if (db) {
    try {
      workspace = await db.collection<IWorkspace>('agentWorkspaces').findOne(
        workspaceId ? { workspaceId } : {
          $or: [{ 'activeCheckouts.runId': runId }, { 'checkoutHistory.runId': runId }],
        },
        { projection: { 'config.repos': 1, activeCheckouts: 1, checkoutHistory: 1 }, maxTimeMS: 5000 },
      );
    } catch {
      // A reporting failure must not turn a successful ship into a failed step.
    }
  }
  const urls = new Set<string>();
  let latest: string | undefined;
  for (const checkout of [...(workspace?.checkoutHistory ?? []), ...(workspace?.activeCheckouts ?? [])]) {
    if (checkout.runId !== runId) continue;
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
  const storedCount = urls.size;
  for (const url of reported) {
    if (!storedCount || !urls.has(url)) latest = url;
    urls.add(url);
  }
  const prUrls = [...urls];
  // Old task inputs lack a list, and a workspace can be edited after release.
  multiple ||= (workspace?.config?.repos?.length ?? 0) > 1 ||
    new Set(prUrls.map(repoSlugFromPullRequestUrl).filter(Boolean)).size > 1;
  const prUrl = multiple ? prUrls[0] : latest ?? prUrls[prUrls.length - 1];
  return { prUrls, prUrl, multiple };
}
