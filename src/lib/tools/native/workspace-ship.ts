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
import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { workspaceRepos, repositoryFields, selectRepo } from '../../workspaces/repositories';
import { WorkspaceRepository } from '../../workspaces/WorkspaceRepository';
import { workspaceNodeQueue } from '../../workspaces/WorkspaceLifecycle';
import {
  toolOk,
  toolError,
  resolveWorkspaceDb,
  resolveLifecycleQueue,
  resolveJobInstallation,
  resolveDelegatedFromUserId,
  noteShippedPullRequest,
  BRANCH_RE,
} from './workspace-common';

import type { WorkspaceRepo } from '../../workspaces/types';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { environmentManager } from '../../environments/EnvironmentManager';
import { enforceToolCapability } from '../../permissions/enforce';
import { decideWorkspace, recordShippedPullRequest, workspaceAliases, repoSlug, decideShipBase } from '../../permissions/workspace-grants';
import { getCapabilityProfile } from '../../run/contextLookup';
import { persistDenial } from '../../permissions/persist-denial';
import { CapabilityDeniedError } from '../../permissions/types';

type AnyObject = Record<string, any>;
const PUSH_TIMEOUT_MS = 5 * 60 * 1000;

/** Probe only the pinned checkout. A failed probe must never count as clean. */
async function changedRepos(context: NativeToolContext, repos: WorkspaceRepo[], userId: string): Promise<WorkspaceRepo[]> {
  const ws = context.state.data.ws;
  const environmentId = ws.environmentId;
  enforceToolCapability(getCapabilityProfile(context.state), 'run_command', { environmentId });
  const { env, sshKey } = await loadAndResolveEnvironment(environmentId, userId);
  const session = await environmentManager.acquire(env, sshKey, userId);
  const changed = [];
  for (const repo of repos) {
    const initial = ws.repos?.find((r: WorkspaceRepo) => r.path === repo.path)?.commit;
    // Some branch checkouts have no remote tracking ref. The spawn commit
    // still lets us detect work committed in this checkout.
    const fallback = /^[0-9a-f]{7,64}$/i.test(initial) ? " || git rev-parse --verify " + initial : '';
    const command = [
      'set -e',
      'dirty=$(git --no-optional-locks status --porcelain --untracked-files=normal)',
      "base=$(git rev-parse --verify 'refs/remotes/origin/" + repo.branch + "' 2>/dev/null" + fallback + ')',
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
      repo: { type: 'string', description: 'owner/name or checkout folder. Omit for a single repository or one changed repository.' },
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
    const ws = context?.state?.data?.ws;
    if (!ws?.workspaceId || !ws?.checkoutId || !ws?.nodeId) {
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
      const workspace = await new WorkspaceRepository(db as any).getWorkspace(ws.workspaceId);
      if (!workspace) return toolError(`workspace ${ws.workspaceId} not found`, 'NOT_FOUND');
      const repos = workspaceRepos(workspace.config);
      if (!repos.length) return toolError('this workspace has no repository configured', 'NO_REPO');
      const selector = String(args.repo ?? '').trim();
      let target = selectRepo(repos, selector);
      if (!selector && repos.length > 1) {
        const changed = await changedRepos(context, repos, workspace.userId);
        if (changed.length !== 1) {
          const names = changed.map(r => repoSlug(r.url)).join(', ') || 'none';
          return toolError('Specify repo. Repositories with changes: ' + names, 'REPO_REQUIRED');
        }
        target = changed[0];
      }
      if (!target) return toolError('Unknown repository or folder: ' + selector, 'NO_REPO');
      const { url: gitRepoUrl, branch: configuredBase, path: repoPath } = target;
      const aliases = workspaceAliases({ workspaceId: ws.workspaceId, repo: gitRepoUrl, branch: configuredBase });
      const profile = getCapabilityProfile(context.state);
      if (profile) {
        const write = decideWorkspace(profile, 'write', aliases);
        if (!write.allowed) return toolError(write.reason ?? 'workspace:write is required', 'FORBIDDEN');
      }
      let body = typeof args.body === 'string' ? args.body : '';
      if (args.mergeOrder !== undefined) {
        if (!Array.isArray(args.mergeOrder)) return toolError('mergeOrder must be a list of repositories');
        const order: WorkspaceRepo[] = [];
        for (const name of args.mergeOrder) {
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
      const result = await resolveLifecycleQueue(context).runJob(
        workspaceNodeQueue(String(ws.nodeId)),
        'push',
        {
          action: 'push',
          workspaceId: ws.workspaceId,
          checkoutId: ws.checkoutId,
          mode: ws.mode || 'exclusive',
          checkoutKey: ws.checkoutKey || 'trunk',
          branch,
          title,
          body,
          base,
          ...repositoryFields(repos),
          repoPath,
          ownerUserId: workspace.userId,
          githubInstallationId,
          // Audit only — whose automation delegated this run, when it was
          // delegated at all. Nothing on the worker resolves against it.
          ...(delegatedFromUserId ? { delegatedFromUserId } : {}),
        },
        PUSH_TIMEOUT_MS
      );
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
        recordShippedPullRequest(context?.runId || context?.state?.runId || context?.state?.data?.runId, result.prUrl, {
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
