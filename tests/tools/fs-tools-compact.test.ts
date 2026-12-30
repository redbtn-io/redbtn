/**
 * Tests for Step 2: compact, batched, deduplicated, ignore-aware FS tools
 * (`read_file`, `grep_files`, `list_dir`, `glob`).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';
import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import { buildEnv } from '../environments/_helpers';
import { __clearFsDedupCacheForTests } from '../../src/lib/tools/native/_fs-helpers';

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/environments/loadAndResolveEnvironment')>(
    '../../src/lib/environments/loadAndResolveEnvironment',
  );
  return { ...actual, loadAndResolveEnvironment: vi.fn() };
});

import { loadAndResolveEnvironment } from '../../src/lib/environments/loadAndResolveEnvironment';
import readFileTool from '../../src/lib/tools/native/read-file';
import grepFilesTool from '../../src/lib/tools/native/grep-files';
import listDirTool from '../../src/lib/tools/native/list-dir';
import globTool from '../../src/lib/tools/native/glob';

function modelContext(runId = 'run-fs-1'): NativeToolContext {
  return {
    publisher: null,
    state: { userId: 'user_a' },
    runId,
    nodeId: 'n1',
    toolId: 't1',
    abortSignal: null,
    caller: 'model',
    untrustedCaller: true,
  };
}

function stepContext(runId = 'run-fs-1'): NativeToolContext {
  return {
    publisher: null,
    state: { userId: 'user_a' },
    runId,
    nodeId: 'n1',
    toolId: 't1',
    abortSignal: null,
    caller: 'step',
    untrustedCaller: false,
  };
}

function fakeAcquire(session: Record<string, unknown>) {
  vi.spyOn(environmentManager, 'acquire').mockResolvedValue(
    session as unknown as Awaited<ReturnType<typeof environmentManager.acquire>>,
  );
}

beforeEach(() => {
  __clearFsDedupCacheForTests();
  environmentManager.__reset();
  vi.mocked(loadAndResolveEnvironment).mockResolvedValue({
    env: buildEnv({ environmentId: 'env_test', userId: 'user_a' }),
    sshKey: 'k',
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  __clearFsDedupCacheForTests();
});

describe('read_file — limits, batching, ranges, no content twice', () => {
  test('defaults to 200 lines with clear nextOffset + note', async () => {
    const big = Array.from({ length: 500 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
    fakeAcquire({ sftpRead: vi.fn().mockResolvedValue(Buffer.from(big, 'utf8')) });

    const r = await readFileTool.handler({ environmentId: 'env_test', path: '/src/big.ts' }, modelContext());
    const body = JSON.parse(r.content[0].text);
    expect(body.lineCount).toBe(200);
    expect(body.totalLines).toBe(500);
    expect(body.truncated).toBe(true);
    expect(body.nextOffset).toBe(200);
    expect(body.note).toContain('offset: 200');
  });

  test('reads multiple ranges in one call and merges overlapping ranges (no line twice)', async () => {
    const text = Array.from({ length: 100 }, (_, i) => `L${i + 1}`).join('\n');
    fakeAcquire({ sftpRead: vi.fn().mockResolvedValue(Buffer.from(text, 'utf8')) });

    const r = await readFileTool.handler(
      {
        environmentId: 'env_test',
        path: '/src/multi.ts',
        ranges: [
          { startLine: 10, endLine: 15 },
          { startLine: 13, endLine: 18 }, // overlaps 13-15
          { startLine: 50, endLine: 52 },
        ],
      },
      modelContext(),
    );
    const body = JSON.parse(r.content[0].text);
    // 10..18 (9 lines) + 50..52 (3 lines) = 12 unique lines
    expect(body.lineCount).toBe(12);
    expect(body.ranges).toEqual([
      { startLine: 10, endLine: 18 },
      { startLine: 50, endLine: 52 },
    ]);
    // Line 14 must appear exactly once
    expect(body.content.match(/^14\tL14$/gm)?.length).toBe(1);
    expect(body.content).toContain('--- lines 50-52 ---');
  });

  test('reads several files in one call and deduplicates duplicate file entries', async () => {
    const sftpRead = vi.fn(async (p: string) => {
      if (p === '/a.ts') return Buffer.from('a1\na2\na3\na4\n');
      if (p === '/b.ts') return Buffer.from('b1\nb2\n');
      throw new Error('ENOENT');
    });
    fakeAcquire({ sftpRead });

    const r = await readFileTool.handler(
      {
        environmentId: 'env_test',
        files: [
          { path: '/a.ts', startLine: 1, endLine: 2 },
          { path: '/a.ts', startLine: 2, endLine: 4 }, // merged with first /a.ts read
          { path: '/b.ts' },
        ],
      },
      modelContext(),
    );
    const body = JSON.parse(r.content[0].text);
    expect(sftpRead).toHaveBeenCalledTimes(2); // /a.ts read only once via SFTP
    expect(body.totalFiles).toBe(2);
    expect(body.files[0].path).toBe('/a.ts');
    expect(body.files[0].lineCount).toBe(4);
    expect(body.files[1].path).toBe('/b.ts');
    expect(body.files[1].lineCount).toBe(2);
  });

  test('skips unchanged lines already read in the same model run; refreshes on change or force: true', async () => {
    let content = Array.from({ length: 40 }, (_, i) => `v1-line-${i + 1}`).join('\n');
    fakeAcquire({ sftpRead: vi.fn(async () => Buffer.from(content, 'utf8')) });

    const ctx = modelContext('run-dedup-1');
    // Read 1: lines 1..20
    const r1 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 1, endLine: 20 }, ctx)).content[0].text);
    expect(r1.lineCount).toBe(20);
    expect(r1.unchanged).toBeUndefined();

    // Read 2: exact same lines -> unchanged: true, empty content!
    const r2 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 1, endLine: 20 }, ctx)).content[0].text);
    expect(r2.unchanged).toBe(true);
    expect(r2.content).toBe('');
    expect(r2.note).toContain('force: true');

    // Read 3: partial overlap (lines 15..30) -> returns ONLY unseen lines 21..30!
    const r3 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 15, endLine: 30 }, ctx)).content[0].text);
    expect(r3.lineCount).toBe(10);
    expect(r3.content.startsWith('21\tv1-line-21')).toBe(true);
    expect(r3.note).toContain('Skipped 6 unchanged lines');

    // Read 4: force: true returns lines 1..20 again
    const r4 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 1, endLine: 20, force: true }, ctx)).content[0].text);
    expect(r4.lineCount).toBe(20);
    expect(r4.unchanged).toBeUndefined();

    // Read 5: file changes on disk -> fresh content returned without needing force
    content = Array.from({ length: 40 }, (_, i) => `v2-line-${i + 1}`).join('\n');
    const r5 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 1, endLine: 20 }, ctx)).content[0].text);
    expect(r5.lineCount).toBe(20);
    expect(r5.content).toContain('v2-line-1');

    // Graph fixed step NEVER elides content on repeat reads
    const s1 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 1, endLine: 20 }, stepContext('run-dedup-1'))).content[0].text);
    const s2 = JSON.parse((await readFileTool.handler({ environmentId: 'env_test', path: '/f.ts', startLine: 1, endLine: 20 }, stepContext('run-dedup-1'))).content[0].text);
    expect(s1.lineCount).toBe(20);
    expect(s2.lineCount).toBe(20);
  });
});

describe('grep_files — ignore dirs, filesOnly, multi-path/pattern, dedup', () => {
  test('excludes node_modules/.git/dist by default unless explicitly asked for', async () => {
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, durationMs: 1, truncated: false }) // no rg
      .mockResolvedValueOnce({
        stdout:
          Array.from({ length: 40 }, (_, i) => `node_modules/pkg-${i}/index.js:2:const needle = ${i};`).join('\n') +
          '\nsrc/app.ts:5:const needle = 1;\n',
        stderr: '', exitCode: 0, durationMs: 1, truncated: false,
      });
    fakeAcquire({ exec });

    const r = await grepFilesTool.handler({ environmentId: 'env_test', pattern: 'needle' }, modelContext());
    const cmd = exec.mock.calls[1][0] as string;
    expect(cmd).toContain("--exclude-dir='node_modules'");
    expect(cmd).toContain("--exclude-dir='.git'");
    const body = JSON.parse(r.content[0].text);
    expect(body.matches.map((m: { file: string }) => m.file)).toEqual(['src/app.ts']);

    // Explicitly targeting node_modules/pkg stops excluding node_modules
    const exec2 = vi.fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, durationMs: 1, truncated: false })
      .mockResolvedValueOnce({
        stdout: 'node_modules/pkg/index.js:2:const needle = 2;\n',
        stderr: '', exitCode: 0, durationMs: 1, truncated: false,
      });
    fakeAcquire({ exec: exec2 });
    const r2 = await grepFilesTool.handler({ environmentId: 'env_test', pattern: 'needle', path: 'node_modules/pkg' }, modelContext('run-fs-2'));
    const cmd2 = exec2.mock.calls[1][0] as string;
    expect(cmd2).not.toContain("--exclude-dir='node_modules'");
    expect(JSON.parse(r2.content[0].text).matches.length).toBe(1);
  });

  test('supports filesOnly, multiple patterns/paths, line truncation, and context dedup', async () => {
    const hugeLine = 'x'.repeat(500) + 'TARGET' + 'y'.repeat(500);
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, durationMs: 1, truncated: false })
      .mockResolvedValueOnce({
        stdout: [
          'src/a.ts-9-ctx9',
          'src/a.ts:10:TARGET one',
          'src/a.ts-11-shared ctx',
          'src/a.ts:12:TARGET two',
          'src/a.ts-11-shared ctx', // duplicate context line should not appear twice
          `src/b.ts:1:${hugeLine}`,
        ].join('\n') + '\n',
        stderr: '', exitCode: 0, durationMs: 1, truncated: false,
      });
    fakeAcquire({ exec });

    const r = await grepFilesTool.handler(
      {
        environmentId: 'env_test',
        patterns: ['TARGET', 'OTHER'],
        paths: ['src/a.ts', 'src/b.ts'],
        contextLines: 1,
      },
      modelContext(),
    );
    const cmd = exec.mock.calls[1][0] as string;
    expect(cmd).toContain("-e 'TARGET' -e 'OTHER'");
    const body = JSON.parse(r.content[0].text);
    expect(body.matches.length).toBe(3);
    // Shared context line 11 appears once total across all matches
    const allCtx = body.matches.flatMap((m: { context?: string[] }) => m.context ?? []);
    expect(allCtx.filter((c: string) => c === 'shared ctx').length).toBe(1);
    // Huge minified line truncated near match
    expect(body.matches[2].content.length).toBeLessThan(300);
    expect(body.matches[2].content).toContain('TARGET');

    // filesOnly mode
    const exec3 = vi.fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, durationMs: 1, truncated: false })
      .mockResolvedValueOnce({
        stdout: 'src/a.ts:1:TARGET\nsrc/a.ts:2:TARGET\nsrc/b.ts:5:TARGET\n',
        stderr: '', exitCode: 0, durationMs: 1, truncated: false,
      });
    fakeAcquire({ exec: exec3 });
    const r3 = JSON.parse((await grepFilesTool.handler({ environmentId: 'env_test', pattern: 'TARGET', filesOnly: true }, modelContext('run-fs-3'))).content[0].text);
    expect(r3.files).toEqual([
      { file: 'src/a.ts', matches: 2 },
      { file: 'src/b.ts', matches: 1 },
    ]);
  });
});

describe('list_dir & glob — compact model output, multi-path/pattern, ignore dirs', () => {
  const MTIME = new Date('2026-01-01T00:00:00Z');

  test('list_dir returns compact string entries for model callers and full objects for steps/details:true', async () => {
    fakeAcquire({
      sftpReaddir: vi.fn(async () => [
        { name: 'src', type: 'dir', size: 0, modifiedAt: MTIME },
        { name: 'node_modules', type: 'dir', size: 0, modifiedAt: MTIME },
        { name: 'package.json', type: 'file', size: 1200, modifiedAt: MTIME },
      ]),
    });

    const m = JSON.parse((await listDirTool.handler({ environmentId: 'env_test', path: '/repo' }, modelContext())).content[0].text);
    expect(m.entries).toEqual(['src/', 'package.json']);
    expect(m.skipped).toEqual(['node_modules']);

    const d = JSON.parse((await listDirTool.handler({ environmentId: 'env_test', path: '/repo', details: true, includeIgnored: true }, modelContext('run-fs-4'))).content[0].text);
    expect(d.entries.length).toBe(3);
    expect(d.entries[0]).toEqual({ name: 'src', type: 'dir', size: 0, modifiedAt: MTIME.toISOString() });

    const s = JSON.parse((await listDirTool.handler({ environmentId: 'env_test', path: '/repo' }, stepContext())).content[0].text);
    expect(s.entries[0]).toEqual({ name: 'src', type: 'dir', size: 0, modifiedAt: MTIME.toISOString() });
  });

  test('list_dir batches multiple paths in one call and deduplicates repeated paths', async () => {
    const sftpReaddir = vi.fn(async (p: string) => [{ name: `${p.slice(1)}.ts`, type: 'file', size: 10, modifiedAt: MTIME }]);
    fakeAcquire({ sftpReaddir });

    const res = JSON.parse(
      (await listDirTool.handler({ environmentId: 'env_test', paths: ['/a', '/b', '/a'] }, modelContext())).content[0].text,
    );
    expect(sftpReaddir).toHaveBeenCalledTimes(2);
    expect(res.totalDirectories).toBe(2);
    expect(res.directories[0].entries).toEqual(['a.ts']);
  });

  test('glob skips node_modules unless asked for, supports multiple patterns, and deduplicates paths', async () => {
    const exec = vi.fn().mockResolvedValue({
      stdout: 'src/a.ts\nnode_modules/x/index.ts\nsrc/a.ts\ntests/a.test.ts\n',
      stderr: '', exitCode: 0, durationMs: 1, truncated: false,
    });
    fakeAcquire({ exec });

    const res = JSON.parse(
      (await globTool.handler({ environmentId: 'env_test', patterns: ['src/**/*.ts', 'tests/**/*.ts'] }, modelContext())).content[0].text,
    );
    expect(res.paths).toEqual(['src/a.ts', 'tests/a.test.ts']);
    expect(res.total).toBe(2);
    expect(exec.mock.calls[0][0]).toContain('awk');

    // Explicitly asking for node_modules includes it
    const exec2 = vi.fn().mockResolvedValue({
      stdout: 'node_modules/x/index.d.ts\n',
      stderr: '', exitCode: 0, durationMs: 1, truncated: false,
    });
    fakeAcquire({ exec: exec2 });
    const res2 = JSON.parse(
      (await globTool.handler({ environmentId: 'env_test', pattern: 'node_modules/**/*.d.ts' }, modelContext('run-fs-5'))).content[0].text,
    );
    expect(res2.paths).toEqual(['node_modules/x/index.d.ts']);
  });
});
