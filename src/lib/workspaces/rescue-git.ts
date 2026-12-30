import { execFile } from 'node:child_process';
import { mkdtemp, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { redactSensitive } from '../utils/redact-sensitive';

const exec = promisify(execFile);

export function rescueBranch(runId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,110}$/.test(runId)) throw new Error('Invalid rescue run id');
  return 'red/rescue-' + runId;
}

export type RescueStatus = 'saved' | 'clean' | 'pushed' | 'secret' | 'exists' | 'failed' | 'pending';

function secret(text: string): boolean {
  return redactSensitive(text) !== text ||
    /(?:password|passwd|api[_-]?key|secret|token)["']?\s*[:=]\s*["']?[a-zA-Z0-9_+.\/-]{8,}/i.test(text) ||
    /\b(?:xox[baprs]-|AIza|sk_live_)[\w-]{12,}/.test(text);
}

/**
 * Worker side of the node-scoped rescue operation. The worker must fence
 * writers and provide the verified checkout and the same authenticated
 * remote as workspace_ship. Never trust a checkout's origin or hooks.
 * A temporary index preserves both staged and working versions. No checkout,
 * ref update or change to the user's index, including on a rejected push.
 */
export async function rescueGit(cwd: string, remote: string, runId: string): Promise<RescueStatus> {
  const ref = 'refs/heads/' + rescueBranch(runId);
  const temp = await mkdtemp(join(tmpdir(), 'lane-rescue-'));
  try {
    const env = {
      ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_AUTHOR_NAME: 'Workspace rescue', GIT_AUTHOR_EMAIL: 'rescue@redbtn.io',
      GIT_COMMITTER_NAME: 'Workspace rescue', GIT_COMMITTER_EMAIL: 'rescue@redbtn.io',
    };
    const run = async (args: string[], local = false) => {
      const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: local ? cwd : temp, env, maxBuffer: 64 * 1024 * 1024,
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
      try { await copyFile(join(cwd, '.git', path), join(temp, '.git', path)); }
      catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    };
    await copy('info/exclude');
    const refs = (await git('ls-remote', '--heads', '--', remote)).trim().split('\n').map(line => line.split('\t'));
    const known: string[] = [];
    for (const [sha] of refs) {
      if (!/^[a-f0-9]{40}$/.test(sha)) continue;
      try { await git('cat-file', '-e', sha + '^{commit}'); known.push(sha); }
      catch { /* unrelated tip not in this clone */ }
    }
    if (!known.length) return 'failed'; // cannot establish a trusted baseline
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
    await git('add', '-A');
    await restoreIgnored();
    await commit('Workspace work');
    if (tip === head && !outgoing) return 'clean';
    if (prior) return prior[0] === tip ? 'pushed' : 'exists';

    // Inspect the immutable objects to be pushed, including intermediate
    // commits and binary blobs. Never return their contents or git stderr.
    const objects = (await git('rev-list', '--objects', '--no-object-names', tip, ...excludes)).trim();
    for (const oid of objects.split('\n').filter(Boolean)) {
      const kind = (await git('cat-file', '-t', oid)).trim();
      if ((kind === 'blob' || kind === 'commit') && secret(await git('cat-file', kind, oid))) return 'secret';
    }
    for (const oid of outgoing.split('\n').filter(Boolean)) {
      await git('read-tree', oid);
      const excluded = new Set(await ignored());
      const files = await git('diff-tree', '-m', '--root', '--no-commit-id', '-r', '--name-only', '-z', oid);
      if (files.split('\0').some(path => excluded.has(path))) return 'failed';
    }
    // An empty expected value means the remote must still have NO such ref.
    await git('push', '--force-with-lease=' + ref + ':', '--', remote, tip + ':' + ref);
    return 'saved';
  } catch {
    return 'failed';
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
