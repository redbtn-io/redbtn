/**
 * workspace_by_name — find or create a managed workspace by name, with no
 * repository configured.
 *
 * Returns the same shape as `workspace_for_repo`, with `gitRepoUrl: null` for
 * a newly created workspace. An existing workspace with that name is returned
 * as-is whether or not it has a repository. Concurrent creators racing on the
 * `(userId, name)` unique index both receive the single workspace.
 *
 * Ownership and metering follow `workspace_for_repo`: the workspace belongs to
 * the caller on a delegated run (`resolveRunUserId`), while its storage tier
 * comes from the owner's account (`resolveRunAccountTier`).
 */
import { changes } from '../tool-annotations';
import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { getCapabilityProfile } from '../../run/contextLookup';
import { decideWorkspace, workspaceGroups } from '../../permissions/workspace-grants';
import { workspaceRepos } from '../../workspaces/repositories';
import { WorkspaceRepository } from '../../workspaces/WorkspaceRepository';
import {
  toolOk,
  toolError,
  resolveWorkspaceDb,
  resolveRunUserId,
  resolveRunAccountTier,
  isDuplicateKeyError,
} from './workspace-common';

type AnyObject = Record<string, any>;

const MAX_WORKSPACE_NAME_CHARS = 100;

const tool: NativeToolDefinition = {
  annotations: changes(),
  description:
    'Find or create a managed workspace by name (with no repository). ' +
    'Returns {workspaceId, name, gitRepoUrl, gitBranch, created}. If a workspace with that name ' +
    'already exists for the user, it is returned as-is whether or not it has a repository. ' +
    'Pass create: false to require an existing workspace and return NOT_FOUND when missing.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Workspace name (trimmed, 1 to 100 characters)',
        minLength: 1,
        maxLength: MAX_WORKSPACE_NAME_CHARS,
      },
      create: {
        type: 'boolean',
        description: 'Create the workspace if missing (default true). With false, a missing workspace is an error (NOT_FOUND).',
      },
    },
    required: ['name'],
  },
  handler: async (args: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    if (typeof args?.name !== 'string') {
      return toolError('name is required and must be a string');
    }
    const name = args.name.trim();
    if (name.length < 1 || name.length > MAX_WORKSPACE_NAME_CHARS) {
      return toolError(`name must be between 1 and ${MAX_WORKSPACE_NAME_CHARS} characters`);
    }
    if (args?.create !== undefined && typeof args.create !== 'boolean') {
      return toolError('create must be a boolean');
    }
    const shouldCreate = args?.create ?? true;

    const userId = resolveRunUserId(context);
    if (!userId) return toolError('the run has no userId to own the workspace', 'NO_USER');
    const db = resolveWorkspaceDb(context);
    if (!db) return toolError('workspace database unavailable', 'UNAVAILABLE');

    try {
      const repository = new WorkspaceRepository(db as any);
      let ws = await repository.findByName(userId, name);
      let created = false;
      if (!ws) {
        if (!shouldCreate) {
          return toolError(`There is no workspace named '${name}'.`, 'NOT_FOUND');
        }
        try {
          ws = await repository.createWorkspace({
            userId,
            name,
            description: `Managed workspace: ${name}`,
            config: {},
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
      const repos = workspaceRepos(ws.config);
      // The list may have changed since dispatch resolved the address.
      const profile = getCapabilityProfile(context.state);
      if (profile && (repos.length > 1 || process.env.PERMISSIONS_SHADOW !== 'true')) {
        const access = decideWorkspace(profile, 'execute', workspaceGroups(ws.workspaceId, repos));
        if (!access.allowed) return toolError(access.reason ?? 'Workspace access denied', 'FORBIDDEN');
      }
      const single = repos.length === 1 ? repos[0] : undefined;
      return toolOk({
        workspaceId: ws.workspaceId,
        name: ws.name || name,
        ...(repos.length > 1 ? { repos } : {}),
        gitRepoUrl: single?.url ?? null,
        gitBranch: single?.branch ?? (repos.length ? null : ws.config?.gitBranch || 'main'),
        created,
      });
    } catch (err: unknown) {
      return toolError(
        `workspace_by_name failed: ${err instanceof Error ? err.message : String(err)}`,
        'FAILED',
      );
    }
  },
};

export default tool;
module.exports = tool;
