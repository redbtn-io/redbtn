/**
 * Background jobs with real processes: start, look, end, and the run's cancel.
 * The four tools run as they are; only Mongo, Redis and the way to the machine
 * are stand-ins (`_job-world.ts`).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async (original) => ({
  ...(await original<typeof import('../../src/lib/environments/loadAndResolveEnvironment')>()),
  loadAndResolveEnvironment: vi.fn(),
}));
vi.mock('../../src/lib/environments/EnvironmentManager', async (original) => ({
  ...(await original<typeof import('../../src/lib/environments/EnvironmentManager')>()),
  environmentManager: { acquire: vi.fn() },
}));
// Only for `Red.shutdown`: it loads the graph compiler with `require`, which knows no TypeScript here.
vi.mock('../../src/lib/graphs/GraphRegistry', () => ({ GraphRegistry: class {} }));

import sshRunAsync, { __setRedisClientForTests, jobsHashKey, type AsyncJobMetadata } from '../../src/lib/tools/native/ssh-run-async';
import sshTail from '../../src/lib/tools/native/ssh-tail';
import sshKill from '../../src/lib/tools/native/ssh-kill';
import sshJobs from '../../src/lib/tools/native/ssh-jobs';
import runCommand from '../../src/lib/tools/native/run-command';
import { adoptRunJobs } from '../../src/lib/tools/native/_job-store';
import { endCommand, parseEnd, startCommand } from '../../src/lib/tools/native/_job-script';
import { endJobsOnCancel } from '../../src/lib/run/background-jobs';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { EnvironmentSession } from '../../src/lib/environments/EnvironmentSession';
import { loadAndResolveEnvironment } from '../../src/lib/environments/loadAndResolveEnvironment';
import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import {
  alive, Cleanup, context, ENV, HAS_PROC, liveKill, LocalSession, makeRedis, olderStart, pidsIn, processState, sshServer, until, wait,
} from './_job-world';

const environmentId = ENV.environmentId;
let redis: ReturnType<typeof makeRedis>;
let session: LocalSession;
let cleanup: Cleanup;
let dir: string;
let runs: string[];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = Record<string, any>;
type Tool = typeof sshKill;
async function call(tool: Tool, args: Answer, runId: string | null = null): Promise<Answer> {
  const r = await tool.handler({ environmentId, ...args }, context(runId));
  return { ...JSON.parse(r.content[0].text), isError: r.isError === true };
}
async function start(command: string, args: Answer = {}, runId: string | null = null): Promise<Answer> {
  const a = await call(sshRunAsync, { command, ...args }, runId);
  if (a.pid) cleanup.pids.add(a.pid);
  return a;
}
const record = async (jobId: string): Promise<AsyncJobMetadata> => JSON.parse((await redis.hget(jobsHashKey(environmentId), jobId))!);
const put = (meta: Partial<AsyncJobMetadata> & { jobId: string }) => redis.hset(jobsHashKey(environmentId), meta.jobId, JSON.stringify({
  command: 'x', startedAt: new Date().toISOString(), status: 'running', userId: 'user-1', ...meta,
}));
/** What `run()` does at its start. */
function newRun(runId: string) {
  runs.push(runId);
  const run = runControlRegistry.register(runId, 'worker', { identity: { userId: 'user-1' } });
  endJobsOnCancel(run);
  return run;
}
/** A program that goes on after USR1. The shell around it does not. */
const catchesUsr1 = (file: string) => `bash -c 'trap "echo got it" USR1; echo $$ > ${file}; while :; do sleep 0.1; done'`;
/** Shell that notes its processes in a file: itself, a child, a grandchild and its child. */
const family = (file: string) =>
  `echo $$ >> ${file}; sleep 801 & echo $! >> ${file}; bash -c 'echo $$ >> ${file}; sleep 802 & echo $! >> ${file}; wait' & wait`;

beforeEach(() => {
  redis = makeRedis();
  __setRedisClientForTests(redis);
  cleanup = new Cleanup();
  runs = [];
  dir = mkdtempSync('/tmp/jobs-test-');
  use(new LocalSession());
  vi.mocked(loadAndResolveEnvironment).mockImplementation(async () => ({ env: ENV, sshKey: '' }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  runs.forEach((id) => runControlRegistry.unregister(id));
  cleanup.run();
  rmSync(dir, { recursive: true, force: true });
  __setRedisClientForTests(null);
  vi.restoreAllMocks();
});
function use(s: LocalSession) {
  session = s;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(environmentManager.acquire).mockImplementation(async () => s as any);
}

/** The ways a job can get and be recognised on a machine, as far as this one can play them. */
function machine(kind: string): LocalSession {
  if (kind === 'connector with a group per command') return new LocalSession('own');
  const s = new LocalSession();
  if (kind === 'no /proc (macOS)') s.edit = (c) => c.replaceAll('/proc', '/nope');
  const hide = kind === 'no setsid, but perl (macOS)' ? ['setsid'] : kind === 'neither setsid nor perl' ? ['setsid', 'perl'] : null;
  if (hide) {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const tool of ['sh', 'bash', 'cat', 'mv', 'rm', 'grep', 'sleep', 'tail', 'nohup', 'ps', 'setsid', 'perl']) {
      if (!hide.includes(tool)) symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(bin, tool));
    }
    s.env = { PATH: bin };
  }
  return s;
}

