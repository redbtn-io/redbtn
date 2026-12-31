/**
 * How a command of a lane ends, with real processes: by a cancel, by itself, by
 * somebody else, on a full disk, without its files, and with lost answers. Each
 * under dash and bash, with an init process above the connector and without.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async (original) => ({
  ...(await original<typeof import('../../src/lib/environments/loadAndResolveEnvironment')>()),
  loadAndResolveEnvironment: vi.fn(),
}));
vi.mock('../../src/lib/environments/EnvironmentManager', async (original) => ({
  ...(await original<typeof import('../../src/lib/environments/EnvironmentManager')>()),
  environmentManager: { acquire: vi.fn() },
}));

import runCommand from '../../src/lib/tools/native/run-command';
import sshRunAsync, { __setRedisClientForTests } from '../../src/lib/tools/native/ssh-run-async';
import sshTail from '../../src/lib/tools/native/ssh-tail';
import sshKill from '../../src/lib/tools/native/ssh-kill';
import { endJobsOnCancel, endLaneJobs } from '../../src/lib/run/background-jobs';
import { Lane } from '../../src/lib/run/lane';
import { runControlRegistry, type RunControlContext } from '../../src/lib/run/RunControlRegistry';
import { loadAndResolveEnvironment } from '../../src/lib/environments/loadAndResolveEnvironment';
import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import { laneCommand } from '../../src/lib/workspaces/lane-command';
import { alive, Cleanup, context, ENV, LocalSession, makeRedis, pidsIn, processState, until, wait } from '../tools/_job-world';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = Record<string, any>;
let redis: ReturnType<typeof makeRedis>;
let session: LocalSession;
let cleanup: Cleanup;
let dir: string;
let lane: Lane;
let run: RunControlContext;
let runs = 0;

const isLaunch = (command: string) => command.includes('nohup setsid');
const isEnd = (command: string) => command.includes('kill ') && !isLaunch(command);
const launches = () => session.commands.filter(isLaunch);
const folderOf = (command: string) => /\/tmp\/lane_[0-9a-f]{32}/.exec(command)![0];
const gone = (pids: number[]) => expect(pids.filter(alive)).toEqual([]);
/** Fails the first `times` commands that `which` picks: their answer is lost, or they never arrived. */
const lose = (which: (command: string) => boolean, times = 1, arrives = false) => {
  const exec = session.exec.bind(session);
  vi.spyOn(session, 'exec').mockImplementation(async (command, options) => {
    if (!which(command) || times-- <= 0) return exec(command, options);
    if (arrives) await exec(command, options);
    throw Object.assign(new Error('answer lost'), { mayHaveRun: true });
  });
};
/** What is asked again for a minute is given up after six seconds. */
const hurry = () => {
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() * 10);
};
async function call(tool: typeof sshTail, args: Answer = {}): Promise<Answer> {
  const reply = await tool.handler({ environmentId: ENV.environmentId, ...args }, context(run.runId));
  return { ...JSON.parse(reply.content[0].text), isError: reply.isError === true };
}
/** As a tool call of the lane's agent, which can be asked. */
const command = (text: string, args: Answer = {}) => lane.agent(undefined, () => call(runCommand, { command: text, ...args }));

beforeEach(() => {
  redis = makeRedis();
  __setRedisClientForTests(redis);
  cleanup = new Cleanup();
  dir = mkdtempSync('/tmp/lane-processes-');
  session = new LocalSession('own');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(loadAndResolveEnvironment).mockImplementation(async () => ({ env: ENV, sshKey: '' }));
  vi.mocked(environmentManager.acquire).mockImplementation(async () => session as never);
  run = runControlRegistry.register(`run_processes_${++runs}`, 'worker', { identity: { userId: 'user-1' } });
  lane = new Lane(run.runId);
  lane.containers.add(ENV.environmentId); // as the step that checks its workspace out does
  endJobsOnCancel(run);
});
afterEach(() => {
  lane.close();
  runControlRegistry.unregister(run.runId);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  session.close();
  for (const file of readdirSync(dir)) {
    if (file.endsWith('pids')) for (const pid of readFileSync(`${dir}/${file}`, 'utf8').trim().split(/\s+/)) cleanup.pids.add(Number(pid));
  }
  cleanup.run();
  rmSync(dir, { recursive: true, force: true });
  __setRedisClientForTests(null);
});

