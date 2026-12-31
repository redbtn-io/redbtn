import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from 'mongodb';
import { WORKSPACE_QUEUE, type LifecycleQueue } from '../../src/lib/workspaces/WorkspaceLifecycle';
import type { Runner } from '../../src/lib/workspaces/rescue-git';

const ENV = { GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'agent@example.org', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'agent@example.org' };
export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

interface Container { node: string; dir: string; alive: boolean; procs: Set<ChildProcess> }

/** A shell in the folder, reached the way the engine reaches a runner. Paths under /workspace only. */
export function localRunner(container: Container, home: string): Runner {
  const map = (path = '/workspace') => {
    if (path !== '/workspace' && !path.startsWith('/workspace/')) throw new Error('Outside the workspace: ' + path);
    return container.dir + path.slice('/workspace'.length);
  };
  return {
    exec: (command, options = {}) => new Promise((resolve, reject) => {
      if (!container.alive) return reject(new Error('The runner is gone'));
      const child = spawn('bash', ['-c', command], { cwd: map(options.cwd), detached: true, env: { ...process.env, HOME: home } });
      container.procs.add(child);
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', (code, signal) => {
        container.procs.delete(child);
        if (signal) reject(new Error('The runner is gone'));
        else resolve({ stdout, stderr, exitCode: code, durationMs: 0, truncated: false });
      });
    }),
    async sftpRead(path, { offset = 0, length } = {}) {
      const fd = openSync(map(path), 'r');
      try {
        const buffer = Buffer.alloc(length ?? 1 << 20);
        return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, offset));
      } finally {
        closeSync(fd);
      }
    },
  };
}

