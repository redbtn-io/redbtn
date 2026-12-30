import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rescueGit } from '../../src/lib/workspaces/rescue-git';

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
});
