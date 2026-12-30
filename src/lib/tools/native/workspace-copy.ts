import { loanConnector } from '../../environments/loan-connector';
import type { IEnvironmentSession } from '../../environments/IEnvironmentSession';
import { findWorkspaceCheckoutByEnv, RUN_SCOPE } from '../../permissions/workspace-grants';
import { runExecGuard } from '../../permissions/exec-guard';
import { enforceToolCapability } from '../../permissions/enforce';
import { getCapabilityProfile } from '../../run/contextLookup';
import type { NativeToolDefinition } from '../native-registry';

export const COPY_LIMIT = 8 * 1024 * 1024;

type Files = Pick<IEnvironmentSession, 'sftpStat' | 'sftpRead' | 'sftpWrite'>;

// Keep the machine's relay pin on machine operations only. Even after a
// session has been acquired each SFTP call opens a fresh relay request.
function checkoutFiles(session: IEnvironmentSession): Files {
  return {
    sftpStat: path => loanConnector.exit(() => session.sftpStat(path)),
    sftpRead: (path, options) => loanConnector.exit(() => session.sftpRead(path, options)),
    sftpWrite: (path, bytes) => loanConnector.exit(() => session.sftpWrite(path, bytes)),
  };
}

export async function copyFile(from: Files, source: string, to: Files,
  destination: string, signal: AbortSignal) {
  const stat = await from.sftpStat(source);
  if (!stat.isFile || stat.isSymbolicLink || !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > COPY_LIMIT) {
    throw new Error('Choose a regular file of at most 8 MiB.');
  }
  signal.throwIfAborted();
  const bytes = await from.sftpRead(source, { offset: 0, length: Math.min(COPY_LIMIT, stat.size + 1) });
  if (bytes.length !== stat.size || bytes.length > COPY_LIMIT) throw new Error('Source file changed during transfer.');
  signal.throwIfAborted();
  await to.sftpWrite(destination, bytes);
  return bytes.length;
}

export const workspaceCopy: NativeToolDefinition = {
  server: 'system',
  description: 'Copy a regular file (up to 8 MiB) between this checkout and a lent machine, overwriting the destination. Returns the byte count only.',
  inputSchema: {
    type: 'object',
    properties: {
      environmentId: { type: 'string', description: 'Lent machine ID' },
      direction: { type: 'string', enum: ['to_machine', 'to_workspace'] },
      workspacePath: { type: 'string', description: 'Absolute file path under /workspace/' },
      machinePath: { type: 'string', description: 'File path in your own folder on the lent machine' },
    },
    required: ['environmentId', 'direction', 'workspacePath', 'machinePath'],
  },
  async handler(args, context) {
    const binding = loanConnector.getStore();
    const { environmentId, direction, workspacePath, machinePath } = args;
    const checkout = findWorkspaceCheckoutByEnv(context.runId, context.state.data?.environmentId);
    if (!binding || binding.target.environmentId !== environmentId || checkout?.scopeKey !== RUN_SCOPE ||
        checkout.environmentId === environmentId || !['to_machine', 'to_workspace'].includes(direction) ||
        typeof machinePath !== 'string' || !machinePath || typeof workspacePath !== 'string' ||
        !workspacePath.startsWith('/workspace/') || workspacePath.split('/').includes('..')) {
      throw new Error('Choose the current checkout, one lent machine, a direction and two file paths.');
    }
    const { target, signal } = binding;
    const { loadAndResolveEnvironment } = await import('../../environments/loadAndResolveEnvironment');
    const { environmentManager } = await import('../../environments/EnvironmentManager');
    async function session(id: string) {
      const { env, sshKey } = await loadAndResolveEnvironment(id, target.userId);
      return environmentManager.acquire(env, sshKey, target.userId);
    }
    const workspace = await loanConnector.exit(async () => {
      const pin = { environmentId: checkout.environmentId };
      enforceToolCapability(getCapabilityProfile(context.state), 'run_command', pin);
      await runExecGuard(context, 'workspace_copy', pin);
      return checkoutFiles(await session(checkout.environmentId));
    });
    const remote = await session(environmentId);
    const bytes = direction === 'to_machine'
      ? await copyFile(workspace, workspacePath, remote, machinePath, signal)
      : await copyFile(remote, machinePath, workspace, workspacePath, signal);
    return { content: [{ type: 'text', text: JSON.stringify({ bytes }) }] };
  },
};
