import { vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceSession, workspaceNodeQueue, type LifecycleQueue } from '../../src/lib/workspaces/WorkspaceLifecycle';
import { handleWorkspaceRescue } from '../../src/lib/workspaces/rescue';

// Only the queue, installation lookup and Mongo writes are local stand-ins.
// Both sides of the lifecycle contract use the real checkout and bare Git remote.
export function rescueFixture(reason: string) {
  const root = mkdtempSync(join(tmpdir(), 'lane-release-'));
  const cwd = join(root, 'work');
  const remote = join(root, 'origin.git');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  git('init', '-q', '--bare', remote);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base', '--allow-empty');
  git('push', '-q', remote, 'HEAD');
  writeFileSync(join(cwd, 'file'), reason === 'secret' ? 'ghp_' + 'A'.repeat(36) : reason);

  const runId = 'run_' + reason.replace(/ /g, '_');
  const branch = 'refs/heads/red/rescue-' + runId;
  const repo = { path: '', url: 'https://github.com/org/repo', branch: 'main', commit: git('rev-parse', 'HEAD') };
  const target = { cwd, remote, repo, runId, checkoutId: 'chk', workspaceId: 'ws', ownerUserId: 'user-1', volumeName: 'actual' };
  const workspace = { workspaceId: 'ws', userId: 'user-1', config: { repos: [repo] } };
  const checkout = { checkoutId: target.checkoutId, volumeName: target.volumeName, runId, mode: 'branch', checkoutKey: 'key', repos: [repo], rescueOnRelease: true };
  const released = vi.fn(async () => {});
  const store = { releaseWorkspace: released, clearWorkspaceNode: async () => {}, setWorkspaceNode: async () => {} };
  const jobs: string[] = [];
  let removeVolume: unknown;
  let pending: Record<string, unknown> | undefined;
  const record = (queue: string, name: string, data: Record<string, unknown>) => {
    if (queue !== workspaceNodeQueue('node')) throw new Error('wrong node');
    jobs.push(name);
    if (name === 'snapshot') removeVolume = data.removeVolume;
  };
  const queue: LifecycleQueue = {
    async hasWorkers() { return reason !== 'offline'; },
    async enqueue(queue, name, data) {
      record(queue, name, data);
      if (name === 'rescue') pending = data;
    },
    async runJob(queue, name, data) {
      record(queue, name, data);
      return name === 'rescue' ? handleWorkspaceRescue(data, target) : { volumeRemoved: data.removeVolume };
    },
  };
  const session = new WorkspaceSession(store as any, { workspace, checkout, nodeId: 'node' } as any, queue, 1_800_000);
  return {
    session, runId, jobs, released,
    removeVolume: () => removeVolume,
    branchExists: () => !!git('ls-remote', remote, branch),
    read: () => git('--git-dir=' + remote, 'show', branch + ':file'),
    reconnect: () => handleWorkspaceRescue(pending!, target),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
