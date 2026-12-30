import { changes } from '../tool-annotations';
import { decideRepositoryChange } from '../../permissions/workspace-grants';
import { getCapabilityProfile } from '../../run/contextLookup';
/**
 * workspace_for_repo — find or create the managed workspace for a repository.
 *
 * This tool addresses only one repository at one base branch; its name is the
 * deterministic `github.com/<owner>/<repo>@<branch>` under the run's user, so
 * every dispatch for that repository lands in the same workspace and the
 * trunk working copy is retained between runs. Returns the workspaceId the
 * producer (`acquireWorkspaceForStep`) needs on `state.data.workspaceId`.
 *
 * "The run's user" is the CALLER on a delegated run (see `resolveRunUserId`):
 * the workspace this creates is the one the whole rest of the run is checked
 * out into, so owning it is what makes the spawn, the clone, the push and the
 * merge all happen as the caller. Its STORAGE TIER still comes from the
 * owner's account (`resolveRunAccountTier`), which is the split
 * docs/RUN-AS-CALLER-DELEGATION-SPEC.md asks for.
 */
import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { workspaceRepos } from '../../workspaces/repositories';
import { WorkspaceRepository } from '../../workspaces/WorkspaceRepository';
import type { IWorkspace } from '../../workspaces/types';
import {
  toolOk,
  toolError,
  resolveWorkspaceDb,
  resolveRunUserId,
  resolveRunAccountTier,
  normalizeGithubRepo,
  isDuplicateKeyError,
  BRANCH_RE,
} from './workspace-common';

type AnyObject = Record<string, any>;
type NormalizedRepo = { owner: string; repo: string; url: string };

function sameRepo(a: NormalizedRepo, b: NormalizedRepo): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

function mismatchError(
  name: string,
  existingSummary: string,
  requestedRepo: NormalizedRepo,
  requestedBranch: string,
): NativeMcpResult {
  const asked = `${requestedRepo.owner}/${requestedRepo.repo} (${requestedBranch})`;
  return toolError(
    `The workspace '${name}' ${existingSummary}, not ${asked}. Choose one of them.`,
    'MISMATCH',
  );
}

function checkExistingWorkspace(
  ws: IWorkspace,
  name: string,
  repo: NormalizedRepo,
  branch: string,
): { status: 'match' } | { status: 'bind' } | { status: 'mismatch'; result: NativeMcpResult } {
  const repos = workspaceRepos(ws.config);
  if (repos.length > 1) {
    return { status: 'mismatch', result: mismatchError(name, 'contains several repositories', repo, branch) };
  }
  if (repos.length === 1) {
    const { url: rawExistingUrl, branch: existingBranch } = repos[0];
    const existingRepo = normalizeGithubRepo(rawExistingUrl);
    if (existingRepo && sameRepo(existingRepo, repo) && existingBranch === branch) {
      return { status: 'match' };
    }
    const existingLabel = existingRepo
      ? `${existingRepo.owner}/${existingRepo.repo}`
      : rawExistingUrl;
    return {
      status: 'mismatch',
      result: mismatchError(name, `belongs to ${existingLabel} (${existingBranch})`, repo, branch),
    };
  }

  const hasSnapshot =
    typeof ws.currentSnapshotId === 'string' && ws.currentSnapshotId.trim().length > 0;
  const hasActiveCheckout = Array.isArray(ws.activeCheckouts) && ws.activeCheckouts.length > 0;
  if (!hasSnapshot && !hasActiveCheckout) {
    return { status: 'bind' };
  }
  return {
    status: 'mismatch',
    result: mismatchError(name, 'has no repository and has already been used', repo, branch),
  };
}

const tool: NativeToolDefinition = {
  annotations: changes(),
  description:
    'Find or create the managed workspace for a GitHub repository at a base branch. ' +
    'Returns {workspaceId, name, gitRepoUrl, gitBranch, created}. Put workspaceId on state.data.workspaceId ' +
    'so the next neuron step runs inside that workspace (the repository is checked out at /workspace).',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'GitHub repository as owner/name or a github.com URL' },
      branch: { type: 'string', description: 'Base branch to check out (default "main")' },
      name: { type: 'string', description: 'Override the workspace name (default github.com/<owner>/<repo>@<branch>)' },
    },
    required: ['repo'],
  },
  handler: async (args: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const repo = normalizeGithubRepo(args?.repo);
    if (!repo) return toolError('repo must be owner/name or a github.com repository URL');
    const branch = String(args?.branch || 'main').trim();
    if (!BRANCH_RE.test(branch)) return toolError('branch is not a valid git branch name');
    // The CALLER on a delegated run; the run's own user on every other one.
    const userId = resolveRunUserId(context);
    if (!userId) return toolError('the run has no userId to own the workspace', 'NO_USER');
    const db = resolveWorkspaceDb(context);
    if (!db) return toolError('workspace database unavailable', 'UNAVAILABLE');

    const name = (typeof args?.name === 'string' && args.name.trim()) || `github.com/${repo.owner}/${repo.repo}@${branch}`;
    try {
      const repository = new WorkspaceRepository(db as any);
      let ws = await repository.findByName(userId, name);
      let created = false;
      if (!ws) {
        try {
          ws = await repository.createWorkspace({
            userId,
            name,
            description: `Managed workspace for ${repo.owner}/${repo.repo} (${branch})`,
            config: { repos: [{ url: repo.url, branch, path: '' }] },
            // The OWNER's tier, even when `userId` above is a delegated caller:
            // storage is metered, and metering stays on the owner.
            accountTier: resolveRunAccountTier(context),
          });
          created = true;
        } catch (createErr: unknown) {
          if (!isDuplicateKeyError(createErr)) throw createErr;
          ws = await repository.findByName(userId, name);
          if (!ws) throw createErr;
          created = false;
        }
      }
      if (!created) {
        const check = checkExistingWorkspace(ws, name, repo, branch);
        if (check.status === 'mismatch') return check.result;
        if (check.status === 'bind') {
          // Recheck after lookup, including when a concurrent create won.
          const profile = getCapabilityProfile(context.state);
          if (profile && process.env.PERMISSIONS_SHADOW !== 'true') {
            const decision = decideRepositoryChange(profile, ws.workspaceId, [], [{ url: repo.url, branch, path: '' }]);
            if (!decision.allowed) return toolError(decision.reason ?? 'Cannot bind repository', 'FORBIDDEN');
          }
          const bound = await repository.bindRepositoryIfUnused(ws.workspaceId, repo.url, branch);
          if (bound) {
            ws = bound;
          } else {
            // Another caller won the race on this workspace. Re-read and judge
            // against its current state.
            const latest = await repository.findByName(userId, name);
            if (!latest) {
              return toolError(`workspace '${name}' could not be updated`, 'FAILED');
            }
            const recheck = checkExistingWorkspace(latest, name, repo, branch);
            if (recheck.status === 'match') {
              ws = latest;
            } else if (recheck.status === 'mismatch') {
              return recheck.result;
            } else {
              return mismatchError(name, 'has no repository and has already been used', repo, branch);
            }
          }
        }
      }
      const [single] = workspaceRepos(ws.config);
      return toolOk({
        workspaceId: ws.workspaceId,
        name: ws.name || name,
        gitRepoUrl: single.url,
        gitBranch: single.branch,
        created,
      });
    } catch (err: unknown) {
      return toolError(`workspace_for_repo failed: ${err instanceof Error ? err.message : String(err)}`, 'FAILED');
    }
  },
};

export default tool;
module.exports = tool;
