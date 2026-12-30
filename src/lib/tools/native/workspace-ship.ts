/**
 * workspace_ship — push the workspace's committed work as a branch and open
 * the pull request, from inside a run that holds a managed workspace.
 *
 * The container never holds a GitHub credential. This asks the node that
 * owns the working copy (its redrun worker) to push with the platform's
 * GitHub App token and open (or find) the PR. The bridge pins
 * `environmentId` to the run's workspace environment; the capability gate
 * (`workspace:write`, 0.0.296) addresses the call by the workspace whose
 * checkout runs in that environment — see permissions/workspace-address.ts.
 */
import { runIdentity } from '../../run/identity';
import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { workerRemote, workspaceRepos, jobRepo, selectRepo, sameRepository, REPOSITORY_RENAMED } from '../../workspaces/repositories';
import { WorkspaceRepository } from '../../workspaces/WorkspaceRepository';
import { workspaceNodeQueue } from '../../workspaces/WorkspaceLifecycle';
import {
  toolOk,
  toolError,
  resolveWorkspaceDb,
  resolveRunUserId,
  resolveLifecycleQueue,
  resolveJobInstallation,
  resolveDelegatedFromUserId,
  noteShippedPullRequest,
  BRANCH_RE,
} from './workspace-common';

import type { WorkspaceRepo, WorkspaceRepoStatus } from '../../workspaces/types';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { environmentManager } from '../../environments/EnvironmentManager';
import { enforceToolCapability } from '../../permissions/enforce';
import { decideWorkspace, workspaceGroups, recordShippedPullRequest, workspaceAliases, repoSlug, repoSlugFromPullRequestUrl, decideShipBase } from '../../permissions/workspace-grants';
import { getCapabilityProfile } from '../../run/contextLookup';
import { persistDenial } from '../../permissions/persist-denial';
import { CapabilityDeniedError } from '../../permissions/types';

type AnyObject = Record<string, any>;
const PUSH_TIMEOUT_MS = 5 * 60 * 1000;

/** Probe only the pinned checkout. A failed probe must never count as clean. */
async function changedRepos(
  context: NativeToolContext, repos: WorkspaceRepo[], userId: string, environmentId: string, checkout?: WorkspaceRepoStatus[],
): Promise<WorkspaceRepo[]> {
  enforceToolCapability(getCapabilityProfile(context.state), 'run_command', { environmentId });
  const { env, sshKey } = await loadAndResolveEnvironment(environmentId, userId);
  const session = await environmentManager.acquire(env, sshKey, userId);
  const changed = [];
  for (const repo of repos) {
    const initial = checkout?.find(r => r.path === repo.path)?.commit;
    // Kept copies may already be ahead of origin before this run starts.
    const baseline = typeof initial === 'string' && /^[0-9a-f]{7,64}$/i.test(initial)
      ? initial : 'refs/remotes/origin/' + repo.branch;
    const command = [
      'set -e',
      'dirty=$(git --no-optional-locks status --porcelain --untracked-files=normal)',
      "base=$(git rev-parse --verify '" + baseline + "')",
      'ahead=$(git rev-list --count "$base"..HEAD)',
      'if [ -n "$dirty" ] || [ "$ahead" -gt 0 ]; then echo changed; else echo clean; fi',
    ].join('\n');
    const result = await session.exec(command, {
      cwd: '/workspace/' + repo.path, timeout: 30_000, abortSignal: context.abortSignal ?? undefined,
    });
    const status = result.stdout.trim();
    if (result.exitCode !== 0 || !['clean', 'changed'].includes(status)) {
      throw new Error('Could not check changes in ' + repo.path + '. Specify repo explicitly.');
    }
    if (status === 'changed') changed.push(repo);
  }
  return changed;
}