describe.each([
  'connector with one group for all',
  'connector with a group per command',
  'no /proc (macOS)',
  'no setsid, but perl (macOS)',
  'neither setsid nor perl',
])('a job on a machine: %s', (kind) => {
  beforeEach(() => use(machine(kind)));

  test('has a group of its own; ending it ends children and grandchildren', async () => {
    const job = await start(family(`${dir}/pids`));
    expect(job).toMatchObject({ success: true, isError: false });
    const pids = [job.pid, ...await pidsIn(`${dir}/pids`, 4)];
    pids.forEach((pid) => cleanup.pids.add(pid));
    if (HAS_PROC) expect(new Set(pids.map((pid) => processState(pid)!.group))).toEqual(new Set([job.pid]));
    expect(await call(sshTail, { jobId: job.jobId })).toMatchObject({ isRunning: true, status: 'running' });

    const killed = await call(sshKill, { jobId: job.jobId });
    expect(killed).toMatchObject({ ok: true, gone: true, processWasRunning: true, exitCode: 143, remaining: [], isError: false });
    expect(killed.ended).toEqual(expect.arrayContaining(pids));
    expect(killed.note).toBeUndefined();
    expect(pids.filter(alive)).toEqual([]);
    expect(await record(job.jobId)).toMatchObject({ status: 'killed', exitCode: 143 });
    expect(await call(sshTail, { jobId: job.jobId })).toMatchObject({ isRunning: false, status: 'killed', exitCode: 143 });
  });

  test('a finished one is not running and shows its exit code', async () => {
    const { jobId } = await start('echo out; echo err >&2; exit 3');
    await until(() => existsSync(`/tmp/${jobId}_exit`));
    await wait(50);
    const { jobs } = await call(sshJobs, {});
    expect(jobs).toEqual([expect.objectContaining({ jobId, isRunning: false, status: 'exited', exitCode: 3 })]);
    expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: false, status: 'exited', exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
  });

  test('one that ignores TERM is killed, and the answer waits for that', async () => {
    const job = await start(`trap "" TERM; echo $$ > ${dir}/pids; while :; do sleep 1; done`);
    const [pid] = await pidsIn(`${dir}/pids`, 1);
    cleanup.pids.add(pid);
    const killed = await call(sshKill, { jobId: job.jobId });
    expect(killed).toMatchObject({ ok: true, gone: true, processWasRunning: true, exitCode: 137, remaining: [] });
    expect([job.pid, pid].filter(alive)).toEqual([]);
    expect(await call(sshTail, { jobId: job.jobId })).toMatchObject({ isRunning: false, exitCode: 137 });
  });

  test('USR1 ends its shell but not the program: it runs on, and the cancel of the run ends it', async () => {
    const runId = `run-usr1-${kind}`;
    const job = await start(`${catchesUsr1(`${dir}/pids`)}; echo after`, {}, runId); // started by another worker
    const [program] = await pidsIn(`${dir}/pids`, 1);
    cleanup.pids.add(program);
    const shell = HAS_PROC ? Number(readFileSync(`/proc/${program}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[1]) : 0;
    expect(await call(sshKill, { jobId: job.jobId, signal: 'USR1' })).toMatchObject({ ok: true, gone: false });
    await until(() => readFileSync(`/tmp/${job.jobId}_out`, 'utf8').includes('got it'));
    if (shell) await until(() => !alive(shell));
    await wait(300);
    expect(await call(sshTail, { jobId: job.jobId })).toMatchObject({ isRunning: true, status: 'running' });
    expect((await call(sshJobs, {})).jobs[0]).toMatchObject({ isRunning: true, status: 'running' });
    expect(await record(job.jobId)).toMatchObject({ status: 'running' });
    newRun(runId);
    runControlRegistry.cancel(runId, 'stop');
    await until(() => !alive(program) && !alive(job.pid), 8_000);
    await until(() => redis.data.get(jobsHashKey(environmentId))!.get(job.jobId)!.includes('"killed"'));
  });
});

describe('the version that is live reads and signals by the same records', () => {
  const live = new LocalSession('own'); // a group of its own: `kill 0` there ends what stands for the connector

  test('after a lost answer there is no number, so nothing is hit', async () => {
    session.after = (command) => { if (command.includes('redbtn-start')) throw new Error('connection lost'); };
    const { jobId } = await start('sleep 818');
    const saved = await record(jobId);
    expect((await live.exec(liveKill(saved))).stdout).toMatch(/EXIT:[1-9]/); // it lives to say so
    expect(saved).not.toHaveProperty('pid');
    expect(await call(sshKill, { jobId })).toMatchObject({ gone: true, processWasRunning: true });
  });

  test.each([['ssh_tail', sshTail], ['ssh_jobs', sshJobs], ['ssh_kill', sshKill]])(
    'once %s has recorded the end, the number may be somebody else\'s and is not hit', async (_name, tool) => {
      const other = await cleanup.stranger();
      const jobId = 'job_liveend1';
      await put({ jobId, pid: other.pid, startTime: '1' });
      await call(tool, { jobId });
      expect(await record(jobId)).toMatchObject({ status: 'exited' });
      for (const signal of ['TERM', 'KILL']) await live.exec(liveKill(await record(jobId), signal));
      await wait(100);
      expect([other.pid, other.child].map(alive)).toEqual([true, true]);
      // This version still knows which one it was.
      expect(await call(sshKill, { jobId })).toMatchObject({ gone: true, pid: other.pid, ended: [] });
    });
});

describe('whose process it is', () => {
  test('a number used again: the other process is neither the job nor hit', async () => {
    const other = await cleanup.stranger();
    // With and without a recorded start time (a job of an older version).
    await put({ jobId: 'job_reused01', pid: other.pid, startTime: '1' });
    await put({ jobId: 'job_reused02', pid: other.pid });
    for (const jobId of ['job_reused01', 'job_reused02']) {
      expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: false, status: 'exited' });
      for (const signal of ['TERM', 'KILL', 'HUP']) {
        expect(await call(sshKill, { jobId, signal })).toMatchObject({ gone: true, processWasRunning: false, ended: [], remaining: [] });
      }
    }
    expect([other.pid, other.child].map(alive)).toEqual([true, true]);
  });

  test('a group whose leader is gone is only hit when a member proves whose it is', async () => {
    // The leader ends at once, its child stays; then the number is somebody else's group.
    const other = await cleanup.stranger();
    process.kill(other.pid, 'SIGKILL');
    await until(() => processState(other.pid) === null);
    await put({ jobId: 'job_unsure01', pid: other.pid, startTime: '1' });
    expect(await call(sshKill, { jobId: 'job_unsure01' })).toMatchObject({
      ended: [], leftAlone: [{ pid: other.child, command: 'sleep', reason: 'not provably of this job' }],
      note: expect.stringContaining('still running'),
    });
    expect(alive(other.child)).toBe(true);
  });

  test.each([0, 1, -1, '', null, undefined, NaN, 1.5])('the number %s never reaches a signal', async (pid) => {
    await put({ jobId: 'job_nonumber', pid: pid as number, startTime: '1' });
    const killed = await call(sshKill, { jobId: 'job_nonumber', signal: 'KILL' });
    expect(killed).toMatchObject({ gone: true, processWasRunning: false, ended: [], remaining: [] });
    expect(session.commands[0]).toMatch(/'job_nonumber::'$/);
  });

  test('a zombie is not running', async () => {
    const { pid, start: startTime } = await cleanup.zombie();
    await put({ jobId: 'job_zombie01', pid, startTime });
    expect(() => process.kill(pid, 0)).not.toThrow(); // what the check used to be
    expect((await call(sshJobs, {})).jobs[0]).toMatchObject({ isRunning: false, status: 'exited', exitCode: null });
    expect(await call(sshTail, { jobId: 'job_zombie01' })).toMatchObject({ isRunning: false, note: expect.stringContaining('no exit code') });
  });

  test('ids that are no job ids are not found', async () => {
    const jobId = 'job_x; touch /tmp/pwned';
    await put({ jobId, pid: 5 });
    expect(await call(sshKill, { jobId })).toMatchObject({ code: 'JOB_NOT_FOUND' });
    expect(await call(sshTail, { jobId })).toMatchObject({ code: 'JOB_NOT_FOUND' });
    expect(session.commands).toEqual([]);
  });
});

describe('ending a job', () => {
  test('one that ended long ago keeps its status and exit code', async () => {
    const { jobId } = await start('exit 7');
    await until(() => existsSync(`/tmp/${jobId}_exit`));
    await put({ ...(await record(jobId)), startedAt: '2020-01-01T00:00:00.000Z' });
    const killed = await call(sshKill, { jobId });
    expect(killed).toMatchObject({ ok: true, gone: true, processWasRunning: false, exitCode: 7, ended: [], isError: false });
    expect(await record(jobId)).toMatchObject({ status: 'exited', exitCode: 7 });
    const before = await record(jobId);
    await call(sshKill, { jobId });
    expect(await record(jobId)).toEqual(before);
  });

  test.runIf(HAS_PROC)('one that left something in its group runs until that has ended, and keeps its exit code', async () => {
    const { jobId, pid } = await start(`sleep 803 & echo $! > ${dir}/pids`);
    const [child] = await pidsIn(`${dir}/pids`, 1);
    cleanup.pids.add(child);
    await wait(300);
    expect(alive(pid)).toBe(true);
    expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true, status: 'running' });
    expect(await call(sshKill, { jobId })).toMatchObject({ gone: true, processWasRunning: true, ended: expect.arrayContaining([child]), exitCode: 0 });
    expect([pid, child].filter(alive)).toEqual([]);

    const other = await start(`echo started; sleep 0.8 & exit 5`);
    await until(() => !alive(other.pid));
    expect(await call(sshTail, { jobId: other.jobId })).toMatchObject({ isRunning: false, exitCode: 5, stdout: 'started\n' });
  });

  test.runIf(HAS_PROC)('one in another group ends too, with its parent or without; a signal that is only delivered passes the latter by', async () => {
    const { jobId } = await start(`trap : USR1; setsid sleep 804 & echo $! >> ${dir}/pids; (setsid sleep 805 & echo $! >> ${dir}/pids); while :; do wait; done`);
    const [child, away] = await pidsIn(`${dir}/pids`, 2);
    cleanup.pids.add(child).add(away);
    await until(() => processState(child)?.group === child && processState(away)?.group === away);
    expect(await call(sshKill, { jobId, signal: 'USR1' })).toMatchObject({
      gone: false, leftAlone: [{ pid: away, command: 'sleep', reason: 'left the group' }],
    });
    expect([child, away].map(alive)).toEqual([false, true]);
    const killed = await call(sshKill, { jobId });
    expect(killed).toMatchObject({ gone: true, ended: expect.arrayContaining([away]) });
    expect(killed.leftAlone).toBeUndefined();
    expect(alive(away)).toBe(false);
  });

  test.runIf(HAS_PROC)('what a job left in a group of its own when it was over ends with the cancel of the run', async () => {
    newRun('run-daemon');
    const { jobId } = await start(`(setsid sleep 822 & echo $! > ${dir}/pids)`, {}, 'run-daemon');
    const [daemon] = await pidsIn(`${dir}/pids`, 1);
    cleanup.pids.add(daemon);
    await until(() => existsSync(`/tmp/${jobId}_exit`));
    expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: false, exitCode: 0 });
    expect(alive(daemon)).toBe(true);
    runControlRegistry.cancel('run-daemon', 'stop');
    await until(() => !alive(daemon));
  });

  test('HUP, USR1 and USR2 are delivered and end nothing', async () => {
    const { jobId } = await start(`trap 'echo got it' USR1; echo ready; while :; do sleep 0.1; done`);
    await until(() => readFileSync(`/tmp/${jobId}_out`, 'utf8') === 'ready\n');
    expect(await call(sshKill, { jobId, signal: 'USR1' })).toMatchObject({ ok: true, gone: false, isError: false });
    await until(() => readFileSync(`/tmp/${jobId}_out`, 'utf8').includes('got it'));
    expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true });
    expect(await record(jobId)).toMatchObject({ status: 'running' });
    // INT is not ignored, as it would be without job control.
    expect(await call(sshKill, { jobId, signal: 'INT' })).toMatchObject({ ok: true, gone: true, exitCode: 130 });
  });

  test('two signals at once: the exit code is written all the same', async () => {
    // Writing it takes a moment, and the second signal comes in that moment.
    mkdirSync(`${dir}/bin`);
    writeFileSync(`${dir}/bin/mv`, '#!/bin/bash\nsleep 0.4\nexec /bin/mv "$@"\n', { mode: 0o755 });
    session.env = { PATH: `${dir}/bin:${process.env.PATH}` };
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'] as const) {
      const { jobId, pid } = await start('sleep 819');
      process.kill(-pid, 'SIGTERM');
      await until(() => existsSync(`/tmp/${jobId}_exit.new`));
      process.kill(-pid, signal);
      await until(() => !alive(pid));
      expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: false, exitCode: 143 });
    }
  });

  test('an empty exit code file is none: of a running job, and of one that is gone', async () => {
    const { jobId, pid } = await start('trap "" TERM; while :; do sleep 0.1; done');
    writeFileSync(`/tmp/${jobId}_exit`, '');
    const empty = statSync(`/tmp/${jobId}_exit`).ino;
    expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true, status: 'running' });
    const [job] = (await call(sshJobs, {})).jobs;
    expect(job).toMatchObject({ isRunning: true });
    expect(job.verified).toBeUndefined();
    expect(await call(sshKill, { jobId })).toMatchObject({ gone: true, processWasRunning: true, exitCode: 137 });
    expect(alive(pid)).toBe(false);
    expect(statSync(`/tmp/${jobId}_exit`).ino).not.toBe(empty); // renamed into place, never seen half written

    await put({ jobId: 'job_emptyend', pid: 2 ** 22 + 1, startTime: '1' });
    writeFileSync('/tmp/job_emptyend_exit', '');
    const gone = await call(sshTail, { jobId: 'job_emptyend' });
    expect(gone).toMatchObject({ isRunning: false, note: expect.stringContaining('no exit code') });
    expect(gone.exitCode).toBeUndefined();
  });

  test.runIf(HAS_PROC)('a process that starts after the last look is the job\'s own', async () => {
    const { jobId } = await start(`trap : USR1; while :; do sleep 0.2; done`);
    // Time for the `sleep` that was seen to end and the next one to start.
    session.edit = (c) => c.replace('\neach tell\n', '\nsleep 0.3\neach tell\n');
    const answer = await call(sshKill, { jobId, signal: 'USR1' });
    expect(session.edit(session.commands.at(-1)!)).toContain('sleep 0.3');
    expect(answer).toMatchObject({ ok: true, gone: false });
    expect(answer.leftAlone).toBeUndefined();
    expect(await call(sshKill, { jobId })).toMatchObject({ gone: true });
  });

  test.runIf(HAS_PROC)('one whose leader was killed is not over while its processes live', async () => {
    const { jobId, pid } = await start(family(`${dir}/pids`));
    const pids = await pidsIn(`${dir}/pids`, 4);
    pids.forEach((p) => cleanup.pids.add(p));
    process.kill(pid, 'SIGKILL'); // all that ssh_kill of the live version does with KILL
    await until(() => !alive(pid));
    expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true, status: 'running' });
    expect((await call(sshJobs, {})).jobs[0]).toMatchObject({ isRunning: true });
    expect(await record(jobId)).toMatchObject({ status: 'running' });
    expect(await call(sshKill, { jobId })).toMatchObject({ gone: true, ended: expect.arrayContaining(pids) });
    expect(pids.filter(alive)).toEqual([]);
  });

  test('what cannot be ended is an error that names it', async () => {
    const { jobId } = await start('sleep 806');
    // A machine on which signals do nothing, like for a process of another user.
    session.edit = (c) => c.replaceAll('kill -$1', ': -$1');
    const killed = await call(sshKill, { jobId });
    expect(killed).toMatchObject({ ok: false, success: false, gone: false, code: 'STILL_RUNNING', isError: true, ended: [] });
    expect(killed.remaining.map((p: Answer) => p.command)).toContain('sleep');
    expect(await record(jobId)).toMatchObject({ status: 'running' });
    session.edit = (c) => c;
    expect(await call(sshKill, { jobId })).toMatchObject({ gone: true });
  });

  test('an answer cut short says nothing', async () => {
    const { jobId } = await start('sleep 807');
    const exec = vi.spyOn(session, 'exec').mockResolvedValue({ stdout: `JOB ${jobId} 0 143 1 5\n`, stderr: '', exitCode: 0, durationMs: 1, truncated: false });
    expect(await call(sshKill, { jobId })).toMatchObject({ code: 'STATE_UNKNOWN', isError: true });
    expect(await record(jobId)).toMatchObject({ status: 'running' });
    exec.mockRestore();
    await call(sshKill, { jobId });
  });
});

describe('a job of an older version', () => {
  async function older(jobId: string): Promise<{ pid: number; pids: number[] }> {
    const { stdout } = await session.exec(olderStart(jobId, family(`${dir}/${jobId}`)));
    const pid = Number(stdout);
    const pids = await pidsIn(`${dir}/${jobId}`, 4);
    [pid, ...pids].forEach((p) => cleanup.pids.add(p));
    await put({ jobId, pid });
    return { pid, pids };
  }

  test('is ended through its children, writes its exit code, and the answer says so', async () => {
    const { pid, pids } = await older('job_older001');
    if (HAS_PROC) expect(processState(pid)!.group).toBe(processState(process.pid)!.group); // the fault: no group to end
    expect(await call(sshTail, { jobId: 'job_older001' })).toMatchObject({ isRunning: true });
    const killed = await call(sshKill, { jobId: 'job_older001' });
    expect(killed).toMatchObject({ ok: true, gone: true, processWasRunning: true, exitCode: 143, note: expect.stringContaining('older version') });
    expect([pid, ...pids].filter(alive)).toEqual([]);
  });

  test.runIf(HAS_PROC)('is found by its output when the old ssh_kill has ended only the wrapper', async () => {
    const { pid, pids } = await older('job_older002');
    process.kill(pid, 'SIGTERM');
    await until(() => !alive(pid));
    expect(pids.every(alive)).toBe(true); // the fault
    const killed = await call(sshKill, { jobId: 'job_older002' });
    expect(killed).toMatchObject({ gone: true, processWasRunning: true });
    expect(killed.ended).toEqual(expect.arrayContaining(pids));
    expect(pids.filter(alive)).toEqual([]);
  });
});

describe('cancelling the run', () => {
  test('ends its jobs, but not those started to outlive it nor those of others', async () => {
    newRun('run-a');
    const ends = await start(family(`${dir}/pids`), {}, 'run-a');
    const outlives = await start('sleep 811', { outliveRun: true }, 'run-a');
    const others = await start('sleep 812', {}, 'run-b');
    const pids = [ends.pid, ...await pidsIn(`${dir}/pids`, 4)];
    runControlRegistry.cancel('run-a', 'stop');
    await until(() => !pids.some(alive));
    await until(() => [...redis.data.get(jobsHashKey(environmentId))!.values()].some((j) => j.includes('"killed"')));
    expect(await call(sshTail, { jobId: ends.jobId })).toMatchObject({ isRunning: false, status: 'killed', exitCode: 143 });
    expect(await call(sshTail, { jobId: outlives.jobId })).toMatchObject({ isRunning: true });
    expect(await call(sshTail, { jobId: others.jobId })).toMatchObject({ isRunning: true });
    expect((await call(sshJobs, {})).jobs.find((j: Answer) => j.jobId === outlives.jobId)).toMatchObject({ isRunning: true, outliveRun: true });
    for (const { jobId } of [outlives, others]) await call(sshKill, { jobId });
  });

  test('does not wait for a command the session is busy with', async () => {
    newRun('run-busy');
    const job = await start('sleep 813', {}, 'run-busy');
    const busy = session.exec('sleep 3');
    runControlRegistry.cancel('run-busy', 'stop');
    await until(() => !alive(job.pid), 2_000);
    await busy;
  });

  test('during the start, before the command is sent: it is never sent', async () => {
    newRun('run-early');
    vi.mocked(environmentManager.acquire).mockImplementation(async () => {
      runControlRegistry.cancel('run-early', 'stop');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return session as any;
    });
    expect(await start('sleep 814', {}, 'run-early')).toMatchObject({ code: 'RUN_CANCELLED', isError: true });
    expect(session.commands).toEqual([]);
  });

  test.each([
    ['the answer arrives', false],
    ['the answer is lost', true],
  ])('during the start, the job is there already and %s: it is ended', async (_what, lost) => {
    const runId = `run-mid-${lost}`;
    newRun(runId);
    session.after = async (command) => {
      if (!command.includes('redbtn-start')) return;
      await pidsIn(`${dir}/pids`, 4);
      runControlRegistry.cancel(runId, 'stop');
      runControlRegistry.unregister(runId); // the run does not wait for its tools
      if (lost) throw new Error('connection lost');
    };
    const answer = await start(family(`${dir}/pids`), {}, runId);
    expect(answer).toMatchObject({ code: 'RUN_CANCELLED', gone: true, isError: true });
    expect((await pidsIn(`${dir}/pids`, 4)).filter(alive)).toEqual([]);
    expect(await record(answer.jobId)).toMatchObject({ status: 'killed', exitCode: 143 });
  });

  test('a cancel that reaches the machine before the start keeps the command from running', async () => {
    const jobId = 'job_tooearly';
    const end = parseEnd((await session.exec(endCommand([{ jobId }], 'TERM', 5))).stdout)!.get(jobId);
    expect(end).toMatchObject({ started: false, wasRunning: false });
    await session.exec(startCommand(jobId, `touch ${dir}/ran`));
    await until(() => existsSync(`/tmp/${jobId}_exit`));
    expect(existsSync(`${dir}/ran`)).toBe(false);
  });

  test('a start that is sent twice (dropped SSH connection) runs once', async () => {
    const command = startCommand('job_twice001', `echo x >> ${dir}/ran`);
    const first = await session.exec(command);
    expect((await session.exec(command)).stdout).toBe(first.stdout);
    await until(() => existsSync('/tmp/job_twice001_exit'));
    expect(readFileSync(`${dir}/ran`, 'utf8')).toBe('x\n');
  });

  test('after a lost answer the job can be looked at and ended by its id', async () => {
    session.after = (command) => { if (command.includes('redbtn-start')) throw new Error('connection lost'); };
    const answer = await start('sleep 815');
    expect(answer).toMatchObject({ code: 'EXEC_FAILED', jobId: expect.stringMatching(/^job_/), isError: true });
    expect(await call(sshTail, { jobId: answer.jobId })).toMatchObject({ isRunning: true });
    expect(await call(sshKill, { jobId: answer.jobId })).toMatchObject({ gone: true, processWasRunning: true });
  });

  test('a run taken up by another worker still ends the jobs it had before', async () => {
    const job = await start('sleep 816', {}, 'run-again'); // no context here: another process started it
    newRun('run-again');
    runControlRegistry.cancel('run-again', 'stop');
    await until(() => !alive(job.pid));
  });

  test('also ends a job that is recorded as over but is not', async () => {
    for (const status of ['exited', 'killed'] as const) {
      const job = await start('sleep 820', {}, `run-${status}`); // by another worker
      await put({ ...(await record(job.jobId)), status, exitCode: null }); // the live version does this
      newRun(`run-${status}`);
      runControlRegistry.cancel(`run-${status}`, 'stop');
      await until(() => !alive(job.pid));
    }
  });

  test('a shutdown of the worker leaves the jobs; the cancel of the run that goes on ends them', async () => {
    const { Red } = await import('../../src/index');
    const run = newRun('run-restart');
    const job = await start('sleep 821', {}, 'run-restart');
    await Red.prototype.shutdown.call({
      nodeId: 'n', stopThinking() {}, redis: { del: async () => 1, quit: async () => 'OK', disconnect() {} },
      mcpRegistry: { disconnectAll: async () => {} }, orphanReaper: { stop() {}, markShutdownInFlight: async () => 1 },
    } as unknown as InstanceType<typeof Red>);
    expect(run.controller.signal.aborted).toBe(true);
    await wait(500);
    expect(alive(job.pid)).toBe(true);
    runControlRegistry.unregister('run-restart');
    newRun('run-restart'); // taken up after the restart
    runControlRegistry.cancel('run-restart', 'stop');
    await until(() => !alive(job.pid));
  });

  test('steering leaves the jobs to the next run, which ends them when it is cancelled', async () => {
    newRun('run-old');
    const job = await start('sleep 817', {}, 'run-old');
    runControlRegistry.cancel('run-old', 'steer grace expired', { keepJobs: true });
    await wait(300);
    expect(alive(job.pid)).toBe(true);
    newRun('run-next');
    await adoptRunJobs('run-old', 'run-next');
    runControlRegistry.cancel('run-next', 'stop');
    await until(() => !alive(job.pid));
  });

  test("another user's jobs are not ended through a run id", async () => {
    const job = await start('sleep 818', {}, 'run-theirs');
    await adoptRunJobs('run-theirs', 'run-mine');
    runs.push('run-mine');
    endJobsOnCancel(runControlRegistry.register('run-mine', 'worker', { identity: { userId: 'user-2' } }));
    runControlRegistry.cancel('run-mine', 'stop');
    await wait(500);
    expect(alive(job.pid)).toBe(true);
    await call(sshKill, { jobId: job.jobId });
  });
});

test('50 jobs: all run, all are seen, and one cancel ends them with one command', async () => {
  newRun('run-50');
  const started = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    start(i < 5 ? `trap "" TERM; while :; do sleep 1; done` : `sleep 82${i % 10} & sleep 830; wait`, {}, 'run-50')));
  expect(started.every((j) => j.success)).toBe(true);
  const pids = started.map((j) => j.pid as number);
  expect(new Set(pids).size).toBe(50);

  let sent = session.commands.length;
  let { jobs } = await call(sshJobs, {});
  expect(jobs.filter((j: Answer) => j.isRunning && j.verified === undefined)).toHaveLength(50);
  expect(session.commands.length - sent).toBe(1);

  sent = session.commands.length;
  const at = Date.now();
  runControlRegistry.cancel('run-50', 'stop');
  await until(() => !pids.some(alive), 15_000);
  expect(Date.now() - at).toBeLessThan(15_000);
  expect(session.commands.length - sent).toBe(1);
  await until(() => [...redis.data.get(jobsHashKey(environmentId))!.values()].every((j) => j.includes('"killed"')));
  ({ jobs } = await call(sshJobs, {}));
  expect(jobs.filter((j: Answer) => j.exitCode === 143)).toHaveLength(45);
  expect(jobs.filter((j: Answer) => j.exitCode === 137)).toHaveLength(5);
}, 60_000);

test('ssh_jobs: when the machine does not answer, the record is shown as not verified', async () => {
  await put({ jobId: 'job_unseen01', pid: 4242, startTime: '1' });
  vi.mocked(environmentManager.acquire).mockRejectedValue(new Error('offline'));
  expect((await call(sshJobs, {})).jobs).toEqual([expect.objectContaining({ isRunning: true, verified: false })]);
});

test('over real SSH, with a long command and while the session is busy', async () => {
  const server = await sshServer();
  const env = { ...ENV, kind: 'self-hosted' as const, port: server.port, workingDir: dir };
  const ssh = new EnvironmentSession({ env, sshKey: server.key, userId: 'user-1' });
  try {
    await ssh.open();
    vi.mocked(loadAndResolveEnvironment).mockResolvedValue({ env, sshKey: server.key });
    vi.mocked(environmentManager.acquire).mockResolvedValue(ssh);
    // Longer than what fits on a command line there: sent through the shell's input.
    const job = await start(`: ${'x'.repeat(7000)}; ${family('pids')}`, { cwd: dir, env: { Q: "it's" } });
    const pids = [job.pid, ...await pidsIn(`${dir}/pids`, 4)];
    pids.forEach((pid) => cleanup.pids.add(pid));
    const busy = ssh.exec('sleep 3; echo done');
    await wait(100);
    expect((await call(sshJobs, {})).jobs[0]).toMatchObject({ isRunning: true });
    expect(await call(sshKill, { jobId: job.jobId })).toMatchObject({ gone: true, processWasRunning: true, exitCode: 143 });
    expect(pids.filter(alive)).toEqual([]);
    expect((await busy).stdout).toBe('done\n');
  } finally {
    await ssh.close();
    await server.close();
  }
});

describe.runIf(HAS_PROC)('run_command on a connector that kills only the shell', () => {
  const run = (args: Answer, runId: string | null = null) => call(runCommand, args, runId);

  test.each([
    ['holding the output', ''],
    ['with output of their own', '> /dev/null 2>&1'],
  ])('at the timeout the processes %s end too', async (_what, redirect) => {
    const answer = await run({ command: `(${family(`${dir}/pids`)}) ${redirect}; echo end`, timeout: 700 });
    const pids = await pidsIn(`${dir}/pids`, 4);
    pids.forEach((pid) => cleanup.pids.add(pid));
    expect(answer).toMatchObject({ success: false, timedOut: true, exitCode: 137 });
    expect(answer.stillRunning).toBeUndefined();
    expect(pids.filter(alive)).toEqual([]);
  });

  test('a cancel of the run ends the command, and nothing that runs beside it', async () => {
    newRun('run-cmd');
    const other = await cleanup.stranger();
    const beside = session.exec(`echo $$ > ${dir}/beside; sleep 6; echo fine`, { alongside: true });
    const answer = run({ command: `${family(`${dir}/pids`)}; echo end` }, 'run-cmd');
    const pids = await pidsIn(`${dir}/pids`, 4);
    pids.forEach((pid) => cleanup.pids.add(pid));
    runControlRegistry.cancel('run-cmd', 'stop');
    expect(await answer).toMatchObject({ code: 'KILLED_BY_INTERRUPT', exitCode: 130 });
    expect(pids.filter(alive)).toEqual([]);
    expect(alive(other.pid)).toBe(true);
    expect((await beside).stdout).toBe('fine\n');
  });

  test.each(['shared', 'own'] as const)('what has left the group of the command ends too, at a cancel and at the timeout (connector: %s)', async (groups) => {
    use(new LocalSession(groups));
    const command = (name: string) => `(setsid sleep 823 & echo $! >> ${dir}/${name}); timeout 600 bash -c 'echo $$ >> ${dir}/${name}; while :; do sleep 0.1; done'`;
    newRun(`run-away-${groups}`);
    const answer = run({ command: command('cancel') }, `run-away-${groups}`);
    const cancelled = await pidsIn(`${dir}/cancel`, 2);
    runControlRegistry.cancel(`run-away-${groups}`, 'stop');
    expect(await answer).toMatchObject({ code: 'KILLED_BY_INTERRUPT' });
    expect(cancelled.filter(alive)).toEqual([]);
    expect(await run({ command: command('timeout'), timeout: 700 })).toMatchObject({ success: false });
    expect((await pidsIn(`${dir}/timeout`, 2)).filter(alive)).toEqual([]);
  });

  test('waiting for its turn does not count: a queued command gets its full time', async () => {
    const first = session.exec('sleep 3');
    const answer = run({ command: 'sleep 1.5; echo done', timeout: 2_000 });
    expect(await answer).toMatchObject({ success: true, stdout: 'done\n' }); // sent after 3 s, over after 4.5
    await first;
    expect(session.commands).toHaveLength(2);
  });

  test('a timeout longer than a timer can hold ends nothing', async () => {
    expect(await run({ command: 'sleep 0.5; echo done', timeout: 1e12 })).toMatchObject({ success: true });
    expect(session.commands).toHaveLength(1);
  });

  test('a command that ends in time costs nothing extra', async () => {
    expect(await run({ command: 'echo hi' })).toMatchObject({ success: true, stdout: 'hi\n' });
    expect(session.commands).toEqual(['echo hi']);
  });
});
