/**
 * What a model gets from the tools, and that a fixed step gets what it always
 * got. Commands really run, on this machine.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { hashRedis, localSession } from './_local-session';

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', () => ({ loadAndResolveEnvironment: vi.fn(async () => ({ env: {}, sshKey: 'k' })) }));
vi.mock('../../src/lib/environments/EnvironmentManager', () => ({ environmentManager: { acquire: vi.fn() } }));

import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import { formatToolResultForModel } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import globTool from '../../src/lib/tools/native/glob';
import grepFiles from '../../src/lib/tools/native/grep-files';
import listDir from '../../src/lib/tools/native/list-dir';
import readFile from '../../src/lib/tools/native/read-file';
import runCommand from '../../src/lib/tools/native/run-command';
import sshRunAsync, { __setRedisClientForTests } from '../../src/lib/tools/native/ssh-run-async';
import sshTail from '../../src/lib/tools/native/ssh-tail';
import { FAILURE_LINES, PROGRESS_LINES } from '../../src/lib/tools/output-patterns';
import { cutMiddle, LIMITS, recordAnswer, shortenOutput } from '../../src/lib/tools/shorten';
import { redactOutput } from '../../src/lib/utils/redact-sensitive';

const session = localSession();
const at = (name: string) => path.join(session.root, name);
const folders = new Set<string>();
const context = (caller: 'model' | 'step', extra: object = {}): any => ({ publisher: null, state: { userId: 'u' }, runId: 'run-1', nodeId: 'n', toolId: 't', abortSignal: null, caller, ...extra });
const as = (caller: 'model' | 'step', extra?: object) => async (tool: any, args: object) => {
  const { content: [{ text }], isError } = await tool.handler({ environmentId: 'env', ...args }, context(caller, extra));
  const folder = /\/tmp\/tool-output-\w+/.exec(text)?.[0];
  if (folder) folders.add(folder);
  return { ...JSON.parse(text), text, isError };
};
const model = as('model');
const step = as('step');
const print = (text: string, file = 'print.txt') => { writeFileSync(at(file), text); return `cat ${at(file)}`; };
const savedIn = (text: string) => /\/tmp\/tool-output-\w+\/\w+\.txt/.exec(text)![0];
/** Everything outside the marks is in the original, in that order. */
const onlyCut = (short: string, original: string) => {
  let from = 0;
  for (const piece of short.split(/\[\.\.\. .*? \.\.\.\]/s)) {
    const lines = piece.replace(/^\n|\n$/g, '').split('\n').filter(Boolean);
    for (const line of lines) {
      const found = original.indexOf(line, from);
      if (found < 0) return `not in the original: ${line.slice(0, 80)}`;
      from = found;
    }
  }
  return 'ok';
};
const LOG = Array.from({ length: 6000 }, (_, i) => `2026-12-30 12:00:${i} worker ${i} did its part of the work, and well`);

beforeEach(() => {
  session.sent.length = 0;
  vi.mocked(environmentManager.acquire).mockResolvedValue(session as any);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
  for (const folder of folders) try { execFileSync('pkill', ['-f', `rm -rf ${folder}$`]); } catch { /* it is gone */ }
  for (const folder of [...folders, session.root]) rmSync(folder, { recursive: true, force: true });
});