const tool: NativeToolDefinition = {
  description:
    'Push the committed work in /workspace to a branch on GitHub and open a pull request into the base branch. ' +
    'Commit first (git add / git commit); this pushes HEAD. Returns {prUrl, prNumber, branch, headSha, created}. ' +
    'Call once per changed repository. For related PRs pass the same ordered list of repositories in mergeOrder each time. ' +
    'The platform merges the PR after its checks pass; you do not merge.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Repository URL, owner/name[@branch] or checkout folder. Omit for a single repository or one changed repository.' },
      mergeOrder: { type: 'array', items: { type: 'string' }, description: 'Repositories in this PR set, in merge order (owner/name or folder).' },
      branch: { type: 'string', description: 'Remote branch name to push HEAD to (e.g. red/fix-login-redirect)' },
      title: { type: 'string', description: 'Pull request title' },
      body: { type: 'string', description: 'Pull request description (markdown)' },
      base: { type: 'string', description: 'Base branch (defaults to the workspace base branch; another branch needs a write grant naming it)' },
      environmentId: { type: 'string', description: 'Pinned by the platform; do not set' },
    },
    required: ['branch', 'title'],
  },
  handler: async (args: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const ws = { ...context?.state?.data?.ws };
    if (typeof ws.workspaceId !== 'string' || !ws.workspaceId || !ws.checkoutId || !ws.nodeId) {
      return toolError('this run holds no managed workspace checkout (nothing to ship)', 'NO_WORKSPACE');
    }
    const branch = String(args?.branch || '').trim();
    if (!BRANCH_RE.test(branch)) return toolError('branch is not a valid git branch name');
    const title = String(args?.title || '').trim();
    if (!title) return toolError('title is required');
    const db = resolveWorkspaceDb(context);
    if (!db) return toolError('workspace database unavailable', 'UNAVAILABLE');
    const delegatedFromUserId = resolveDelegatedFromUserId(context);
    try {
      const workspace = await new WorkspaceRepository(db as any).getWorkspaceForUser(ws.workspaceId, resolveRunUserId(context));
      if (!workspace) return toolError(`workspace ${ws.workspaceId} not found`, 'NOT_FOUND');
      const repos = workspaceRepos(workspace.config);
      if (!repos.length) return toolError('this workspace has no repository configured', 'NO_REPO');
      // Recheck the current list before even inspecting a checkout held by another scope.
      const profile = getCapabilityProfile(context.state);
      const runId = runIdentity(context)?.runId;
      const stored = workspace.activeCheckouts?.find(c => c.checkoutId === ws.checkoutId && c.runId === runId);
      if (!runId || !stored || !stored.nodeId || !stored.environmentId ||
          !(new Date(stored.leaseExpiresAt).getTime() > Date.now()) ||
          stored.nodeId !== ws.nodeId || (ws.environmentId && stored.environmentId !== ws.environmentId) ||
          (args.environmentId && stored.environmentId !== args.environmentId)) {
        return toolError('This run does not hold the requested workspace checkout.', 'NO_WORKSPACE');
      }
      const groups = workspaceGroups(ws.workspaceId, repos, stored.repos, ws.repos);
      if (profile && (groups.length > 1 || process.env.PERMISSIONS_SHADOW !== 'true')) {
        const write = decideWorkspace(profile, 'write', groups);
        if (!write.allowed) return toolError(write.reason ?? 'workspace:write is required', 'FORBIDDEN');
      }
      for (const held of [stored.repos, ws.repos]) {
        if (!Array.isArray(held)) continue;
        for (const repo of repos) {
          const folder = held.find(r => r.path === repo.path);
          if (!folder || !sameRepository(repo.url, folder.url) || (repos.length > 1 && folder.branch !== repo.branch)) {
            return toolError('The checkout in /workspace/' + repo.path + ' no longer matches the configured repository or base branch. ' +
              'If it was renamed on GitHub, update the workspace and open a new checkout.', 'CHECKOUT_MISMATCH');
          }
        }
      }
      const selector = repos.length > 1 ? String(args.repo ?? '').trim() : '';
      let target = selectRepo(repos, selector);
      if (!selector && repos.length > 1) {
        let changed: WorkspaceRepo[];
        try {
          changed = await changedRepos(context, repos, workspace.userId, stored.environmentId, stored.repos ?? ws.repos);
        } catch (err) {
          if (err instanceof CapabilityDeniedError) {
            return toolError('Specify repo. Checking for changes requires command access to this checkout.', 'REPO_REQUIRED');
          }
          throw err;
        }
        if (changed.length !== 1) {
          const names = changed.map(r => repoSlug(r.url)).join(', ') || 'none';
          return toolError('Specify repo. Repositories with changes: ' + names, 'REPO_REQUIRED');
        }
        target = changed[0];
      }
      if (!target) return toolError('Unknown repository or folder', 'NO_REPO');
      const { url: gitRepoUrl, branch: configuredBase, path: repoPath } = target;
      const aliases = workspaceAliases({ workspaceId: ws.workspaceId, repo: gitRepoUrl, branch: configuredBase });
      let body = typeof args.body === 'string' ? args.body : '';
      const mergeOrder = repos.length > 1 ? args.mergeOrder : undefined;
      if (mergeOrder !== undefined && !Array.isArray(mergeOrder)) return toolError('mergeOrder must be a list of repositories');
      if (mergeOrder?.length) {
        const order: WorkspaceRepo[] = [];
        for (const name of mergeOrder) {
          const member = typeof name === 'string' && name.trim() && selectRepo(repos, name.trim());
          if (!member || order.includes(member)) return toolError('Unknown or duplicate repository in mergeOrder');
          order.push(member);
        }
        if (!order.includes(target)) return toolError('mergeOrder must include the selected repository');
        if (order.length > 1) {
          const lines = order.map((r: WorkspaceRepo, i: number) => (i + 1) + '. ' + repoSlug(r.url) + (r === target ? ' (this PR)' : ''));
          body = [body, '## Merge order', lines.join('\n')].filter(Boolean).join('\n\n');
        }
      }
      // The PR's base. Into the workspace's own base branch, the dispatch
      // gate's workspace:write on the workspace is enough; into any OTHER
      // branch (e.g. `main` from a `beta` workspace) the profile must grant
      // workspace:write on `<o>/<r>@<base>` itself (decideShipBase). Checked
      // before anything is pushed.
      const base = (typeof args?.base === 'string' && args.base.trim()) || configuredBase;
      if (base !== configuredBase) {
        if (!BRANCH_RE.test(base)) return toolError('base is not a valid git branch name');
        if (profile) {
          const decision = decideShipBase(profile, { repo: gitRepoUrl, configuredBase }, base);
          if (!decision.allowed) {
            persistDenial(
              context,
              'workspace_ship',
              new CapabilityDeniedError({
                resource: 'workspace',
                action: 'write',
                address: decision.address ?? base,
                profileName: profile.name ?? 'unnamed-profile',
                message: decision.reason ?? 'Permission denied.',
              }),
            );
            return toolError(decision.reason ?? `opening a pull request into '${base}' is not allowed`, 'FORBIDDEN');
          }
        }
      }
      // The push needs a token for THIS owner's App installation. On a
      // delegated run the workspace was created under the CALLER
      // (`workspace_for_repo` → `resolveRunUserId`), so `workspace.userId` is
      // already the caller and this resolves the caller's installation — no
      // second identity decision to get wrong here.
      const { githubInstallationId, error } = await resolveJobInstallation(workspace.userId, gitRepoUrl);
      if (error) return error;
      const remote = workerRemote(workspace.config, target);
      const result = await resolveLifecycleQueue(context).runJob(
        workspaceNodeQueue(stored.nodeId),
        'push',
        {
          action: 'push',
          workspaceId: ws.workspaceId,
          checkoutId: ws.checkoutId,
          mode: stored.mode,
          checkoutKey: stored.checkoutKey,
          branch,
          title,
          body,
          base,
          repos: repos.map(repo => repo === target ? jobRepo(remote, githubInstallationId) : repo),
          ...(repos.length === 1 ? { gitRepoUrl: remote.url } : { repoPath }),
          ownerUserId: workspace.userId,
          githubInstallationId,
          // Audit only — whose automation delegated this run, when it was
          // delegated at all. Nothing on the worker resolves against it.
          ...(delegatedFromUserId ? { delegatedFromUserId } : {}),
        },
        PUSH_TIMEOUT_MS
      );
      const expected = repoSlug(gitRepoUrl);
      if (result?.prUrl && expected && repoSlugFromPullRequestUrl(result.prUrl) !== expected) {
        return toolError(REPOSITORY_RENAMED + ' Check GitHub before repeating the push.', 'REPO_RENAMED');
      }
      // The pull request is known here and nowhere else. Parked on the active
      // checkout, the release copies it into the workspace's history, so the
      // detail page can say what this run shipped. Never fatal: the push
      // already happened, and a bookkeeping failure must not report it as one.
      await noteShippedPullRequest(context, ws, { prUrl: result?.prUrl });
      // Remember the PR for the capability gate: a later workspace_merge of
      // it in this run is also addressed by this workspace when the PR targets
      // the workspace's base branch, so `workspace:control` on the workspace
      // covers merging what the run itself shipped into its base. See
      // permissions/workspace-address.ts.
      if (result?.prUrl) {
        recordShippedPullRequest(runId, result.prUrl, {
          workspaceId: ws.workspaceId,
          aliases,
          repo: repoSlug(gitRepoUrl),
          prUrl: result.prUrl,
          base,
          workspaceBranch: configuredBase,
        });
      }
      return toolOk(result ?? { ok: false });
    } catch (err: unknown) {
      return toolError(`workspace_ship failed: ${err instanceof Error ? err.message : String(err)}`, 'FAILED');
    }
  },
};

export default tool;
module.exports = tool;