/**
 * Children in groups and sessions of their own, with and without their parent. Eight
 * numbers in `pids`. One of them has become independent: its number can go into a file of its own.
 */
const everywhere = (independent = 'pids') => `
  note() { echo $1 >> ${dir}/pids; }
  setsid sleep 3001 & note $!
  (setsid sleep 3002 & echo $! >> ${dir}/${independent})
  bash -c 'set -m; sleep 3003 & echo $! >> ${dir}/pids; wait' & note $!
  (bash -c 'trap "" TERM INT HUP; echo $$ >> ${dir}/pids; while :; do sleep 0.1; done' &)
  nohup sleep 3004 > /dev/null 2>&1 & note $!
  timeout 600 bash -c 'echo $$ >> ${dir}/pids; while :; do echo x >> ${dir}/grows; sleep 0.05; done' & note $!
  wait`;

describe.each([
  ['dash', '/bin/sh', true],
  ['bash', '/bin/bash', true],
  ['dash, no init process', '/bin/sh', false],
  ['bash, no init process', '/bin/bash', false],
] as const)('a command of a lane (%s)', (_, shell, init) => {
  beforeEach(() => Object.assign(session, { shell, init }));

  describe('ends with everything it started, wherever that went, and nothing else', () => {
    /** Processes of others: without a mark, with another job's, and with one that only begins the same. */
    const others = async (jobId?: string) => {
      const strangers = [(await cleanup.stranger()).pid];
      for (const mark of ['job_somebody1', ...(jobId ? [`${jobId}x`] : [])]) {
        const child = spawn('sleep', ['900'], { detached: true, stdio: 'ignore', env: { ...process.env, RDBTN_JOB: mark } });
        cleanup.pids.add(child.pid!);
        strangers.push(child.pid!);
      }
      return strangers;
    };
    const markOf = (pid: number) => /RDBTN_JOB=([\w-]+)/.exec(readFileSync(`/proc/${pid}/environ`, 'utf8'))![1];

    it('with a cancel', async () => {
      const answer = command(everywhere());
      const pids = await pidsIn(`${dir}/pids`, 8);
      const beside = call(runCommand, { command: `echo $$ > ${dir}/beside.pids; sleep 2; echo fine` });
      const strangers = await others(markOf(pids[0]));
      await pidsIn(`${dir}/beside.pids`, 1);
      const [folder] = launches().map(folderOf);
      const stop = [...lane.commands.values()][0] as unknown as { end(): Promise<unknown> };
      expect(stop.end).toBeTypeOf('function');
      // Not the run, or the command beside it would end too.
      await stop.end();
      gone(pids);
      expect(strangers.filter(alive)).toEqual(strangers);
      expect(await beside).toMatchObject({ success: true, stdout: 'fine\n' });
      expect(await answer).toMatchObject({ success: false });
      const size = statSync(`${dir}/grows`).size;
      await wait(300);
      expect(statSync(`${dir}/grows`).size).toBe(size);
      expect(existsSync(folder)).toBe(false);
    }, 30_000);

    it('with a cancel of the run', async () => {
      const answer = command(everywhere());
      const pids = await pidsIn(`${dir}/pids`, 8);
      const at = Date.now();
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      expect(await answer).toMatchObject({ code: 'KILLED_BY_INTERRUPT' });
      expect(Date.now() - at).toBeLessThan(4_000);
      gone(pids);
      expect(existsSync(folderOf(launches()[0]))).toBe(false);
    }, 30_000);

    it('with its own timeout', async () => {
      const answer = await command(everywhere(), { timeout: 1_500 });
      const pids = await pidsIn(`${dir}/pids`, 8);
      expect(answer).toMatchObject({ success: false, error: 'Command exceeded requested timeout' });
      gone(pids);
    }, 30_000);

    it('while it keeps starting new ones in sessions of their own', async () => {
      const answer = command(`while :; do (setsid bash -c 'echo $$ >> ${dir}/pids; sleep 0.3; setsid sleep 3005' &); sleep 0.02; done`);
      await pidsIn(`${dir}/pids`, 20);
      const mark = markOf((await pidsIn(`${dir}/pids`, 20)).at(-1)!);
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      await answer;
      const left = readdirSync('/proc').filter((pid) => {
        try {
          return /^\d+$/.test(pid) && alive(Number(pid)) && readFileSync(`/proc/${pid}/environ`, 'utf8').includes(mark);
        } catch { return false; }
      });
      expect(left).toEqual([]);
    }, 30_000);

    it('as a background job, by the same way', async () => {
      const { success } = await call(sshRunAsync, { command: everywhere() });
      expect(success).toBe(true);
      const pids = await pidsIn(`${dir}/pids`, 8);
      const strangers = await others(markOf(pids[0]));
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      await until(() => !pids.some(alive), 12_000);
      expect(strangers.filter(alive)).toEqual(strangers);
    }, 30_000);

    it('after it was handed back to the agent: with ssh_kill', async () => {
      vi.stubEnv('LANE_COMMAND_SILENT_MS', '700');
      const { jobId, isRunning } = await command(everywhere());
      expect(isRunning).toBe(true);
      const pids = await pidsIn(`${dir}/pids`, 8);
      expect(pids.every(alive)).toBe(true);
      const killed = await call(sshKill, { jobId });
      expect(killed).toMatchObject({ success: true, gone: true });
      expect(killed).not.toHaveProperty('leftAlone');
      gone(pids);
    }, 30_000);
  });

  describe('on a machine that is not the lane\'s own', () => {
    beforeEach(() => lane.containers.clear());
    /** All of the command that was not independent is gone, what was goes on, and the answer names it. */
    const spared = async (answer?: Answer) => {
      gone(await pidsIn(`${dir}/pids`, 7));
      const [pid] = await pidsIn(`${dir}/daemon.pids`, 1);
      expect(alive(pid)).toBe(true);
      if (answer) expect(answer).toMatchObject({ leftAlone: [{ pid, command: 'sleep', reason: 'left the group' }], note: expect.stringMatching(/still running.*on purpose/) });
    };
    const started = () => Promise.all([pidsIn(`${dir}/pids`, 7), pidsIn(`${dir}/daemon.pids`, 1)]);

    it('a cancel ends all but what has become independent', async () => {
      const answer = command(everywhere('daemon.pids'));
      await started();
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      expect(await answer).toMatchObject({ code: 'KILLED_BY_INTERRUPT' });
      await spared(await answer);
    }, 30_000);

    it('its own timeout does the same', async () => {
      const answer = await command(everywhere('daemon.pids'), { timeout: 1_500 });
      expect(answer).toMatchObject({ success: false, error: 'Command exceeded requested timeout' });
      await spared(answer);
    }, 30_000);

    it('and so do ssh_kill and the end of the lane, after it was handed back', async () => {
      vi.stubEnv('LANE_COMMAND_SILENT_MS', '700');
      const { jobId } = await command(everywhere('daemon.pids'));
      await started();
      const killed = await call(sshKill, { jobId });
      expect(killed).toMatchObject({ success: true, gone: true, processWasRunning: true });
      await spared(killed);

      for (const file of ['pids', 'daemon.pids']) {
        for (const pid of await pidsIn(`${dir}/${file}`, 1)) cleanup.pids.add(pid);
        rmSync(`${dir}/${file}`);
      }
      expect(await command(everywhere('daemon.pids'))).toMatchObject({ isRunning: true });
      await started();
      await endLaneJobs(lane, run, false);
      await spared();
    }, 40_000);

    it('a launch whose answer is lost is ended in the same way', async () => {
      lose(isLaunch, 1, true);
      const exec = vi.mocked(session.exec).getMockImplementation()!;
      vi.mocked(session.exec).mockImplementation(async (text, options) => {
        if (!isLaunch(text)) await started();
        return exec(text, options);
      });
      const answer = await command(everywhere('daemon.pids'));
      expect(answer).toMatchObject({ success: false, isError: true });
      await spared(answer);
    }, 30_000);

    it('one whose shell was killed: the rest of it ends, and the answer says what goes on', async () => {
      const answer = await command(`${everywhere('daemon.pids').replace(/wait$/, '')}\n until [ $(wc -l < ${dir}/pids) = 7 ]; do sleep 0.05; done; kill -9 $PPID; sleep 20`);
      expect(answer).toMatchObject({ success: false, exitCode: null, note: expect.stringMatching(/without an exit code.* still ran and were ended/) });
      await spared(answer);
    }, 30_000);
  });

  it.each([['in its own container', true], ['elsewhere', false]])('that was handed back and then succeeded keeps the servers it left (%s)', async (_where, own) => {
    if (!own) lane.containers.clear();
    vi.stubEnv('LANE_COMMAND_SILENT_MS', '700');
    const { jobId, isRunning } = await command(`sleep 3008 > /dev/null 2>&1 & echo $! >> ${dir}/pids
      (setsid sleep 3009 > /dev/null 2>&1 & echo $! >> ${dir}/pids); until [ -e ${dir}/go ]; do sleep 0.1; done; echo served`);
    expect(isRunning).toBe(true);
    const pids = await pidsIn(`${dir}/pids`, 2);
    writeFileSync(`${dir}/go`, '');
    expect(await lane.agent(undefined, () => call(sshTail, { jobId, follow: true }))).toMatchObject({ isRunning: false, exitCode: 0, stdout: 'served\n' });
    await endLaneJobs(lane, run, false);
    expect(pids.filter(alive)).toEqual(pids);
    // As a quicker one does.
    const quick = await command(`sleep 3010 > /dev/null 2>&1 & echo $! >> ${dir}/pids; echo served`);
    expect(quick).toMatchObject({ exitCode: 0, stdout: 'served\n' });
    runControlRegistry.cancel(run.runId, 'cancelled by a person');
    await wait(1_000);
    expect((await pidsIn(`${dir}/pids`, 3)).filter(alive)).toHaveLength(3);
  }, 30_000);

  describe('is noticed within seconds when it has ended', () => {
    const quick = async (text: string, ms = 8_000) => {
      const at = Date.now();
      const answer = await Promise.race([command(text), wait(20_000).then((): Answer => ({ still: 'waiting' }))]);
      expect(answer).not.toHaveProperty('still');
      expect(Date.now() - at).toBeLessThan(ms);
      return answer;
    };

    it.each([
      ['TERM to its group', 'echo a; kill 0; sleep 30', 143],
      ['its own signal', 'echo a; kill -9 $$', 137],
      ['a pattern that also hits its shell', 'echo a; pkill -f "my-dev-server$((1))|my-dev-server"; sleep 30', 143],
    ])('by %s', async (_how, text, exitCode) => {
      expect(await quick(text)).toMatchObject({ success: false, exitCode, stdout: 'a\n' });
    }, 30_000);

    it.each([
      ['KILL to the shell above it', 'echo a; kill -9 $PPID; sleep 20'],
      ['KILL to its group', 'echo a; kill -9 0; sleep 20'],
      ['a signal nobody expects', 'echo a; kill -s ALRM $PPID; sleep 20'],
    ])('by %s: its output comes, and that the exit code is not known', async (_how, text) => {
      const answer = await quick(text);
      expect(answer).toMatchObject({ success: false, exitCode: null, stdout: 'a\n' });
      expect(answer.note).toMatch(/without an exit code/);
      const folder = folderOf(launches()[0]);
      expect(existsSync(folder)).toBe(false);
    }, 30_000);

    it('also when another process has its number by now', async () => {
      const other = await cleanup.stranger();
      await wait(50); // start times are counted in hundredths of a second
      const answer = lane.agent(undefined, () => laneCommand(lane, {
        exec: async (text, options) => {
          const result = await session.exec(text, options);
          // Its own number and start time, and then a machine on which the number is somebody else's.
          return isLaunch(text) ? { ...result, stdout: result.stdout.replace(/^\d+/, String(other.pid)) } : result;
        },
      }, 'sleep 0.3; kill -9 $PPID', {}).catch((error: Error) => error));
      expect(await Promise.race([answer, wait(8_000).then(() => 'waiting')])).not.toBe('waiting');
      expect(alive(other.pid) && alive(other.child)).toBe(true);
    }, 30_000);
  });

  // The disk is a real one, and really full: /dev/shm, 64 MB in a container.
  const shm = existsSync('/dev/shm') ? statfsSync('/dev/shm') : null;
  describe.runIf(shm && shm.blocks * shm.bsize <= 256 * 2 ** 20)('on a full disk', () => {
    const fill = `cat /dev/zero > /dev/shm/lane-test-fill 2>/dev/null`;
    beforeEach(() => { session.edit = (text) => text.replace(/\/tmp\/(?!lane-processes)/g, '/dev/shm/'); });
    afterEach(() => {
      for (const file of readdirSync('/dev/shm')) if (/^(lane|job)[_-]/.test(file)) rmSync(`/dev/shm/${file}`, { recursive: true, force: true });
    });

    it('says that the command was not started', async () => {
      await session.exec(`${fill}; true`);
      const at = Date.now();
      const answer = await Promise.race([command(`echo ran > ${dir}/ran; echo hi`), wait(15_000).then((): Answer => ({ still: 'waiting' }))]);
      expect(answer).toMatchObject({ success: false, isError: true });
      expect(answer.error).toMatch(/not started/i);
      expect(answer.mayHaveRun).not.toBe(true);
      expect(Date.now() - at).toBeLessThan(5_000);
      expect(existsSync(`${dir}/ran`)).toBe(false);
    }, 30_000);

    it('that filled while it ran: its exit code is known, and that output is missing', async () => {
      const answer = await Promise.race([command(`echo before; ${fill}; echo after; exit 4`), wait(15_000).then((): Answer => ({ still: 'waiting' }))]);
      expect(answer).toMatchObject({ success: false, exitCode: 4 });
      expect(answer.note).toMatch(/disk .*full/i);
    }, 30_000);
  });

  describe('whose files were removed while it ran', () => {
    const drop = (folder: string) => `rm -rf ${folder}; echo B`;

    it('is waited for until it ends, and nobody claims to know its result', async () => {
      const first = command('sleep 3; echo A-done');
      await until(() => launches().length === 1);
      await until(() => lane.commands.size === 1);
      const at = Date.now();
      const second = await call(runCommand, { command: `${drop(folderOf(launches()[0]))}; exit 6` });
      expect(second).toMatchObject({ exitCode: 6, stdout: 'B\n' });
      const answer = await Promise.race([first, wait(15_000).then((): Answer => ({ still: 'waiting' }))]);
      expect(answer).toMatchObject({ success: false, exitCode: null });
      expect(answer.note).toMatch(/files .*removed/);
      expect(answer.note).toMatch(/not known/);
      expect(Date.now() - at).toBeGreaterThan(2_000);
      expect(Date.now() - at).toBeLessThan(10_000);
    }, 30_000);

    it('by itself: it is over within seconds', async () => {
      const at = Date.now();
      const answer = await Promise.race([
        command('rm -rf "$(dirname "$(readlink "/tmp/${RDBTN_JOB}_out")")"; echo B'), wait(15_000).then((): Answer => ({ still: 'waiting' })),
      ]);
      expect(answer).toMatchObject({ success: false, exitCode: null });
      expect(answer.note).toMatch(/files .*removed/);
      expect(Date.now() - at).toBeLessThan(5_000);
    }, 30_000);

    it('can still be ended', async () => {
      const answer = command(everywhere());
      const pids = await pidsIn(`${dir}/pids`, 8);
      rmSync(folderOf(launches()[0]), { recursive: true });
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      expect(await answer).toMatchObject({ code: 'KILLED_BY_INTERRUPT' });
      gone(pids);
    }, 30_000);

    it('is asked about like any other, and the agent hears that the output is lost', async () => {
      vi.stubEnv('LANE_COMMAND_SILENT_MS', '1500');
      const first = command(`echo $$ > ${dir}/pids; echo start; sleep 60`);
      await pidsIn(`${dir}/pids`, 1);
      rmSync(folderOf(launches()[0]), { recursive: true });
      const answer = await first;
      expect(answer).toMatchObject({ isRunning: true });
      expect(answer.message).toMatch(/files .*removed/);
      expect(answer.message).not.toContain('Its last output is in stdout and stderr.');
      const followed = lane.agent(undefined, () => call(sshTail, { jobId: answer.jobId, follow: true }));
      await wait(500);
      expect(await call(sshKill, { jobId: answer.jobId })).toMatchObject({ gone: true });
      expect(await followed).toMatchObject({ isRunning: false });
    }, 30_000);
  });

  describe('when an answer is lost', () => {
    it.each([['it never arrived', false], ['it had arrived', true]])('the end is sent again, until the machine says that it is over (%s)', async (_how, arrives) => {
      lose(isEnd, 2, arrives);
      const answer = await command(everywhere(), { timeout: 1_500 });
      const pids = await pidsIn(`${dir}/pids`, 8);
      expect(answer).toMatchObject({ success: false, error: 'Command exceeded requested timeout' });
      gone(pids);
    }, 40_000);

    it('the end of a cancelled run is sent again, for a background job too', async () => {
      await call(sshRunAsync, { command: `echo $$ > ${dir}/job.pids; sleep 3006` });
      const [job] = await pidsIn(`${dir}/job.pids`, 1);
      const answer = command(everywhere());
      const pids = await pidsIn(`${dir}/pids`, 8);
      lose(isEnd, 2);
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      await answer;
      gone(pids);
      await until(() => !alive(job), 15_000);
    }, 40_000);

    it('for good, the agent hears that nobody knows, and gets the number of a job', async () => {
      hurry();
      lose(isEnd, 1_000);
      const answer = await command(`echo $$ > ${dir}/pids; echo start; sleep 3007`, { timeout: 1_000 });
      const [pid] = await pidsIn(`${dir}/pids`, 1);
      expect(alive(pid)).toBe(true);
      expect(answer).toMatchObject({ isRunning: true, stdout: 'start\n', jobId: expect.stringMatching(/^job_/) });
      expect(answer.message).toMatch(/time .*is over/);
      expect(answer.message).toMatch(/not known whether/);
      vi.mocked(session.exec).mockRestore();
      expect(await call(sshKill, { jobId: answer.jobId })).toMatchObject({ gone: true });
      gone([pid]);
    }, 60_000);

    it('it ended by itself in time, then its result counts, not the timeout', async () => {
      // Every look is lost from the moment it ends.
      lose((text) => text.startsWith('awk') && existsSync(`${dir}/over`), 3);
      const answer = await command(`echo fine; sleep 0.8; touch ${dir}/over; exit 9`, { timeout: 2_500 });
      expect(answer).toMatchObject({ exitCode: 9, stdout: 'fine\n' });
    }, 40_000);

    it('its output is read again', async () => {
      lose((text) => text.includes('tail -c 65536'), 2);
      expect(await command('echo result; exit 5')).toMatchObject({ exitCode: 5, stdout: 'result\n' });
      expect(existsSync(folderOf(launches()[0]))).toBe(false);
    }, 40_000);

    it('its output cannot be read at all: the agent hears that it has run, and where the output is', async () => {
      hurry();
      lose((text) => text.includes('tail -c 65536'), 1_000);
      const answer = await command('echo result; exit 5');
      expect(answer).toMatchObject({ success: false, isError: true, mayHaveRun: true });
      expect(answer.error).toMatch(/exit code 5/);
      const file = /\/tmp\/lane_\w+\/job_out/.exec(answer.error)![0];
      expect(readFileSync(file, 'utf8')).toBe('result\n');
    }, 100_000);

    it('its last output is not called empty when it is asked about', async () => {
      vi.stubEnv('LANE_COMMAND_SILENT_MS', '700');
      hurry();
      lose((text) => text.startsWith('tail -n 50'), 1_000);
      const answer = await command('echo start; while :; do sleep 0.2; done');
      expect(answer).toMatchObject({ isRunning: true, stdout: '' });
      expect(answer.message).toMatch(/output could not be read/);
      expect(answer.message).not.toContain('Its last output is in stdout and stderr.');
      await call(sshKill, { jobId: answer.jobId });
    }, 60_000);

    it('its record could not be saved, it is found all the same', async () => {
      vi.stubEnv('LANE_COMMAND_SILENT_MS', '700');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const broken = async () => { throw new Error('no Redis'); };
      __setRedisClientForTests({ hget: broken, hset: broken, hgetall: broken, pipeline: () => { throw new Error('no Redis'); } });
      const { jobId } = await command(`echo $$ > ${dir}/pids; echo start; while :; do sleep 0.2; done`);
      expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true, stdout: 'start\n' });
      expect(await call(sshKill, { jobId })).toMatchObject({ gone: true });
      gone(await pidsIn(`${dir}/pids`, 1));
    }, 30_000);
  });

  describe('that the agent follows', () => {
    it('is waited for as long as something of it lives, also when its shell was killed', async () => {
      const { jobId, pid } = await call(sshRunAsync, { command: `echo $$ > ${dir}/pids; sleep 3; echo end` });
      await pidsIn(`${dir}/pids`, 1);
      process.kill(pid, 'SIGKILL');
      const at = Date.now();
      const answer = await lane.agent(undefined, () => call(sshTail, { jobId, follow: true }));
      expect(answer).toMatchObject({ isRunning: false, stdout: 'end\n', note: expect.stringContaining('no exit code') });
      expect(Date.now() - at).toBeGreaterThan(2_000);
      expect(Date.now() - at).toBeLessThan(10_000);
    }, 30_000);

    it('is waited for although the answer to its start was lost', async () => {
      lose((text) => text.includes('redbtn-start'), 1, true);
      const { jobId } = await call(sshRunAsync, { command: 'sleep 1.5; echo end' });
      const answer = await lane.agent(undefined, () => call(sshTail, { jobId, follow: true }));
      expect(answer).toMatchObject({ isRunning: false, exitCode: 0, stdout: 'end\n' });
    }, 30_000);
  });

  describe('passes its output on while it runs', () => {
    /** What the live view gets, and what the agent gets. */
    const stream = async (text: string) => {
      let live = '';
      const result = await laneCommand(lane, session, text, { onChunk: ({ stream: from, chunk }) => { if (from === 'stdout') live += chunk; } });
      return { live, result };
    };
    it('and nothing that came after its end', async () => {
      session.edit = (text) => (text.includes('tail -c 65536') ? `sleep 0.5; ${text}` : text);
      const { live, result } = await stream('echo REAL-OUTPUT; (sleep 0.2; echo from-background) & true');
      expect(live).toBe('REAL-OUTPUT\n');
      expect(result.stdout).toBe('REAL-OUTPUT\n');
    }, 30_000);

    it('all of it, also what comes between two looks at its files', async () => {
      // The look takes long after the sizes.
      session.edit = (text) => (text.startsWith('awk') ? `stat() { command stat "$@"; sleep 0.75; }; ${text}` : text);
      const { live, result } = await stream('echo first; sleep 0.8; echo LAST-LINE');
      expect(result.stdout).toBe('first\nLAST-LINE\n');
      expect(live).toBe('first\nLAST-LINE\n');
    }, 30_000);

    it('and says how much it left out', async () => {
      const { live, result } = await stream('seq 1 100000; sleep 0.5; echo end');
      expect(live).toMatch(/^\[523359 bytes left out\]\n/);
      expect(live).toMatch(/99999\n100000\nend\n$/);
      expect(result).toMatchObject({ truncated: true });
      const all = await stream('seq 1 100000');
      expect(all.live).toMatch(/^\[523359 bytes left out\]\n/);
      expect(all.live).toMatch(/99999\n100000\n$/);
    }, 30_000);

    it('with every character whole', async () => {
      const { live, result } = await stream(String.raw`printf 'caf\303'; sleep 1; printf '\251 \360\237'; sleep 1; printf '\230\200'; sleep 1.5; printf '!\357\277\275'; sleep 0.5; echo`);
      expect(live).toBe('café 😀!\uFFFD\n');
      expect(result.stdout).toBe('café 😀!\uFFFD\n');
      const cut = await stream(`printf 'x'; for i in $(seq 1 40000); do printf 'é'; done`);
      expect(cut.result.stdout).toMatch(/^é+$/);
      expect(cut.live.replace(/^x?é*\n?\[\d+ bytes left out\]\n/, '')).toMatch(/^x?é+$/);
    }, 30_000);
  });

  it('that ends as usual costs one start, its looks, one read and one removal', async () => {
    expect(await command('echo hi; exit 3')).toMatchObject({ exitCode: 3, stdout: 'hi\n' });
    const other = session.commands.filter((text) => !text.startsWith('awk'));
    expect(other).toHaveLength(3);
    expect(other.some((text) => text.includes('redbtn-jobs'))).toBe(false);
  });
});

