/**
 * What a model gets when an answer is huge, and that a fixed step gets what it
 * always got. Commands really run, on this machine.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', () => ({ loadAndResolveEnvironment: vi.fn(async () => ({ env: {}, sshKey: 'k' })) }));
vi.mock('../../src/lib/environments/EnvironmentManager', () => ({ environmentManager: { acquire: vi.fn() } }));

import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import { formatToolResultForModel } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { NativeToolRegistry } from '../../src/lib/tools/native-registry';
import grepFiles from '../../src/lib/tools/native/grep-files';
import readFile from '../../src/lib/tools/native/read-file';
import runCommand from '../../src/lib/tools/native/run-command';
import { __setRedisClientForTests } from '../../src/lib/tools/native/ssh-run-async';
import sshTail from '../../src/lib/tools/native/ssh-tail';
import { AGENT_LIMIT, limitFor, LOOP_LIMIT, shorten } from '../../src/lib/tools/shorten';

const root = mkdtempSync(path.join(tmpdir(), 'shorten-'));
const KEPT = 64 * 1024;
/** Keeps the last 64 KB of each stream, as the SSH session does. */
const session = {
  exec: (command: string, opts: any = {}) => new Promise((resolve) => {
    const child = spawn('bash', ['-c', command], { cwd: root });
    const all = { stdout: '', stderr: '' };
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8').on('data', (chunk: string) => { all[stream] += chunk; opts.onChunk?.({ stream, chunk, seq: 0 }); });
    }
    child.on('close', (exitCode) => resolve({
      stdout: all.stdout.slice(-KEPT), stderr: all.stderr.slice(-KEPT), exitCode, durationMs: 1, truncated: all.stdout.length > KEPT || all.stderr.length > KEPT,
    }));
  }),
  sftpRead: async (file: string) => readFileSync(file),
};
const returns = (result: object) => vi.mocked(environmentManager.acquire).mockResolvedValue({ ...session, exec: async (command: string) => (/\brg\b/.test(command) ? { stdout: '', stderr: '', exitCode: 1 } : result) } as any);
const TOOLS: Record<string, any> = { run_command: runCommand, read_file: readFile, grep_files: grepFiles, ssh_tail: sshTail };

/** The answer as text, on its way through the registry and, in the engine's loop, the message to the model. */
async function ask(tool: string, args: object, resultLimit?: number): Promise<any> {
  const context: any = { publisher: null, state: { userId: 'u' }, runId: null, nodeId: 'n', toolId: 't', abortSignal: null, resultLimit };
  const { content: [{ text }], isError } = await TOOLS[tool].handler({ environmentId: 'env', ...args }, context);
  let seen = shorten(text, limitFor(tool, context));
  if (resultLimit === LOOP_LIMIT) seen = formatToolResultForModel(JSON.parse(seen)).text;
  expect(seen.length).toBeLessThanOrEqual(limitFor(tool, context));
  return { ...JSON.parse(seen), text: seen, isError };
}
const file = (name: string, text: string) => { writeFileSync(path.join(root, name), text); return path.join(root, name); };
const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `row ${from + i} did its part of the work`);

