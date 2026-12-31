import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rescueGit, rescueBranch } from '../../src/lib/workspaces/rescue-git';

describe('lane rescue on a real bare remote', () => {
  let root: string, cwd: string, remote: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (path: string, content: string) => writeFileSync(join(cwd, path), content);
  const rescue = () => rescueGit(cwd, remote, 'run_1');
  const branch = 'refs/heads/red/rescue-run_1';
  const read = (path: string) => git('--git-dir=' + remote, 'show', branch + ':' + path);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lane-test-'));
    cwd = root;
    remote = join(root, 'remote.git');
    git('init', '-q', '--bare', remote);
    git('init', '-q', '-b', 'main', 'work');
    cwd = join(root, 'work');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
    write('.gitignore', '*.ignored\n');
    write('file', 'initial');
    git('add', '.');
    git('commit', '-qm', 'initial');
    git('push', '-q', remote, 'HEAD');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('preserves local commits, staging and working changes without touching the index', async () => {
    const reason = 'unstaged';
    write('file', 'commit');
    git('commit', '-qam', 'local');
    write('file', 'staged');
    git('add', 'file');
    write('file', reason);
    write('untracked', 'keep');
    write('key.ignored', 'do not send');
    git('add', '-f', 'key.ignored');
    const before = git('status', '--porcelain');
    expect(await rescue()).toBe('saved');
    expect(read('file')).toBe(reason);
    expect(read('untracked')).toBe('keep');
    expect(git('--git-dir=' + remote, 'ls-tree', '--name-only', branch)).not.toContain('key.ignored');
    expect(git('status', '--porcelain')).toBe(before);
    expect(git('show', ':file')).toBe('staged');
  });

  it('detects a clean or fully shipped tree even without remote tracking refs', async () => {
    expect(await rescue()).toBe('clean');
    write('file', 'done');
    git('commit', '-qam', 'done');
    git('push', '-q', remote, 'HEAD:refs/heads/feature');
    expect(await rescue()).toBe('clean');
    expect(git('ls-remote', remote, branch)).toBe('');
  });

  it('rescues a shallow checkout after the base moves on the remote', async () => {
    const base = git('rev-parse', 'HEAD');
    const initial = cwd;
    git('clone', '-q', '-b', 'main', '--depth=1', 'file://' + remote, join(root, 'lane'));
    write('file', 'upstream');
    git('commit', '-qam', 'upstream');
    git('push', '-q', remote, 'HEAD');
    cwd = join(root, 'lane');
    write('file', 'unpublished');
    expect(await rescueGit(cwd, remote, 'run_1', base)).toBe('saved');
    expect(read('file')).toBe('unpublished');
    cwd = initial;
    expect(git('--git-dir=' + remote, 'show', 'main:file')).toBe('upstream');
  });

  it('saves an unshipped commit even when the working tree is clean', async () => {
    write('file', 'commit only');
    git('commit', '-qam', 'local');
    expect(await rescue()).toBe('saved');
    expect(read('file')).toBe('commit only');
    expect(await rescue()).toBe('clean');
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

  it('does not advance an existing ref, even by fast forward', async () => {
    git('push', '-q', remote, 'HEAD:' + branch);
    write('file', 'new');
    expect(await rescue()).toBe('exists');
    expect(read('file')).toBe('initial');
  });

  it.each(['untracked','intermediate'])('blocks secrets in %s changes', async kind => {
    write('token', 'ghp_' + 'A'.repeat(36));
    if (kind === 'intermediate') {
      git('add', 'token');
      git('commit', '-qm', 'local');
      write('token', 'removed');
    }
    expect(await rescue()).toBe('secret');
    expect(git('ls-remote', remote, branch)).toBe('');
  });
  it('names a branch for any run id without throwing, never twice the same for different ids', async () => {
    expect(rescueBranch('run_1')).toBe('red/rescue-run_1');
    const odd = rescueBranch('auto:nightly.2026-12-30');
    expect(odd).toMatch(/^red\/rescue-h[0-9a-f]{32}$/);
    expect(rescueBranch('auto:nightly.2026-12-30')).toBe(odd);
    expect(rescueBranch('auto:nightly.2026-12-31')).not.toBe(odd);
    expect(rescueBranch('x'.repeat(111))).toMatch(/^red\/rescue-h/);
    write('file', 'changed');
    expect(await rescueGit(cwd, remote, 'auto:nightly.2026-12-30')).toBe('saved');
    expect(git('--git-dir=' + remote, 'show', 'refs/heads/' + odd + ':file')).toBe('changed');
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
    git('push', '-q', remote, 'HEAD');
    write('file', 'other change');
    expect(await rescue()).toBe('saved');
    write('fixture', 'password = "hunter2hunter2"\nDB_PASS=Zx9vQ2mLp4Rt\n');
    expect(await rescueGit(cwd, remote, 'run_2')).toBe('secret');
  });
});