describe('a fixed step gets the output as it is', () => {
  test.each([
    ['colours, progress and a key', `\x1b[31mred\x1b[0m\r\nAPI_KEY=abcd1234efgh5678\n${'x 50% [====>    ]\n'.repeat(3000)}`],
    ['JSON', JSON.stringify({ list: Array.from({ length: 9000 }, (_, i) => i) }, null, 1)],
  ])('%s', async (_name, text) => {
    const command = print(text);
    const answer = await step(runCommand, { command, full: true });
    expect(answer.stdout).toBe(text.slice(-64 * 1024));
    expect(Object.keys(JSON.parse(answer.text))).toEqual(['success', 'exitCode', 'stdout', 'stderr', 'totalBytes', 'truncated', 'durationMs']);
    expect(session.sent).toEqual([command]);
  });

  test('also from the other tools, however long', async () => {
    print(LOG.join('\n'), 'long.log');
    expect((await step(readFile, { path: at('long.log'), limit: 10_000 })).lineCount).toBe(6000);
    expect((await step(grepFiles, { pattern: 'worker', path: at('long.log'), maxResults: 500 })).total).toBe(500);
    const huge = { logs: LOG };
    expect(recordAnswer(huge, {}, context('step')).content[0].text).toBe(JSON.stringify(huge));
  });

  test('and nothing new when a command runs too long', async () => {
    const answer = await step(runCommand, { command: 'echo started; sleep 5', timeout: 300 });
    expect(Object.keys(JSON.parse(answer.text))).toEqual(['success', 'exitCode', 'error', 'code', 'durationMs']);
  });
});

