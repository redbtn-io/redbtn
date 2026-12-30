/**
 * Tests for Step 1: compact command output (`run_command`, `ssh_tail`, and
 * `_command-output.ts` cleaner/shortener).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';
import {
  BoundedOutputCapture,
  cleanCommandOutput,
  isErrorLine,
  shortenCommandOutput,
} from '../../src/lib/tools/native/_command-output';

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/environments/loadAndResolveEnvironment')>(
    '../../src/lib/environments/loadAndResolveEnvironment',
  );
  return { ...actual, loadAndResolveEnvironment: vi.fn() };
});

vi.mock('../../src/lib/environments/EnvironmentManager', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/environments/EnvironmentManager')>(
    '../../src/lib/environments/EnvironmentManager',
  );
  return { ...actual, environmentManager: { acquire: vi.fn() } };
});

import runCommandTool from '../../src/lib/tools/native/run-command';
import sshTailTool, { __clearSshTailCursorsForTests } from '../../src/lib/tools/native/ssh-tail';
import {
  jobsHashKey,
  __setRedisClientForTests,
  type AsyncJobMetadata,
} from '../../src/lib/tools/native/ssh-run-async';
import { loadAndResolveEnvironment } from '../../src/lib/environments/loadAndResolveEnvironment';
import { environmentManager } from '../../src/lib/environments/EnvironmentManager';

const FAKE_ENV = {
  environmentId: 'env_c1',
  userId: 'user-1',
  name: 'compact env',
  kind: 'self-hosted' as const,
  host: '127.0.0.1',
  port: 22,
  user: 'tester',
  secretRef: 'KEY',
  workingDir: '/workspace',
  idleTimeoutMs: 5000,
  maxLifetimeMs: 60000,
  reconnect: { maxAttempts: 3, backoffMs: 50, maxBackoffMs: 500 },
  archiveOutputLogs: false,
  isPublic: false,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function makeContext(overrides?: Partial<NativeToolContext>): NativeToolContext {
  return {
    publisher: null,
    state: { userId: 'user-1', data: { environmentId: 'env_c1' } },
    runId: 'run-compact-1',
    nodeId: 'node-1',
    toolId: 'tool-1',
    abortSignal: null,
    caller: 'model',
    untrustedCaller: true,
    ...overrides,
  };
}

describe('_command-output — cleaning & error detection', () => {
  test('leaves short clean output untouched byte-for-byte', () => {
    const raw = 'On branch beta\nnothing to commit\n';
    const res = shortenCommandOutput(raw);
    expect(res.text).toBe(raw);
    expect(res.shortened).toBe(false);
    expect(res.ansiStripped).toBe(false);
  });

  test('strips ANSI colour codes, OSC hyperlinks, and resolves CR progress overwrites', () => {
    const raw =
      '\x1b[32m✓\x1b[39m start\n' +
      '\x1b]8;;https://example.com\x07link\x1b]8;;\x07\n' +
      'Downloading 10%\rDownloading 50%\rDownloading 100%\n' +
      '⠋ Installing\r⠙ Installing\r✓ Installed\n';
    const cleaned = cleanCommandOutput(raw);
    expect(cleaned.ansiStripped).toBe(true);
    expect(cleaned.crCollapsed).toBeGreaterThanOrEqual(4);
    expect(cleaned.text).toBe('✓ start\nlink\nDownloading 100%\n✓ Installed\n');
  });

  test('drops transient progress bars and collapses repeated lines and blank gaps', () => {
    const lines = [
      'Starting build...',
      'Receiving objects:  10% (100/1000)',
      'Receiving objects:  45% (450/1000)',
      'Receiving objects: 100% (1000/1000), done.',
      '45% [========>        ]',
      '60% [===========>     ]',
      '████████░░░░ 67%',
      '·'.repeat(120),
      '',
      '',
      '',
      'npm warn deprecated foo@1.0.0: use bar instead',
      'npm warn deprecated foo@1.0.0: use bar instead',
      'npm warn deprecated foo@1.0.0: use bar instead',
      'npm warn deprecated foo@1.0.0: use bar instead',
      'Done.',
    ];
    const cleaned = cleanCommandOutput(lines.join('\n') + '\n');
    expect(cleaned.progressLinesDropped).toBeGreaterThan(0);
    expect(cleaned.repeatedLinesCollapsed).toBeGreaterThan(0);
    expect(cleaned.text).toContain('Receiving objects: 100% (1000/1000), done.');
    expect(cleaned.text).not.toContain('Receiving objects:  10%');
    expect(cleaned.text).not.toContain('████████');
    expect(cleaned.text).toContain('[120 progress dots]');
    expect(cleaned.text).toContain('... (repeated 3 more times)');
    expect(cleaned.text).toContain('Done.');
  });

  test('isErrorLine catches real errors and skips zero-error / passing test lines', () => {
    expect(isErrorLine('src/foo.ts(42,10): error TS2345: Type string is not assignable')).toBe(true);
    expect(isErrorLine('TypeError: Cannot read properties of undefined')).toBe(true);
    expect(isErrorLine('FAIL tests/foo.test.ts > handles timeout')).toBe(true);
    expect(isErrorLine('npm ERR! code ENOENT')).toBe(true);
    expect(isErrorLine('  File "app.py", line 19, in main')).toBe(true);
    expect(isErrorLine('0 errors, 0 warnings')).toBe(false);
    expect(isErrorLine('Tests: 0 failed, 42 passed')).toBe(false);
    expect(isErrorLine(' ✓ tests/error-handling.test.ts > returns error on bad input')).toBe(false);
  });

  test('middle-shortens long output while preserving head, tail, and every error line in the middle', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 300; i++) {
      if (i === 120) {
        lines.push('src/lib/auth.ts(88,5): error TS2322: Type "number" is not assignable to type "string".');
      } else if (i === 200) {
        lines.push('FAIL tests/auth.test.ts > rejects expired tokens');
        lines.push('    at Object.<anonymous> (tests/auth.test.ts:44:12)');
      } else {
        lines.push(`info line ${i}: compiling module src/mod-${i}.ts successfully`);
      }
    }
    const raw = lines.join('\n') + '\n';
    const res = shortenCommandOutput(raw, { outputFile: '/tmp/redbtn-cmd-test.log' });

    expect(res.shortened).toBe(true);
    expect(res.text.length).toBeLessThan(raw.length / 3);
    // Beginning preserved
    expect(res.text).toContain('info line 1:');
    // End preserved
    expect(res.text).toContain('info line 300:');
    // Every middle error preserved with 1-indexed line number
    expect(res.text).toContain('[L120] src/lib/auth.ts(88,5): error TS2322');
    expect(res.text).toContain('[L200] FAIL tests/auth.test.ts > rejects expired tokens');
    expect(res.text).toContain('[L201]     at Object.<anonymous>');
    // Omission note & workspace file pointer included
    expect(res.text).toContain('omitted from middle');
    expect(res.text).toContain('/tmp/redbtn-cmd-test.log');
    expect(res.text).toContain('read_file');
  });

  test('BoundedOutputCapture retains head and tail when chunks exceed limit', () => {
    const cap = new BoundedOutputCapture(200);
    cap.append('HEAD:' + 'a'.repeat(120));
    cap.append('MIDDLE:' + 'm'.repeat(500));
    cap.append('TAIL:' + 'z'.repeat(80));
    expect(cap.wasOverflowed).toBe(true);
    const out = cap.toString();
    expect(out.startsWith('HEAD:')).toBe(true);
    expect(out.endsWith('TAIL:' + 'z'.repeat(80))).toBe(true);
    expect(out).toContain('dropped before capture limit');
  });
});

describe('run_command — compact output + workspace archive file', () => {
  beforeEach(() => {
    vi.mocked(loadAndResolveEnvironment).mockResolvedValue({ env: FAKE_ENV, sshKey: 'k' });
  });
  afterEach(() => vi.clearAllMocks());

  test('writes full cleaned output to /tmp/redbtn-cmd-*.log and returns shortened stdout with errors + exitCode', async () => {
    const written = new Map<string, string>();
    const longLines = Array.from({ length: 250 }, (_, i) => {
      if (i === 110) return '\x1b[31mERROR: database migration 042 failed\x1b[0m';
      return `\x1b[90m[${i + 1}/250] processing item ${i + 1}\x1b[0m`;
    }).join('\n') + '\n';

    const fakeSession = {
      exec: vi.fn(async (_cmd: string, opts: { onChunk?: (c: { stream: 'stdout' | 'stderr'; chunk: string; seq: number }) => void }) => {
        opts.onChunk?.({ stream: 'stdout', chunk: longLines, seq: 0 });
        return { stdout: longLines, stderr: '', exitCode: 2, durationMs: 42, truncated: false };
      }),
      sftpWrite: vi.fn(async (p: string, content: Buffer | string) => {
        written.set(p, String(content));
      }),
    };
    vi.mocked(environmentManager.acquire).mockResolvedValue(fakeSession as never);

    const res = await runCommandTool.handler({ command: 'npm run migrate' }, makeContext());
    const body = JSON.parse(res.content[0].text);

    expect(body.success).toBe(false);
    expect(body.exitCode).toBe(2);
    expect(body.truncated).toBe(true);
    expect(body.outputFile).toMatch(/^\/tmp\/redbtn-cmd-[0-9a-f]+\.log$/);
    expect(body.omittedLines).toBeGreaterThan(100);
    // ANSI stripped, error preserved, file pointer included
    expect(body.stdout).not.toContain('\x1b[');
    expect(body.stdout).toContain('ERROR: database migration 042 failed');
    expect(body.stdout).toContain(body.outputFile);
    // Full ANSI-clean content saved to workspace file
    const saved = written.get(body.outputFile)!;
    expect(saved).toBeDefined();
    expect(saved).not.toContain('\x1b[');
    expect(saved.split('\n').length).toBeGreaterThan(240);
  });

  test('preserves partial streamed output and errors when command times out', async () => {
    const fakeSession = {
      exec: vi.fn(async (_cmd: string, opts: { onChunk?: (c: { stream: 'stdout' | 'stderr'; chunk: string; seq: number }) => void }) => {
        opts.onChunk?.({ stream: 'stdout', chunk: '\x1b[33mStarting server...\x1b[0m\n', seq: 0 });
        opts.onChunk?.({ stream: 'stderr', chunk: 'Error: EADDRINUSE port 3000\n', seq: 1 });
        throw new Error('command timed out after 5000ms');
      }),
      sftpWrite: vi.fn(async () => {}),
    };
    vi.mocked(environmentManager.acquire).mockResolvedValue(fakeSession as never);

    const res = await runCommandTool.handler({ command: 'npm run dev', timeout: 5000 }, makeContext());
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text);
    expect(body.exitCode).toBe(1);
    expect(body.stdout).toBe('Starting server...\n');
    expect(body.stderr).toBe('Error: EADDRINUSE port 3000\n');
  });
});

describe('ssh_tail — incremental polling + cleaning + shortening', () => {
  function makeFakeRedis() {
    const data = new Map<string, Map<string, string>>();
    return {
      async hset(k: string, f: string, v: string) {
        let h = data.get(k);
        if (!h) { h = new Map(); data.set(k, h); }
        h.set(f, v);
        return 1;
      },
      async hget(k: string, f: string) {
        return data.get(k)?.get(f) ?? null;
      },
    };
  }

  let fakeRedis: ReturnType<typeof makeFakeRedis>;

  beforeEach(async () => {
    __clearSshTailCursorsForTests();
    fakeRedis = makeFakeRedis();
    __setRedisClientForTests(fakeRedis as never);
    vi.mocked(loadAndResolveEnvironment).mockResolvedValue({ env: FAKE_ENV, sshKey: 'k' });
    const meta: AsyncJobMetadata = {
      jobId: 'job_inc01',
      command: 'npm test',
      startedAt: new Date().toISOString(),
      status: 'running',
      pid: 7777,
    };
    await fakeRedis.hset(jobsHashKey('env_c1'), 'job_inc01', JSON.stringify(meta));
  });

  afterEach(() => {
    vi.clearAllMocks();
    __setRedisClientForTests(null);
    __clearSshTailCursorsForTests();
  });

  test('returns only new bytes since last poll, cleans noise, and never loses exit code or errors', async () => {
    // Simulate remote append-only log files in memory.
    let remoteOut = '\x1b[32mStep 1: compiling\x1b[0m\nDownloading 20%\rDownloading 100%\n';
    let remoteErr = '';
    let alive: '0' | '1' = '1';
    let exitFile = 'NONE';

    const exec = vi.fn(async (cmd: string) => {
      // Extract requested byte offset from `tail -c +N` if present (1-indexed).
      const outMatch = cmd.match(/tail -c \+(\d+) \/tmp\/job_inc01_out/);
      const errMatch = cmd.match(/tail -c \+(\d+) \/tmp\/job_inc01_err/);
      const outStart = outMatch ? Number(outMatch[1]) - 1 : 0;
      const errStart = errMatch ? Number(errMatch[1]) - 1 : 0;
      const outSlice = Buffer.from(remoteOut, 'utf8').subarray(outStart).toString('utf8');
      const errSlice = Buffer.from(remoteErr, 'utf8').subarray(errStart).toString('utf8');
      const composite = [
        outSlice,
        '\0\0STDERR\0\0',
        errSlice,
        '\0\0ALIVE\0\0',
        `${alive}\n`,
        '\0\0EXIT\0\0',
        `${exitFile}\n`,
        '\0\0SIZES\0\0',
        `${Buffer.byteLength(remoteOut, 'utf8')} ${Buffer.byteLength(remoteErr, 'utf8')}\n`,
      ].join('');
      return { stdout: composite, stderr: '', exitCode: 0, durationMs: 3, truncated: false };
    });
    vi.mocked(environmentManager.acquire).mockResolvedValue({ exec } as never);

    const ctx = makeContext({ runId: 'run-poll-1' });

    // Poll 1: initial output, ANSI + CR cleaned
    const p1 = JSON.parse((await sshTailTool.handler({ environmentId: 'env_c1', jobId: 'job_inc01' }, ctx)).content[0].text);
    expect(p1.stdout).toBe('Step 1: compiling\nDownloading 100%\n');
    expect(p1.isRunning).toBe(true);
    expect(p1.exitCode).toBeUndefined();

    // Poll 2: nothing new written -> empty strings, zero repeated content!
    const p2 = JSON.parse((await sshTailTool.handler({ environmentId: 'env_c1', jobId: 'job_inc01' }, ctx)).content[0].text);
    expect(p2.stdout).toBe('');
    expect(p2.stderr).toBe('');
    expect(p2.isRunning).toBe(true);

    // Poll 3: new lines appended -> ONLY those new lines returned!
    remoteOut += 'Step 2: running tests\n';
    const p3 = JSON.parse((await sshTailTool.handler({ environmentId: 'env_c1', jobId: 'job_inc01' }, ctx)).content[0].text);
    expect(p3.stdout).toBe('Step 2: running tests\n');
    expect(p3.stdout).not.toContain('Step 1');

    // Poll 4: job fails with stderr error and exit code 1 -> error & exitCode never lost
    remoteErr += 'FAIL tests/api.test.ts: AssertionError: expected 200 got 500\n';
    alive = '0';
    exitFile = '1';
    const p4 = JSON.parse((await sshTailTool.handler({ environmentId: 'env_c1', jobId: 'job_inc01' }, ctx)).content[0].text);
    expect(p4.stdout).toBe('');
    expect(p4.stderr).toContain('AssertionError: expected 200 got 500');
    expect(p4.isRunning).toBe(false);
    expect(p4.exitCode).toBe(1);
    expect(p4.status).toBe('exited');
  });
});