describe('a launch whose answer is lost', () => {
  it.each([['/bin/sh'], ['/bin/bash']])('is ended with everything it started (%s)', async (shell) => {
    session.shell = shell;
    lose(isLaunch, 1, true);
    const exec = vi.mocked(session.exec).getMockImplementation()!;
    vi.mocked(session.exec).mockImplementation(async (text, options) => {
      if (!isLaunch(text)) await pidsIn(`${dir}/pids`, 8);
      return exec(text, options);
    });
    expect(await command(everywhere())).toMatchObject({ success: false, isError: true });
    gone(await pidsIn(`${dir}/pids`, 8));
    expect(readdirSync('/tmp').some((file) => launches().some((text) => file === folderOf(text).slice(5)))).toBe(false);
  }, 30_000);
});

describe('when the agent has finished', () => {
  it('a command it no longer waits for ends with everything it started, also after a lost answer', async () => {
    const answer = command(everywhere());
    const pids = await pidsIn(`${dir}/pids`, 8);
    lose(isEnd, 1);
    await endLaneJobs(lane, run, true);
    gone(pids);
    expect(await answer).toMatchObject({ success: false });
  }, 30_000);

  // `run()` answers a cancel at once and closes the lane. Its step releases the workspace after that.
  it('and its run was stopped before: its container is still its own', async () => {
    vi.stubEnv('LANE_COMMAND_SILENT_MS', '700');
    await call(sshRunAsync, { command: everywhere() });
    expect(await command(everywhere())).toMatchObject({ isRunning: true });
    const pids = await pidsIn(`${dir}/pids`, 16);
    lane.close();
    await endLaneJobs(lane, run, true);
    gone(pids);
  }, 30_000);

  it('and a job was only being started when the run was cancelled: all of it ends', async () => {
    const exec = session.exec.bind(session);
    vi.spyOn(session, 'exec').mockImplementation(async (text, options) => {
      const reply = await exec(text, options);
      if (text.includes('redbtn-start')) {
        await pidsIn(`${dir}/pids`, 8);
        runControlRegistry.cancel(run.runId, 'cancelled by a person');
        lane.close();
      }
      return reply;
    });
    expect(await call(sshRunAsync, { command: everywhere() })).toMatchObject({ code: 'RUN_CANCELLED', gone: true });
    gone(await pidsIn(`${dir}/pids`, 8));
  }, 30_000);
});

it('the machine of these tests is what it says: without init an orphan stays as a zombie', async () => {
  session.init = false;
  const { stdout } = await session.exec('nohup setsid true >/dev/null 2>&1 & echo $!');
  await until(() => processState(Number(stdout))?.state === 'Z');
  await wait(200);
  expect(processState(Number(stdout))?.state).toBe('Z');
});