beforeEach(() => {
  vi.mocked(environmentManager.acquire).mockResolvedValue(session as any);
  for (const name of ['log', 'warn'] as const) vi.spyOn(console, name).mockImplementation(() => {});
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('who gets less', () => {
  test('a fixed step gets everything, with the fields it always had', async () => {
    const text = `\x1b[31mred\x1b[0m\r\nAPI_KEY=abcd1234\n${rows(5000).join('\n')}`;
    const ran = await ask('run_command', { command: `cat ${file('all.txt', text)}` });
    expect(ran.stdout).toBe(text.slice(-KEPT));
    expect(Object.keys(JSON.parse(ran.text))).toEqual(['success', 'exitCode', 'stdout', 'stderr', 'totalBytes', 'truncated', 'durationMs']);
    const read = await ask('read_file', { path: file('all.txt', text), limit: 10_000 });
    expect(read.lineCount).toBe(5002);
    expect(Object.keys(JSON.parse(read.text))).toEqual(['content', 'lineCount', 'totalLines', 'truncated', 'offset', 'limit', 'path', 'environmentId']);
  });

  test('an answer within the limit is not touched, colours and credentials included', async () => {
    const text = '\x1b[31mred\x1b[0m\r\nAPI_KEY=abcd1234\n';
    for (const limit of [LOOP_LIMIT, AGENT_LIMIT]) {
      expect(await ask('run_command', { command: `cat ${file('few.txt', text)}; exit 3` }, limit)).toMatchObject({ stdout: text, exitCode: 3, truncated: false });
    }
  });

  test('the registry shortens the named tools, for a model only', async () => {
    const registry = new NativeToolRegistry();
    const text = JSON.stringify({ libraries: rows(9000) });
    for (const name of ['list_libraries', 'get_graph']) registry.register(name, { ...readFile, handler: async () => ({ content: [{ type: 'text', text }] }) });
    const call = async (name: string, resultLimit?: number) => (await registry.callTool(name, {}, { publisher: null, state: {}, runId: null, nodeId: null, toolId: null, abortSignal: null, resultLimit })).content[0].text!;
    expect(await call('list_libraries')).toBe(text);
    expect(await call('get_graph', AGENT_LIMIT)).toBe(text); // cannot be asked for less
    expect((await call('list_libraries', AGENT_LIMIT)).length).toBeLessThanOrEqual(AGENT_LIMIT);
  });
});

describe.each([LOOP_LIMIT, AGENT_LIMIT])('a model that can use %i characters', (limit) => {
  test('read_file: following the offsets gives every line once', async () => {
    for (const lines of [Array(1500).fill('x'), rows(5000), Array.from({ length: 3000 }, (_, i) => `\t"${i}"\t\\`)]) {
      const target = file('lines.txt', lines.join('\n'));
      const got: string[] = [];
      for (let answer: any; !answer || got.length < lines.length;) {
        answer = await ask('read_file', { path: target, offset: got.length }, limit);
        const shown = answer.content.split('\n');
        expect(shown).toHaveLength(answer.lineCount);
        got.push(...shown);
        if (answer.note) expect(answer.note).toContain(`offset ${got.length},`);
      }
      expect(got).toEqual(lines.map((line, i) => `${i + 1}\t${line}`));
    }
  });

  test('read_file: a line that is too long by itself is cut, says so, and the next one is named', async () => {
    const line = `token=abcd1234efgh ${'a "b" '.repeat(20_000)}the end`;
    const answer = await ask('read_file', { path: file('long.js', `${line}\nnext`) }, limit);
    expect(answer).toMatchObject({ lineCount: 1, totalLines: 2, truncated: true, note: expect.stringContaining('offset 1,') });
    expect(answer.content).toMatch(/^1\ttoken=abcd1234efgh .*\[\.\.\. [\d,]+ characters left out \.\.\.\].*the end$/);
    const alone = await ask('read_file', { path: file('long.js', line) }, limit);
    expect(alone).toMatchObject({ truncated: true, shortened: expect.stringContaining('left out') });
  });

  test('grep_files: one or two huge matches are cut and say so, unmasked', async () => {
    for (const [n, length] of [[1, 90_000], [2, 42_000]]) {
      const stdout = Array(n).fill(`min.js:1:needle token=abcd1234efgh ${'y'.repeat(length)}\n`).join('');
      returns({ stdout, stderr: '', exitCode: 0, truncated: false });
      const answer = await ask('grep_files', { pattern: 'needle' }, limit);
      expect(answer).toMatchObject({ truncated: true, shortened: expect.any(String), total: n });
      for (const match of answer.matches) expect(match.content).toMatch(/^needle token=abcd1234efgh y+\[\.\.\. .* left out/);
      expect(answer.matches).toHaveLength(n);
    }
  });

  test('run_command: exit code, both streams and the failure survive', async () => {
    const out = file('out.txt', JSON.stringify({ data: 'z'.repeat(9000) }));
    const err = file('err.txt', [...rows(1000), 'src/a.ts(3,5): error TS2322: Type string', 'c'.repeat(400), 'd'.repeat(400), ...Array(4000).fill('\t')].join('\n'));
    const answer = await ask('run_command', { command: `cat ${out}; cat ${err} >&2; exit 2` }, limit);
    expect(answer).toMatchObject({ success: false, exitCode: 2, stdout: expect.stringContaining('zzz'), stderr: expect.stringContaining('error TS2322') });
  });
});

test.each([
  'src/a.ts(3,5): error TS2322: Type string', 'src/a.ts:3:5 - error TS2322: Type string', ' FAIL  tests/a.test.ts > adds', 'AssertionError: expected 1 to be 2', ' ❯ tests/a.test.ts (3 tests | 1 failed) 12ms', '      Tests  1 failed | 3 passed (4)',
  'npm error code ERESOLVE', 'npm ERR! code ERESOLVE', '#9 0.289 npm error code ERESOLVE', '#9 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1', 'CONFLICT (content): Merge conflict in a.ts',
  'fatal: not a git repository', ' ! [rejected]        main -> main (fetch first)', 'TypeError: x is not a function', 'Traceback (most recent call last):', 'KeyError: 1', 'Caused by: java.lang.IllegalStateException: no', '\x1b[31mError: in colour\x1b[0m',
])('a line that says what failed is kept from the middle: %s', (line) => {
  for (const max of [LOOP_LIMIT, 30_000]) {
    const { stdout } = JSON.parse(shorten(JSON.stringify({ exitCode: 1, stdout: [...rows(1550), line, ...rows(1550, 1550)].join('\n') }), max));
    expect(stdout).toContain(line.replace(/\x1b\[\d+m/g, '')); // eslint-disable-line no-control-regex
    for (const row of [rows(1)[0], rows(1, 3099)[0]]) expect(stdout).toContain(row);
  }
});

test('failures do not crowd out the rest, and ordinary lines are no failures', () => {
  const noisy = shorten([...rows(100), ...Array.from({ length: 5000 }, (_, i) => `error: number ${i}`), ...rows(100, 100)].join('\n'), LOOP_LIMIT);
  for (const line of ['row 0 did', 'row 199 did', 'error: number 0']) expect(noisy).toContain(line);
  const calm = shorten([...rows(900), '0 errors, 0 failed', ...rows(900)].join('\n'), LOOP_LIMIT);
  expect(calm).not.toContain('0 errors');
});

test('records stay JSON and keep their shape and what reports an error', () => {
  const logs = rows(6000).map((message, i) => (i === 3000 ? { level: 'error', message: 'the disk is full' } : { level: 'info', message }));
  const record = JSON.parse(shorten(JSON.stringify({ a: 'x'.repeat(50_000), error: 'why', b: 'y'.repeat(50_000), logs, truncated: false }), LOOP_LIMIT));
  expect(record).toMatchObject({ error: 'why', truncated: true });
  expect(record.logs).toContainEqual({ level: 'error', message: 'the disk is full' });
  const names = Object.fromEntries(rows(9000).map((row) => [row, row]));
  expect(shorten(JSON.stringify(names), LOOP_LIMIT).length).toBeLessThanOrEqual(LOOP_LIMIT); // nothing in it can be cut
  expect(shorten('😀'.repeat(9000), LOOP_LIMIT).isWellFormed()).toBe(true);
});

test('stays fast on megabytes', () => {
  for (const text of ['a'.repeat(3_000_000), 'Error '.repeat(500_000), rows(60_000).join('\n'), 'error: x\n'.repeat(300_000), JSON.stringify(rows(60_000))]) {
    const began = performance.now();
    shorten(JSON.stringify({ stdout: text }), 30_000);
    expect(performance.now() - began).toBeLessThan(3000);
  }
});

describe('an output that the session did not keep', () => {
  test('is said for the stream that lost something, and the other keeps its first line', async () => {
    const [out, err] = [file('out.txt', 'o'.repeat(120_990)), file('err.txt', `first: error TS2322: no\n${rows(1000).join('\n')}`)];
    const answer = await ask('run_command', { command: `cat ${out}; cat ${err} >&2` }, AGENT_LIMIT);
    expect(answer.note).toMatch(/^stdout has 65536 of 120990 characters\. The environment did not keep all/);
    expect(answer.stderr).toMatch(/^first: error TS2322/);
  });

  test('is said when only the flag tells, and by grep_files', async () => {
    returns({ stdout: 'start\n', stderr: '', exitCode: 0, truncated: true });
    expect((await ask('run_command', { command: 'x' }, AGENT_LIMIT)).note).toMatch(/^The environment did not keep/);
    returns({ stdout: 'a.ts:1:needle\n', stderr: '', exitCode: 0, truncated: true });
    expect(await ask('grep_files', { pattern: 'needle' }, AGENT_LIMIT)).toMatchObject({ truncated: true, note: expect.stringContaining('did not keep') });
    expect(await ask('grep_files', { pattern: 'needle' })).not.toHaveProperty('note');
  });
});

describe('ssh_tail', () => {
  const written = vi.fn();
  const jobId = `job_t${process.pid}`;
  const files = ['out', 'err', 'exit'].map((part) => `/tmp/${jobId}_${part}`);
  const tail = (sections: string, truncated = false) => { returns({ stdout: sections, stderr: '', exitCode: 0, truncated }); return ask('ssh_tail', { jobId }); };
  const reply = (alive: string, exit: string) => `out\n\0\0STDERR\0\0err\n\0\0ALIVE\0\0${alive}\0\0EXIT\0\0${exit}`;
  beforeEach(() => {
    written.mockClear();
    __setRedisClientForTests({ hget: async () => JSON.stringify({ jobId, status: 'running', pid: 2 ** 22 + 1 }), hset: written } as any);
  });
  afterAll(() => { __setRedisClientForTests(null); for (const name of files) rmSync(name, { recursive: true, force: true }); });

  test.each([
    ['a word before the state', reply('probe error 0\n', 'NONE\n')], ['an exit code with letters', reply('1\n', '2oops\n')], ['no exit code', reply('0\n', '\n')], ['an exit code cut short', reply('0\n', '13')],
    ['nothing after stderr', 'out\n\0\0STDERR\0\0'], ['only output', 'out\n'], ['nothing', ''],
  ])('%s: the state is unknown and the job stays as it was', async (_name, sections) => {
    expect(await tail(sections)).toMatchObject({ success: false, code: 'STATE_UNKNOWN', isError: true });
    expect(written).not.toHaveBeenCalled();
  });

  test('a file that cannot be read is an error, one that is not there yet is empty', async () => {
    writeFileSync(files[0], 'ERROR: test\n123');
    expect(await ask('ssh_tail', { jobId })).toMatchObject({ success: true, stdout: 'ERROR: test\n123', stderr: '', status: 'exited' });
    expect(written).toHaveBeenCalledTimes(1);
    written.mockClear();
    writeFileSync(files[2], '137\n');
    expect(await ask('ssh_tail', { jobId })).toMatchObject({ exitCode: 137 });
    written.mockClear();
    mkdirSync(files[1]); // tail fails on a folder, also for root
    expect(await ask('ssh_tail', { jobId })).toMatchObject({ code: 'STATE_UNKNOWN', isError: true });
    expect(written).not.toHaveBeenCalled();
  });

  test('a beginning the session lost is said to a model, and no line is dropped', async () => {
    returns({ stdout: reply('1\n', 'NONE\n'), stderr: '', exitCode: 0, truncated: true });
    expect(await ask('ssh_tail', { jobId }, AGENT_LIMIT)).toMatchObject({ stdout: 'out\n', note: expect.stringContaining('beginning of stdout is missing') });
    expect(await ask('ssh_tail', { jobId })).not.toHaveProperty('note');
  });
});
