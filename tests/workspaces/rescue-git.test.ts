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

  it.each(['stuck','cancelled','failed','limit reached'])('saves work after %s', async reason => {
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
