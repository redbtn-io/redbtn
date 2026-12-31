import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, copyFile, writeFile, lstat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { patchHasSecret } from './rescue-secrets';

const exec = promisify(execFile);

/** Never throws: a run id that is not branch-safe gets a stable hashed name. redRun derives the same. */
export function rescueBranch(runId: string): string {
  if (/^[a-zA-Z0-9_-]{1,110}$/.test(runId)) return 'red/rescue-' + runId;
  return 'red/rescue-h' + createHash('sha256').update(String(runId)).digest('hex').slice(0, 32);
}

export type RescueStatus = 'saved' | 'clean' | 'pushed' | 'secret' | 'exists' | 'failed' | 'pending' | 'denied'
  | 'too-large' | 'missing' | 'unsupported';

/** Same names and defaults as redRun's rescue job. */
export function rescueLimits(env: NodeJS.ProcessEnv = process.env) {
  const read = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    maxFiles: read('WORKSPACE_RESCUE_MAX_FILES', 20_000),
    maxBytes: read('WORKSPACE_RESCUE_MAX_BYTES', 200 * 1024 * 1024),
    maxFileBytes: read('WORKSPACE_RESCUE_MAX_FILE_BYTES', 50 * 1024 * 1024),
  };
}

class TooLarge extends Error {}

/**
 * Worker side of the node-scoped rescue operation. The worker must fence
 * writers and provide the verified checkout and the same authenticated
 * remote as workspace_ship. Never trust a checkout's origin or hooks.
 * A temporary index preserves both staged and working versions. No checkout,
 * ref update or change to the user's index, including on a rejected push.
 */
export async function rescueGit(
  cwd: string, remote: string, runId: string, verifiedBase?: string,
): Promise<RescueStatus> {
  const ref = 'refs/heads/' + rescueBranch(runId);
  const temp = await mkdtemp(join(tmpdir(), 'lane-rescue-'));
  try {
    const env = {
      ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_AUTHOR_NAME: 'Workspace rescue', GIT_AUTHOR_EMAIL: 'rescue@redbtn.io',
      GIT_COMMITTER_NAME: 'Workspace rescue', GIT_COMMITTER_EMAIL: 'rescue@redbtn.io',
    };
    // Run in the worker's isolated Git environment, with only the verified
    // volume mounted. Do not follow redirected Git directories or indexes.
    if (!(await lstat(join(cwd, '.git'))).isDirectory()) return 'failed';
    const limits = rescueLimits();
    const run = async (args: string[], local = false, input?: string, maxBuffer = 64 * 1024 * 1024) => {
      const result = exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
        cwd: local ? cwd : temp, env, maxBuffer, timeout: 90_000,
      });
      result.child.stdin?.on('error', () => { /* exec reports an early exit */ }).end(input);
      const { stdout } = await result.catch((error: any) => {
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new TooLarge();
        throw error;
      });
      return stdout;
    };
    const git = (...args: string[]) => run(args);
    const head = (await run(['rev-parse', '--verify', 'HEAD^{commit}'], true)).trim();
    if (!/^[a-f0-9]{40}$/.test(head)) return 'failed';
    await git('init', '-q');
    // All network operations use a fresh git config, never the checkout's
    // credential helpers, URL rewriting rules, filters or remote settings.
    Object.assign(env, {
      GIT_DIR: join(temp, '.git'), GIT_WORK_TREE: cwd,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(cwd, '.git/objects'),
      GIT_LITERAL_PATHSPECS: '1',
    });
    const copy = async (path: string) => {
      try {
        const from = join(cwd, '.git', path);
        const stat = await lstat(from);
        if (!stat.isFile()) throw new Error('Invalid Git metadata');
        await copyFile(from, join(temp, '.git', path));
        // Keep the index's own time: Git rechecks files changed in the same
        // second as the index was written only when it can see that time.
        await utimes(join(temp, '.git', path), stat.atime, stat.mtime);
      }
      catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    };
    await copy('info/exclude');
    const refs = (await git('ls-remote', '--heads', '--', remote)).trim().split('\n').map(line => line.split('\t'));
    // A shallow lane often lacks every current remote tip once the base
    // advances. Only the node's verified spawn SHA may augment advertised
    // refs. Never take boundaries from the checkout's editable shallow file.
    const candidates = new Set(refs.map(([sha]) => sha).filter(sha => /^[a-f0-9]{40}$/.test(sha)));
    if (verifiedBase && /^[a-f0-9]{40}$/.test(verifiedBase)) candidates.add(verifiedBase);
    if (!candidates.size) return 'failed';
    const types = await run(['cat-file', '--batch-check=%(objectname) %(objecttype)'], false,
      [...candidates].join('\n') + '\n');
    const known = types.split('\n').filter(line => line.endsWith(' commit')).map(line => line.split(' ')[0]);
    if (!known.length) return 'failed';
    if (verifiedBase && known.includes(verifiedBase)) {
      await writeFile(join(temp, '.git/shallow'), verifiedBase + '\n');
    }
    const excludes = ['--not', ...known];
    const outgoing = (await git('rev-list', head, ...excludes)).trim();
    const prior = refs.find(([, name]) => name === ref);
    let tip = head;
    const commit = async (label: string) => {
      const tree = (await git('write-tree')).trim();
      if (tree !== (await git('rev-parse', tip + '^{tree}')).trim()) {
        tip = (await git('commit-tree', tree, '-p', tip, '-m', label + ' for ' + runId)).trim();
      }
    };
    const ignored = async () => (await git('ls-files', '-ci', '--exclude-standard', '-z')).split('\0').filter(Boolean);
    const restoreIgnored = async () => {
      for (const path of await ignored()) await git('reset', '-q', head, '--', path);
    };
    await git('read-tree', head);
    await copy('index');
    await restoreIgnored();
    await commit('Staged work');
    // Count what `add -A` would write before writing any object.
    let files = 0, bytes = 0;
    for (const path of (await git('ls-files', '-z', '-o', '-m', '--exclude-standard')).split('\0').filter(Boolean)) {
      const size = await lstat(join(cwd, path)).then(stat => stat.isFile() ? stat.size : 0, () => 0);
      files++;
      bytes += size;
      if (files > limits.maxFiles || bytes > limits.maxBytes || size > limits.maxFileBytes) return 'too-large';
    }
    await git('add', '-A');
    await restoreIgnored();
    await commit('Workspace work');
    if (tip === head && !outgoing) return 'clean';
    if (prior) return prior[0] === tip ? 'pushed' : 'exists';

    // Scan only what this push adds: added lines, commit messages and file
    // names of every outgoing commit, including binary content as text.
    const patch = await run(['log', '-p', '-a', '-U0', '--no-ext-diff', '--no-textconv', '--no-color',
      '--diff-merges=first-parent', '--format=%B', tip, ...excludes], false, undefined, limits.maxBytes * 2);
    if (patchHasSecret(patch)) return 'secret';
    for (const oid of outgoing.split('\n').filter(Boolean)) {
      await git('read-tree', oid);
      const excluded = new Set(await ignored());
      const changed = await git('diff-tree', '-m', '--root', '--no-commit-id', '-r', '--name-only', '-z', oid);
      if (changed.split('\0').some(path => excluded.has(path))) return 'failed';
    }
    // An empty expected value means the remote must still have NO such ref.
    await git('push', '--no-follow-tags', '--force-with-lease=' + ref + ':', '--', remote, tip + ':' + ref);
    return 'saved';
  } catch (error) {
    return error instanceof TooLarge ? 'too-large' : 'failed';
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