describe('run_command for a model', () => {
  test.each(['ok\n', '  - indented\n\n\n\nafter blanks\r\n', '{"a": [0,\n0,\n0,\n0,\n0,\n0]}\n', `${'same line here\n'.repeat(50)}`, '10%\n20%\n30%\n'])('ordinary output is not touched: %j', async (text) => {
    const answer = await model(runCommand, { command: `${print(text)}; echo problem >&2; exit 3` });
    expect(answer).toMatchObject({ stdout: text, stderr: 'problem\n', exitCode: 3, success: false, truncated: false });
    expect(session.sent).toHaveLength(1);
  });

  test('a huge log keeps its beginning, its end and what failed in between, and is saved', async () => {
    const lines = LOG.with(3000, 'src/a.ts(3,5): error TS2322: Type string is not assignable').with(3001, '  3   const a: number = "x"').with(4000, ' FAIL  tests/a.test.ts > adds');
    const answer = await model(runCommand, { command: `${print(lines.join('\n'))}; exit 2` });
    expect(answer.exitCode).toBe(2);
    expect(answer.truncated).toBe(true);
    expect(answer.stdout.length).toBeLessThan(LIMITS.output + 500);
    for (const line of [0, 5999, 3000, 3001, 4000]) expect(answer.stdout).toContain(lines[line]);
    expect(answer.stdout).toContain(`3001: ${lines[3000]}`); // so that sed -n finds it
    const file = savedIn(answer.stdout);
    expect(readFileSync(file, 'utf8')).toBe(lines.join('\n'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(execFileSync('pgrep', ['-f', `rm -rf ${path.dirname(file)}`]).toString()).toMatch(/\d/); // gone in a day
    // Another run does not get the same folder.
    expect(path.dirname(savedIn((await as('model', { runId: 'run-2' })(runCommand, { command: print(lines.join('\n')) })).stdout))).not.toBe(path.dirname(file));
  });

  test('the same call twice gives the same answer', async () => {
    const twice = [await model(runCommand, { command: print('hello\n') }), await model(runCommand, { command: print('hello\n') })];
    expect(twice[1].stdout).toBe(twice[0].stdout);
  });

  test('stderr is not lost behind a huge stdout', async () => {
    const answer = await model(runCommand, { command: `${print(LOG.join('\n'))}; ${print('Error: no space left\n', 'err.txt')} >&2; exit 1` });
    expect(answer.stderr).toBe('Error: no space left\n');
  });

  test('credentials are masked wherever the cut falls, in the answer and in the saved output', async () => {
    const secret = 'sk-live9f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const key = `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB\n'.repeat(20)}-----END PRIVATE KEY-----`;
    // A credential on every line: any cut goes through or next to one.
    const text = Array.from({ length: 1500 }, (_, i) => (i % 100 === 50 ? key : `line ${i} \x1b[33mAPI_KEY\x1b[0m=${secret}${i} end`)).join('\n');
    for (const pad of [0, 7, 19]) {
      const answer = await model(runCommand, { command: print('p'.repeat(pad) + text) });
      for (const shown of [answer.text, readFileSync(savedIn(answer.stdout), 'utf8')]) {
        expect(shown).not.toMatch(/9f8e7d|c2b1a0|MIIEvQ|DANBgk/);
        expect(shown).toContain('API_KEY=[REDACTED]');
      }
    }
  });

  test.each([
    ['JSON', JSON.stringify(Array.from({ length: 9000 }, () => ({ status: 'waiting for it', n: 0 })), null, 2)],
    ['JSON in one line', JSON.stringify(Array.from({ length: 9000 }, (_, i) => ({ id: i, text: 'error: none' })))],
    ['a diff', `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,4000 +1,4000 @@\n${'+same line again\n'.repeat(9000)}`],
    ['code', Array.from({ length: 2500 }, (_, i) => `  if (x === ${i}) {\r\n    throw new Error('no');\r\n  }`).join('\r\n')],
  ])('%s is only cut, with a mark', async (_name, text) => {
    const { stdout } = await model(runCommand, { command: print(text) });
    expect(stdout).toMatch(/left out/);
    expect(onlyCut(stdout.replace(/^\d+: /gm, ''), text)).toBe('ok');
  });

  test('JSON and diffs up to the size of a file are whole', async () => {
    const json = JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ id: i, name: 'a name' })), null, 1);
    expect(json.length).toBeGreaterThan(LIMITS.output);
    expect((await model(runCommand, { command: print(json) })).stdout).toBe(json);
  });

  test('progress and repeated lines make room when an output is too long', async () => {
    const bar = Array.from({ length: 500 }, (_, i) => `Receiving objects:  ${i % 100}% (${i}/500)`).join('\r');
    const text = `start\n${bar}\n${'waiting for the database\n'.repeat(2000)}step 1\nstep 2\n`;
    const { stdout } = await model(runCommand, { command: print(text) });
    expect(stdout.length).toBeLessThan(700);
    for (const line of ['start', 'waiting for the database', 'step 1', 'step 2', '1,999 lines like the next one', '(499/500)']) expect(stdout).toContain(line);
  });

  test('a command that runs too long says what it had printed', async () => {
    const answer = await model(runCommand, { command: 'echo listening; echo "Error: port in use" >&2; sleep 5', timeout: 400 });
    expect(answer).toMatchObject({ success: false, isError: true, stdout: 'listening\n', stderr: 'Error: port in use\n' });
  });

  test('more than is kept: both ends, and the mark says so', async () => {
    const answer = await model(runCommand, { command: 'echo first; head -c 3000000 /dev/zero | tr "\\0" "a" | fold -w 99; echo; echo last' });
    expect(answer.stdout).toMatch(/^first\n/);
    expect(answer.stdout).toMatch(/last\n$/);
    expect(readFileSync(savedIn(answer.stdout), 'utf8')).toMatch(/characters left out, too many to keep/);
  });

  test('an output that cannot be saved says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(environmentManager.acquire).mockResolvedValue({ ...session, exec: (c: string, o: any) => (c.includes('tool-output') ? Promise.reject(new Error('gone')) : session.exec(c, o)) } as any);
    const { stdout } = await model(runCommand, { command: print(LOG.join('\n')) });
    expect(stdout).toContain('could not be saved');
    expect(stdout).not.toContain('/tmp/tool-output');
  });

  test('works without the lists of patterns', () => {
    const kept = [FAILURE_LINES, PROGRESS_LINES].map((list) => (list as RegExp[]).splice(0));
    try {
      const short = shortenOutput(LOG.join('\n'), 5000, 'Elsewhere.');
      expect(short.length).toBeLessThan(5100);
      expect(onlyCut(short, LOG.join('\n'))).toBe('ok');
    } finally {
      [FAILURE_LINES, PROGRESS_LINES].forEach((list, i) => (list as RegExp[]).push(...kept[i]));
    }
  });
});

describe('ssh_tail', () => {
  const jobs: string[] = [];
  const start = async (command: string) => jobs[jobs.push((await step(sshRunAsync, { command })).jobId) - 1];
  afterAll(() => { for (const job of jobs) for (const part of ['out', 'err', 'exit']) rmSync(`/tmp/${job}_${part}`, { force: true }); });
  const ended = async (jobId: string) => { for (let i = 0; i < 100 && !existsSync(`/tmp/${jobId}_exit`); i++) await new Promise((r) => setTimeout(r, 50)); await new Promise((r) => setTimeout(r, 50)); };
  beforeEach(() => __setRedisClientForTests(hashRedis()));

  test('looking twice gives the lines twice', async () => {
    const jobId = await start('echo one; echo two >&2; sleep 1; echo three; exit 4');
    await new Promise((r) => setTimeout(r, 300));
    for (let look = 0; look < 2; look++) expect(await model(sshTail, { jobId })).toMatchObject({ stdout: 'one\n', stderr: 'two\n', isRunning: true, status: 'running' });
    await ended(jobId);
    expect(await model(sshTail, { jobId })).toMatchObject({ stdout: 'one\nthree\n', stderr: 'two\n', isRunning: false, status: 'exited', exitCode: 4 });
    expect(await step(sshTail, { jobId })).toMatchObject({ stdout: 'one\nthree\n', stderr: 'two\n', exitCode: 4 });
    expect((await model(sshTail, { jobId, lines: 1 })).stdout).toBe('three\n');
  });

  test('a job with a lot of output keeps its errors and its state', async () => {
    print(LOG.join('\n') + '\nError: the last line\n', 'job.txt');
    const jobId = await start(`cat ${at('job.txt')}; cat ${at('job.txt')} >&2; sleep 3`);
    await new Promise((r) => setTimeout(r, 500));
    const answer = await model(sshTail, { jobId, lines: 10_000 });
    expect(answer).toMatchObject({ isRunning: true, status: 'running' });
    for (const stream of [answer.stdout, answer.stderr]) {
      expect(stream).toMatch(/Error: the last line\n$/);
      expect(stream).toContain(`/tmp/${jobId}_`);
    }
    expect(answer.stdout.length + answer.stderr.length).toBeLessThan(LIMITS.output + 1500);
  });

  test('credentials are masked, also a key that begins above the lines asked for', async () => {
    const jobId = await start(`echo TOKEN=abc123def456ghi; echo "-----BEGIN PRIVATE KEY-----"; for i in 1 2 3 4; do echo MIIEvQIBADANBgkqhkiG9w0BAQEFAASC; done; echo "-----END PRIVATE KEY-----"`);
    await ended(jobId);
    expect((await model(sshTail, { jobId, lines: 3 })).stdout).not.toContain('MIIE');
    expect((await model(sshTail, { jobId })).stdout).toContain('TOKEN=[REDACTED]');
  });

  test('a job that left no exit code is not said to have finished well', async () => {
    const jobId = await start('sleep 30');
    execFileSync('bash', ['-c', `kill -9 ${JSON.parse(await (await import('../../src/lib/tools/native/ssh-run-async')).getRedisClient().then((r: any) => r.hget('env:env:jobs', jobId))).pid}`]);
    await new Promise((r) => setTimeout(r, 100));
    const answer = await model(sshTail, { jobId });
    expect(answer.isRunning).toBe(false);
    expect(answer).not.toHaveProperty('exitCode', 0);
    expect(answer.note).toMatch(/no exit code/);
  });

  test.each([['step', '64 KB of output and then nothing'], ['model', '\0\0ALIVE\0\0' + '0\n' + '\0\0EXIT\0\0' + '1\n']] as const)('an answer that is not complete is an error for a %s, and the job stays as it was', async (caller, stdout) => {
    const jobId = await start('sleep 1');
    vi.mocked(environmentManager.acquire).mockResolvedValue({ ...session, exec: async () => ({ stdout, stderr: '', exitCode: null, truncated: false }) } as any);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await as(caller)(sshTail, { jobId })).toMatchObject({ success: false, code: 'STATE_UNKNOWN', isError: true });
    vi.mocked(environmentManager.acquire).mockResolvedValue(session as any);
    expect(await as(caller)(sshTail, { jobId })).toMatchObject({ status: 'running' });
  });

  test('a failed lookup is not a job that never was', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    __setRedisClientForTests({ hget: async () => { throw new Error('connection lost'); } });
    expect(await model(sshTail, { jobId: 'job_x' })).toMatchObject({ code: 'JOB_LOOKUP_FAILED', isError: true });
  });
});

describe('files, searches and listings for a model', () => {
  test('read_file gives whole lines, says where to go on, and never holds back what was read before', async () => {
    print(LOG.join('\n'), 'long.log');
    const first = await model(readFile, { path: at('long.log') });
    expect(first.content.length).toBeLessThanOrEqual(LIMITS.answer);
    expect(first.content.split('\n').at(-1)).toBe(`${first.lineCount}\t${LOG[first.lineCount - 1]}`);
    expect(first.note).toContain(`offset ${first.lineCount}`);
    expect((await model(readFile, { path: at('long.log') })).content).toBe(first.content);
    expect((await model(readFile, { path: at('long.log'), offset: first.lineCount, limit: 1 })).content).toBe(`${first.lineCount + 1}\t${LOG[first.lineCount]}`);
  });

  test('read_file cuts only a line that is too long by itself', async () => {
    print(`${'a b '.repeat(50_000)}\nnext`, 'one-line.js');
    const answer = await model(readFile, { path: at('one-line.js') });
    expect(answer).toMatchObject({ lineCount: 1, totalLines: 2, truncated: true });
    expect(answer.content).toMatch(/characters left out/);
  });

  test('grep_files shows what was found in a very long line, and skips folders until one is named', async () => {
    for (const dir of ['src', 'node_modules/pkg']) mkdirSync(at(`repo/${dir}`), { recursive: true });
    writeFileSync(at('repo/node_modules/pkg/i.js'), 'needleInPackage\n');
    writeFileSync(at('repo/src/min.js'), `${'x '.repeat(60_000)}needleHere${' y'.repeat(60_000)}\n`);
    writeFileSync(at('repo/src/a.ts'), 'const needleHere = 1;\n');
    const found = await model(grepFiles, { pattern: 'needle\\w+', path: at('repo') });
    expect(found.matches.every((m: any) => m.content.includes('needleHere'))).toBe(true);
    expect(found.text.length).toBeLessThan(5000);
    const none = await model(grepFiles, { pattern: 'needleInPackage', path: at('repo') });
    if (none.engine === 'grep') expect(none).toMatchObject({ total: 0, note: expect.stringContaining('node_modules') });
    if (none.engine === 'grep') expect((await model(grepFiles, { pattern: 'needleInPackage', path: at('repo/node_modules') })).total).toBe(1);
  });

  test('glob expands the pattern', async () => {
    mkdirSync(at('g/node_modules'), { recursive: true });
    for (const name of ['a b.ts', 'c.ts', 'node_modules/d.ts']) writeFileSync(at(`g/${name}`), '');
    expect((await model(globTool, { pattern: '**/*.ts', basePath: at('g') })).paths).toEqual(['a b.ts', 'c.ts']);
    expect((await model(globTool, { pattern: 'a b.*', basePath: at('g') })).paths).toEqual(['a b.ts']);
    expect((await model(globTool, { pattern: 'node_modules/*', basePath: at('g') })).paths).toEqual(['node_modules/d.ts']);
    expect((await step(globTool, { pattern: '**/*.ts', basePath: at('g') })).paths).toEqual(['**/*.ts']); // as ever
  });

  test('list_dir gives sizes and dates as long as they fit', async () => {
    mkdirSync(at('many'));
    for (let i = 0; i < 480; i++) writeFileSync(at(`many/${'some-longer-name-'.repeat(7)}${i}.txt`), '');
    expect((await model(listDir, { path: session.root })).entries[0]).toHaveProperty('size');
    const names = await model(listDir, { path: at('many') });
    expect(names.entries).toHaveLength(480);
    expect(names.note).toMatch(/Names only/);
  });
});

describe('records for a model', () => {
  const answer = (payload: object, args = {}, extra = {}) => recordAnswer(payload as any, args, context('model', extra)).content[0].text;

  test('whole when ordinary, or when asked for', () => {
    const small = { run: { status: 'completed', output: 'x'.repeat(70_000) } };
    expect(answer(small)).toBe(JSON.stringify(small));
    const huge = { logs: LOG };
    expect(answer(huge, { full: true })).toBe(JSON.stringify(huge));
  });

  test('a huge one keeps its shape, its errors and marks what is missing', () => {
    const logs = LOG.map((message, i) => ({ level: i === 3000 ? 'error' : 'info', message: i === 3000 ? 'the disk is full' : message, meta: 'm'.repeat(300) }));
    const text = answer({ runId: 'r', status: 'failed', error: { code: 'E', message: 'why' }, logs });
    expect(text.length).toBeLessThanOrEqual(LIMITS.answer);
    expect(JSON.parse(text)).toMatchObject({ runId: 'r', status: 'failed', error: { code: 'E', message: 'why' }, shortened: expect.stringContaining('full: true') });
    expect(text).toContain('the disk is full');
    expect(text).toMatch(/\d+ left out/);
    expect(answer(Object.fromEntries(LOG.map((l) => [l, l]))).length).toBeLessThan(LIMITS.answer + 1000);
  });
});

describe('the tool loop of the engine, where a result ends at 8,000 characters', () => {
  test('a tool fits its answer in, so the end of it arrives', async () => {
    const inLoop = as('model', { resultLimit: LIMITS.loop });
    const { text } = await inLoop(runCommand, { command: `${print(LOG.with(3000, 'Error: it broke').join('\n'))}; echo problem >&2; exit 2` });
    const { text: seen } = formatToolResultForModel(JSON.parse(text));
    expect(JSON.parse(seen)).toMatchObject({ exitCode: 2, stderr: 'problem\n', stdout: expect.stringContaining('Error: it broke') });
    expect(JSON.parse(formatToolResultForModel(JSON.parse((await inLoop(readFile, { path: at('print.txt') })).text)).text).note).toMatch(/Go on with offset/);
  });

  test('any other result is cut with a mark', () => {
    const { text } = formatToolResultForModel({ page: 'word '.repeat(5000), last: 'the end' });
    expect(text.length).toBeLessThanOrEqual(LIMITS.loop);
    expect(text).toMatch(/characters left out .*the end"}$/s);
  });
});

describe('cutting and masking', () => {
  test('no half characters', () => {
    for (let max = 60; max < 80; max++) expect(cutMiddle('😀'.repeat(200), max).isWellFormed()).toBe(true);
  });

  test('credentials go, code and words stay', () => {
    const gone = ['password=hunter2hunter2', 'Authorization: Basic dXNlcjpwYXNz', '"refresh_token": "opaque9f8e7d6c5b4a"', 'https://me:s3cretpass@host/x', 'ghp_abcdefghij0123456789', 'Bearer abcdef0123456789',
      '-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAexample0123456789\\n', 'MIIEowIBAAKCAQEAexample0123456789\nab+/=\n-----END RSA PRIVATE KEY-----'];
    for (const text of gone) expect(redactOutput(`before\n${text}\nafter`)).not.toMatch(/hunter2|dXNl|opaque9|s3cret|abcdefghij|abcdef01|MIIE/);
    const kept = ['Basic usage', 'basic setup of sk-learn', 'token: string;', 'const token = oauth2.getToken(user);', 'apiKey: process.env.API_KEY2_VALUE,', 'password: $DB_PASSWORD_1', "if (text.includes('-----BEGIN PRIVATE KEY-----')) {\nall tests passed\n12 more lines"];
    for (const text of kept) expect(redactOutput(text)).toBe(text);
  });

  test('stays fast on megabytes', () => {
    for (const text of ['a'.repeat(2_000_000), 'key: '.repeat(400_000), '[=='.repeat(600_000), 'Error '.repeat(300_000), '-----END PRIVATE KEY-----\n'.repeat(50_000)]) {
      const began = performance.now();
      shortenOutput(redactOutput(text), LIMITS.output, '');
      expect(performance.now() - began).toBeLessThan(3000);
    }
  });
});
