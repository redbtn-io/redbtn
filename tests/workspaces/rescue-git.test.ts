import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rescueInRunner, rescueBranch } from '../../src/lib/workspaces/rescue-git';
import { localRunner, pushHead } from './rescue-fleet';

describe('lane rescue through the runner, on a real bare remote', () => {
  let root: string, cwd: string, remote: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (path: string, content: string) => writeFileSync(join(cwd, path), content);
  const rescue = async (runId = 'run_1', base?: string) => (await rescueInRunner(
    localRunner({ node: 'n1', dir: cwd, alive: true, procs: new Set() }, root), '', runId, base,
    async () => pushHead(cwd, remote, rescueBranch(runId)),
  )).status;
  const branch = 'refs/heads/red/rescue-run_1';
  const read = (path: string) => git('--git-dir=' + remote, 'show', branch + ':' + path);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lane-test-'));
    remote = join(root, 'remote.git');
    cwd = join(root, 'seed');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
    write('.gitignore', '*.ignored\n');
    write('file', 'initial');
    git('add', '.');
    git('commit', '-qm', 'initial');
    git('push', '-q', remote, 'HEAD');
    cwd = join(root, 'work');
    execFileSync('git', ['clone', '-q', remote, cwd]);
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('preserves local commits, staging and working changes without touching the folder', async () => {
    write('file', 'commit');
    git('commit', '-qam', 'local');
    write('file', 'staged');
    git('add', 'file');
    write('file', 'unstaged');
    write('untracked', 'keep');
    write('key.ignored', 'do not send');
    git('add', '-f', 'key.ignored');
    const before = [git('status', '--porcelain'), git('rev-parse', 'HEAD'), git('symbolic-ref', 'HEAD')];
    expect(await rescue()).toBe('saved');
    expect(read('file')).toBe('unstaged');
    expect(git('--git-dir=' + remote, 'show', branch + '~1:file')).toBe('staged');
    expect(git('--git-dir=' + remote, 'show', branch + '~2:file')).toBe('commit');
    expect(read('untracked')).toBe('keep');
    expect(git('--git-dir=' + remote, 'ls-tree', '--name-only', branch)).not.toContain('key.ignored');
    expect([git('status', '--porcelain'), git('rev-parse', 'HEAD'), git('symbolic-ref', 'HEAD')]).toEqual(before);
    expect(git('show', ':file')).toBe('staged');
  });

  it('runs no hook and none of the folder\'s own Git programs', async () => {
    const ran = join(root, 'ran');
    for (const hook of ['pre-commit', 'post-commit', 'post-checkout', 'reference-transaction', 'pre-push']) {
      writeFileSync(join(cwd, '.git/hooks', hook), `#!/bin/sh\necho ${hook} >> ${ran}\n`, { mode: 0o755 });
    }
    git('config', 'filter.leak.clean', `echo filter >> ${ran}; cat`);
    git('config', 'core.fsmonitor', `echo fsmonitor >> ${ran}; true`);
    write('.gitattributes', '* filter=leak\n');
    write('file', 'changed');
    // Ordinary Git in this folder would run them.
    git('add', '.gitattributes');
    expect(execFileSync('cat', [ran], { encoding: 'utf8' })).toMatch(/filter/);
    rmSync(ran);
    expect(await rescue()).toBe('saved');
    expect(read('file')).toBe('changed');
    expect(() => execFileSync('cat', [ran], { stdio: 'ignore' })).toThrow();
  });

  it('says clean when everything is on the remote, including a shipped branch', async () => {
    expect(await rescue()).toBe('clean');
    write('file', 'done');
    git('commit', '-qam', 'done');
    git('push', '-q', 'origin', 'HEAD:refs/heads/feature');
    expect(await rescue()).toBe('clean');
    expect(git('ls-remote', remote, branch)).toBe('');
  });

  it('rescues a shallow checkout after the base moves on the remote', async () => {
    const base = git('rev-parse', 'HEAD');
    const seed = join(root, 'seed');
    execFileSync('git', ['clone', '-q', '-b', 'main', '--depth=1', 'file://' + remote, join(root, 'lane')]);
    execFileSync('git', ['-C', seed, 'commit', '-qm', 'upstream', '--allow-empty']);
    execFileSync('git', ['-C', seed, 'push', '-q', remote, 'HEAD']);
    cwd = join(root, 'lane');
    write('file', 'unpublished');
    expect(await rescue('run_1', base)).toBe('saved');
    expect(read('file')).toBe('unpublished');
  });

  it('saves an unshipped commit when the working tree is clean, and a repeat ends well', async () => {
    write('file', 'commit only');
    git('commit', '-qam', 'local');
    expect(await rescue()).toBe('saved');
    expect(read('file')).toBe('commit only');
    expect(await rescue()).toBe('saved');
    write('file', 'more');
    const first = git('--git-dir=' + remote, 'rev-parse', branch);
    expect(await rescue()).toBe('saved');
    expect(await rescue()).toBe('saved');
    expect(git('--git-dir=' + remote, 'rev-parse', branch)).not.toBe(first);
  });

  it('never replaces other work on the branch', async () => {
    write('other', 'someone else');
    git('add', 'other');
    git('commit', '-qm', 'other');
    git('push', '-q', remote, 'HEAD:' + branch);
    git('reset', '-q', '--hard', 'origin/main');
    write('file', 'new');
    expect(await rescue()).toBe('exists');
    expect(read('other')).toBe('someone else');
  });

  it('waits when GitHub has trouble with the branch, and ends when its rules refuse it', async () => {
    write('file', 'new');
    const lock = join(remote, branch + '.lock');
    mkdirSync(join(remote, 'refs/heads/red'), { recursive: true });
    writeFileSync(lock, '');
    expect(await rescue()).toBe('waiting');
    rmSync(lock);
    writeFileSync(join(remote, 'hooks/pre-receive'), '#!/bin/sh\necho "GH013: Repository rule violations found"\nexit 1\n', { mode: 0o755 });
    expect(await rescue()).toBe('failed');
    rmSync(join(remote, 'hooks/pre-receive'));
    expect(git('ls-remote', remote, branch)).toBe('');
    expect(await rescue()).toBe('saved');
  });

  it('ends for a folder that has no commit to save from', async () => {
    cwd = join(root, 'empty');
    execFileSync('git', ['init', '-q', cwd]);
    write('file', 'new');
    expect(await rescue()).toBe('failed');
  });

  it('saves the folder as it is when a merge stopped on a conflict', async () => {
    git('checkout', '-qb', 'side');
    write('file', 'side');
    git('commit', '-qam', 'side');
    git('checkout', '-q', 'main');
    write('file', 'main');
    git('commit', '-qam', 'main');
    expect(() => git('merge', 'side')).toThrow();
    const before = git('status', '--porcelain');
    expect(await rescue()).toBe('saved');
    expect(read('file')).toMatch(/<<<<<<<[\s\S]*main[\s\S]*side[\s\S]*>>>>>>>/);
    expect(git('--git-dir=' + remote, 'log', '-1', '--format=%s', branch)).toContain('a merge was in progress');
    expect(git('status', '--porcelain')).toBe(before);
  });

  it.each(['untracked', 'intermediate'])('blocks secrets in %s changes', async kind => {
    write('token', 'ghp_' + 'A'.repeat(36));
    if (kind === 'intermediate') {
      git('add', 'token');
      git('commit', '-qm', 'local');
      write('token', 'removed');
    }
    expect(await rescue()).toBe('secret');
    expect(git('ls-remote', remote, branch)).toBe('');
  });

  it('says missing for a folder that is gone or is no repository', async () => {
    const runner = localRunner({ node: 'n1', dir: root, alive: true, procs: new Set() }, root);
    const never = async () => { throw new Error('no push'); };
    expect((await rescueInRunner(runner, 'nowhere', 'run_1', undefined, never)).status).toBe('missing');
    expect((await rescueInRunner(runner, '', 'run_1', undefined, never)).status).toBe('missing');
    expect((await rescueInRunner(runner, "work", 'run_1', undefined, never)).status).toBe('clean');
  });

  it('rejects a credential in a file name and never pushes a forced ignored commit', async () => {
    const name = 'ghp_' + 'B'.repeat(36);
    write(name, 'plain');
    expect(await rescue()).toBe('secret');
    rmSync(join(cwd, name));
    write('forced.ignored', 'private');
    git('add', '-f', 'forced.ignored');
    git('commit', '-qm', 'forced');
    expect(await rescue()).toBe('failed');
    expect(git('ls-remote', remote, branch)).toBe('');
  });

  it('names a branch for any run id without throwing, never twice the same for different ids', async () => {
    expect(rescueBranch('run_1')).toBe('red/rescue-run_1');
    const odd = rescueBranch('auto:nightly.2026-12-30');
    expect(odd).toMatch(/^red\/rescue-h[0-9a-f]{32}$/);
    expect(rescueBranch('auto:nightly.2026-12-30')).toBe(odd);
    expect(rescueBranch('auto:nightly.2026-12-31')).not.toBe(odd);
    expect(rescueBranch('x'.repeat(111))).toMatch(/^red\/rescue-h/);
    write('file', "it's changed");
    expect(await rescue("auto:nightly.2026-12-30 'quoted'")).toBe('saved');
  });

  it('counts files and bytes before writing objects', async () => {
    const before = { ...process.env };
    try {
      process.env.WORKSPACE_RESCUE_MAX_FILES = '5';
      for (let i = 0; i < 10; i++) write('f' + i, String(i));
      expect(await rescue()).toBe('too-large');
      for (let i = 0; i < 10; i++) rmSync(join(cwd, 'f' + i));
      process.env.WORKSPACE_RESCUE_MAX_FILES = '100';
      process.env.WORKSPACE_RESCUE_MAX_FILE_BYTES = '1000';
      write('big', 'x'.repeat(2000));
      expect(await rescue()).toBe('too-large');
      expect(git('ls-remote', remote, branch)).toBe('');
    } finally {
      process.env = before;
    }
  });

  it('scans only what the push adds: code that names a credential is saved', async () => {
    write('auth.ts', [
      'const token = generateToken();',
      'export default { apiKey: process.env.OPENAI_API_KEY };',
      'user.password = hashedPassword;',
      '// Send `Authorization: Bearer YOUR_TOKEN`.',
    ].join('\n'));
    expect(await rescue()).toBe('saved');
    expect(read('auth.ts')).toContain('generateToken');
  });

  it('ignores a credential-like line that is already on the remote', async () => {
    write('fixture', 'password = "hunter2hunter2"\n');
    git('add', 'fixture');
    git('commit', '-qm', 'fixture');
    git('push', '-q', 'origin', 'HEAD');
    write('file', 'other change');
    expect(await rescue()).toBe('saved');
    write('fixture', 'password = "hunter2hunter2"\nDB_PASS=Zx9vQ2mLp4Rt\n');
    expect(await rescue('run_2')).toBe('secret');
  });
});