/** redRun's push: a private repository borrows the folder's objects; no hooks, no folder settings. */
export function pushHead(dir: string, remote: string, branch: string): string {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const head = run(dir, '-c', 'safe.directory=*', 'rev-parse', 'HEAD');
  const bare = mkdtempSync(join(tmpdir(), 'rescue-push-'));
  try {
    run(bare, 'init', '-q', '--bare', '--template=');
    writeFileSync(join(bare, 'objects/info/alternates'), join(dir, '.git/objects') + '\n');
    const shallow = join(dir, '.git/shallow');
    if (existsSync(shallow)) {
      writeFileSync(join(bare, 'shallow'), readFileSync(shallow, 'utf8').split('\n').filter(line => /^[0-9a-f]{40}$/.test(line)).join('\n') + '\n');
    }
    run(bare, 'push', '--recurse-submodules=no', '--', remote, head + ':refs/heads/' + branch);
    // As redRun records a shipped branch in the folder.
    run(dir, '-c', 'safe.directory=*', 'update-ref', 'refs/remotes/origin/' + branch, head);
    return head;
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
}

/**
 * Stands in for redRun on a few machines: a volume is a folder named the way
 * redRun names it (`volumeNameFor`), a runner is a local shell in it, and the
 * jobs behave like redRun's. The engine, Git and MongoDB are real.
 */
export function rescueFleet(db: Db) {
  const root = mkdtempSync(join(tmpdir(), 'rescue-fleet-'));
  const home = join(root, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Agent\n\temail = agent@example.org\n');
  const remotes = new Map<string, string>();
  const containers = new Map<string, Container & { name: string }>();
  const online = new Set(['n1', 'n2']);
  const jobs: Array<{ node: string; name: string; data: Record<string, any> }> = [];
  const pulls: string[] = [];
  const github = { away: false };

  const volume = (node: string, data: Record<string, any>) => join(root, node, data.mode === 'branch'
    ? `ws_${data.workspaceId}_${String(data.checkoutKey).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48)}_data`
    : `ws_${data.workspaceId}_data`);
  const kill = (container: Container) => {
    container.alive = false;
    for (const child of container.procs) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
  };
  const dirty = (dir: string) => !existsSync(join(dir, '.git')) ? false :
    !!git(dir, 'status', '--porcelain') || !!git(dir, 'log', '--branches', '--not', '--remotes', '--oneline');

  async function job(queueName: string, name: string, data: Record<string, any>) {
    const node = queueName === WORKSPACE_QUEUE ? [...online][0] : queueName.split('--')[1];
    if (!online.has(node)) throw new Error(`${name} on ${queueName} did not complete within the wait (state: waiting)`);
    jobs.push({ node, name, data });
    if (name === 'spawn') {
      const dir = volume(node, data);
      const fresh = !existsSync(dir);
      mkdirSync(dir, { recursive: true });
      const repos = (data.repos ?? []).map((repo: any) => {
        const target = repo.path ? join(dir, repo.path) : dir;
        if (fresh) execFileSync('git', ['clone', '-q', '-b', repo.branch, remotes.get(repo.url)!, target]);
        return { path: repo.path, url: repo.url, commit: git(target, 'rev-parse', 'HEAD') };
      });
      const containerName = `ws_${data.workspaceId}_${data.checkoutId}`;
      containers.set('env_' + data.checkoutId, { name: containerName, node, dir, alive: true, procs: new Set() });
      await db.collection('environments').insertOne({ userId: data.ownerUserId, installId: data.installId, environmentId: 'env_' + data.checkoutId });
      return { ok: true, nodeId: node, containerName, volumeName: dir.split('/').pop(), repos, volumeExisted: !fresh };
    }
    if (name === 'snapshot') {
      const container = [...containers.values()].find(c => c.name === `ws_${data.workspaceId}_${data.checkoutId}`);
      if (container) kill(container);
      const dir = volume(node, data);
      const removed = data.removeVolume === true && existsSync(dir) && !dirty(dir);
      if (removed) rmSync(dir, { recursive: true, force: true });
      return { volumeRemoved: removed };
    }
    if (name === 'push') {
      const repo = (data.repos as any[]).find(r => r.path === (data.repoPath ?? '')) ?? data.repos[0];
      try {
        // Away: the real push meets a port nobody listens on.
        const remote = github.away ? 'http://127.0.0.1:9/away.git' : remotes.get(repo.url)!;
        const headSha = pushHead(join(volume(node, data), repo.path), remote, data.branch);
        if (data.pullRequest !== false) pulls.push(data.branch);
        return { ok: true, branch: data.branch, headSha, prUrl: '', nodeId: node };
      } catch (error) {
        throw new Error(`push failed on ${queueName}: ${(error as any).stderr || (error as Error).message}`);
      }
    }
    throw new Error('Unknown workspace lifecycle action: ' + name);
  }

  const queue: LifecycleQueue = {
    async hasWorkers(queueName) { return online.has(queueName.split('--')[1]); },
    runJob: job,
    async enqueue(queueName, name, data) { await job(queueName, name, data); },
  };

  return {
    root, queue, jobs, pulls, online, github,
    /** A GitHub repository with one commit on main. */
    remote(url: string, files: Record<string, string> = { 'README.md': 'base\n' }) {
      const bare = join(root, 'remotes', url.split('/').slice(-2).join('_') + '.git');
      const seed = join(root, 'seed-' + remotes.size);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      execFileSync('git', ['init', '-q', '-b', 'main', seed]);
      for (const [path, text] of Object.entries(files)) writeFileSync(join(seed, path), text);
      git(seed, 'add', '.');
      git(seed, 'commit', '-qm', 'base');
      git(seed, 'push', '-q', bare, 'main');
      remotes.set(url, bare);
      return bare;
    },
    connect: async (environmentId: string) => {
      const container = containers.get(environmentId);
      if (!container?.alive) throw new Error('Environment ' + environmentId + ' is offline');
      return localRunner(container, home);
    },
    /** The folder of a node's volume, as redRun names it. */
    folder: (node: string, data: Record<string, any>) => volume(node, data),
    /** The runner dies, with whatever it was running. */
    kill(environmentId: string) { kill(containers.get(environmentId)!); },
    branch: (url: string, branch: string) => {
      try { return git(remotes.get(url)!, 'rev-parse', '--verify', '-q', 'refs/heads/' + branch); } catch { return ''; }
    },
    bare: (url: string) => remotes.get(url)!,
    branches: (url: string) => git(remotes.get(url)!, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split('\n'),
    show: (url: string, branch: string, path: string) => git(remotes.get(url)!, 'show', branch + ':' + path),
    cleanup() {
      for (const container of containers.values()) kill(container);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
