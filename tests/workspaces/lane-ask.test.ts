/**
 * A lane has no time limit: about a quiet command the agent is asked, and the
 * command goes on. Real processes, the tools as they are, and a clock that is
 * moved; only Mongo, Redis and the way to the machine are stand-ins.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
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
import sshJobs from '../../src/lib/tools/native/ssh-jobs';
import { adoptRunJobs, jobsHashKey } from '../../src/lib/tools/native/_job-store';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { startRunToolBridge } from '../../src/lib/mcp/run-bridge';
import { endJobsOnCancel, endLaneJobs } from '../../src/lib/run/background-jobs';
import { CHECK_IN, CHECK_IN_GRACE_MS, Lane, LANE_IDLE_MS } from '../../src/lib/run/lane';
import { runControlRegistry, type RunControlContext } from '../../src/lib/run/RunControlRegistry';
import { __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import { loadAndResolveEnvironment } from '../../src/lib/environments/loadAndResolveEnvironment';
import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import { alive, Cleanup, context, ENV, LocalSession, makeRedis, pidsIn, until } from '../tools/_job-world';

const MINUTE = 60_000;
const environmentId = ENV.environmentId;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = Record<string, any>;
let redis: ReturnType<typeof makeRedis>;
let session: LocalSession;
let cleanup: Cleanup;
let dir: string;
let lane: Lane;
let run: RunControlContext;
let runs = 0;
let ahead: number;
let jump: { ms: number; looks: number; done: () => void } | undefined;

/**
 * Moves the clock between two looks at a command: the first still sees what it
 * did until now, the second comes after the move.
 */
const later = (ms: number) => new Promise<void>((done) => { jump = { ms, looks: 2, done }; });
const isLook = (command: string) => command.startsWith('awk');

async function call(tool: typeof sshTail, args: Answer = {}, runId = run.runId): Promise<Answer> {
  const reply = await tool.handler({ environmentId, ...args }, context(runId));
  return { ...JSON.parse(reply.content[0].text), isError: reply.isError === true };
}
/** An agent's turn: `work` is what it does. `cut`: its turn was ended to ask it. */
function agent<T>(work: () => Promise<T>) {
  const turn = { cut: 0, done: undefined as unknown as Promise<T> };
  turn.done = lane.agent(undefined, (signal) => {
    signal.addEventListener('abort', () => { turn.cut++; });
    return work();
  });
  return turn;
}
/** Waits for something elsewhere, without any use of the processor, until `finish`. */
const waits = (name = 'a') => {
  execFileSync('mkfifo', [`${dir}/${name}.go`]);
  return `echo begin ${name}; echo $$ > ${dir}/${name}.pid; cat ${dir}/${name}.go; echo end ${name}; exit 3`;
};
const finish = (name = 'a') => writeFileSync(`${dir}/${name}.go`, 'built\n');
const pidOf = async (name = 'a') => {
  const [pid] = await pidsIn(`${dir}/${name}.pid`, 1);
  cleanup.pids.add(pid);
  return pid;
};
/** Starts a command, and is asked about it once its quiet time is over. */
async function asked(command: string, name = 'a'): Promise<Answer> {
  const answer = call(runCommand, { command });
  await pidOf(name);
  await later(LANE_IDLE_MS);
  return answer;
}

beforeEach(() => {
  redis = makeRedis();
  __setRedisClientForTests(redis);
  cleanup = new Cleanup();
  dir = mkdtempSync('/tmp/lane-ask-');
  session = new LocalSession('own');
  session.edit = (command) => {
    if (jump && isLook(command) && --jump.looks === 0) {
      ahead += jump.ms;
      jump.done();
      jump = undefined;
    }
    return command;
  };
  ahead = 0;
  const { now } = Date;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(loadAndResolveEnvironment).mockImplementation(async () => ({ env: ENV, sshKey: '' }));
  vi.mocked(environmentManager.acquire).mockImplementation(async () => session as never);
  run = runControlRegistry.register(`run_ask_${++runs}`, 'worker', {
    identity: { userId: 'user-1' },
    capabilityProfile: { name: 'lane-ask', capabilities: [{ resource: 'exec', actions: ['execute'], selector: environmentId }] },
  });
  lane = new Lane(run.runId);
  endJobsOnCancel(run);
});
afterEach(async () => {
  await lane.endCommands();
  lane.close();
  runControlRegistry.unregister(run.runId);
  vi.restoreAllMocks();
  // The whole group: what the command's shell has started is in it.
  for (const { meta } of run.backgroundJobs?.values() ?? []) try { process.kill(-meta.pid!, 'SIGKILL'); } catch { /* gone */ }
  cleanup.run();
  rmSync(dir, { recursive: true, force: true });
  __setRedisClientForTests(null);
});

describe('a quiet command of a lane', () => {
  it('comes back as an ordinary answer after 45 minutes, goes on, and can be waited for, over and over', async () => {
    const turn = agent(async () => {
      const first = await asked(waits());
      const pid = await pidOf();
      const { jobId } = first;
      expect(first).toMatchObject({ success: true, isRunning: true, isError: false, stdout: 'begin a\n', stderr: '' });
      expect(first).not.toHaveProperty('exitCode');
      expect(first.message).toBe(
        'This command is still running. It was not ended. '
        + `It began 45 minutes ago (${first.startedAt}). `
        + 'It has been quiet for 45 minutes: no output and no use of the processor. '
        + 'Its last output is in stdout and stderr. You decide what happens now. '
        + `To go on waiting: ssh_tail with jobId "${jobId}" and follow true. It answers when the command has ended, or asks you again after another quiet time like this one, as often as you want. `
        + `To look at its output: ssh_tail with jobId "${jobId}". `
        + `To end it: ssh_kill with jobId "${jobId}". `
        + 'Do not start it a second time while it runs. When you finish your work, it is ended.');
      expect(alive(pid)).toBe(true);
      expect((await call(sshJobs)).jobs).toMatchObject([{ jobId, isRunning: true, status: 'running' }]);
      expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true, stdout: 'begin a\n' });

      for (const quiet of ['90 minutes', '135 minutes', '3 hours']) {
        const again = call(sshTail, { jobId, follow: true });
        await until(() => lane.commands.get(jobId)!.waited);
        redis.data.clear(); // the record lasts for 24 h
        await later(LANE_IDLE_MS);
        const answer = await again;
        expect(answer).toMatchObject({ success: true, isRunning: true, isError: false });
        expect(answer.message).toContain(`It has been quiet for ${quiet}:`);
        expect(alive(pid)).toBe(true);
      }

      const last = call(sshTail, { jobId, follow: true });
      await until(() => lane.commands.get(jobId)!.waited);
      finish();
      const end = await last;
      expect(end).toMatchObject({ isRunning: false, status: 'exited', exitCode: 3, stdout: 'begin a\nbuilt\nend a\n' });
      expect(end).not.toHaveProperty('message');
      expect(lane.commands.size).toBe(0);
      return 'done';
    });
    expect(await turn.done).toBe('done');
    expect(turn.cut).toBe(0);
  }, 60_000);

  it('any sign of life counts, and the quiet time begins again', async () => {
    const turn = agent(async () => {
      execFileSync('mkfifo', [`${dir}/word`]);
      const answer = call(runCommand, { command: `echo $$ > ${dir}/a.pid; cat ${dir}/word; sleep 900` });
      await pidOf();
      await later(40 * MINUTE);
      writeFileSync(`${dir}/word`, 'a word\n');
      await vi.waitFor(() => expect([...lane.commands.values()][0].lastSign).toBeGreaterThan(Date.now() - MINUTE), 15_000);
      await later(44 * MINUTE);
      expect([...lane.commands.values()][0].waited).toBe(true);
      await later(MINUTE);
      return answer;
    });
    expect((await turn.done).message).toMatch(/It began 85 minutes ago .* quiet for 45 minutes:/);
  }, 60_000);

  it('is ended with ssh_kill when the agent wants that', async () => {
    await agent(async () => {
      const { jobId } = await asked(waits());
      const pid = await pidOf();
      expect(await call(sshKill, { jobId })).toMatchObject({ success: true, gone: true, exitCode: 143 });
      expect(alive(pid)).toBe(false);
      expect(lane.expired()).toBe(false); // looks at it
      await until(() => lane.commands.size === 0);
    }).done;
  }, 60_000);

  it('one that uses the processor without output is asked about after 4 hours, not before', async () => {
    const turn = agent(async () => {
      const answer = call(runCommand, { command: `echo begin; echo $$ > ${dir}/a.pid; while :; do :; done` });
      const pid = await pidOf();
      await later(239 * MINUTE);
      expect([...lane.commands.values()][0].waited).toBe(true);
      await later(MINUTE);
      const { message, isRunning, jobId } = await answer;
      expect(isRunning).toBe(true);
      expect(message).toContain('It uses the processor, but has written no output for 4 hours.');
      expect(alive(pid)).toBe(true);
      await call(sshKill, { jobId });
    });
    await turn.done;
    expect(turn.cut).toBe(0);
  }, 60_000);

  it('says so when the machine does not answer, and gives the turn back all the same', async () => {
    const { edit } = session;
    await agent(async () => {
      const answer = call(runCommand, { command: waits() });
      await pidOf();
      session.edit = (command) => (isLook(command) || command.startsWith('tail') ? `${edit(command) && ''}exit 1` : command);
      await later(LANE_IDLE_MS);
      expect(await answer).toMatchObject({
        isError: false, stdout: '',
        message: expect.stringMatching(/^The machine has not answered for 45 minutes, so it is not known whether this command still runs\. It was not ended\./),
      });
    }).done;
  }, 60_000);

  it('does not say that a command is quiet when the machine has not answered', async () => {
    const { edit } = session;
    await agent(async () => {
      const answer = call(runCommand, { command: `echo $$ > ${dir}/a.pid; while :; do echo word; sleep 0.2; done` });
      await pidOf();
      session.edit = (command) => (isLook(command) || command.startsWith('tail') ? `${edit(command) && ''}exit 1` : command);
      await later(46 * MINUTE);
      const { message } = await answer;
      expect(message).toMatch(/^The machine has not answered for 46 minutes, so it is not known whether this command still runs\. It was not ended\. It began 46 minutes ago \([^)]*\)\. Its last output could not be read\. You decide/);
      expect(message).not.toMatch(/quiet for|processor|has written no output/);
    }).done;
  }, 60_000);

  it('a graph step of its own has nobody to ask: the command is waited for', async () => {
    const answer = call(runCommand, { command: waits() });
    await pidOf();
    for (let day = 0; day < 2; day++) {
      await later(24 * 60 * MINUTE);
      const [command] = lane.commands.values();
      await until(() => Date.now() - command.lastSeen < MINUTE);
      expect(lane.expired()).toBe(false);
    }
    finish();
    expect(await answer).toMatchObject({ exitCode: 3, stdout: 'begin a\nbuilt\nend a\n' });
  }, 60_000);

  it('a command line agent gets the same answer through its tool bridge', async () => {
    // The registry loads its tools with `require`, which knows no TypeScript here.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Nothing is blocked, and every call can be written down (`exec-guard.ts`).
    __setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 } as never);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    const tools = { run_command: runCommand, ssh_tail: sshTail, ssh_kill: sshKill };
    for (const [name, tool] of Object.entries(tools)) getNativeRegistry().register(name, tool);
    const bridge = await startRunToolBridge({
      state: { runId: run.runId, userId: 'user-1', authToken: 'test', data: { environmentId } }, runId: run.runId, neuronStepId: 'step', environmentId, dir,
      workingDir: dir, // the default, /workspace, exists only in a lane
      publisher: null, abortSignal: null, resolvedTools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })),
    });
    const socket = net.connect(bridge.socketPath);
    let lines = '';
    socket.on('data', (data) => { lines += data; });
    const ask = async (id: number, name: string, args: Answer) => {
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { progressToken: `call ${id}` } } })}\n`);
      await vi.waitFor(() => expect(lines).toContain(`"id":${id}`), 15_000);
      const reply = lines.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.id === id);
      return { ...JSON.parse(reply.result.content[0].text), isError: reply.result.isError === true };
    };
    try {
      socket.write(`${JSON.stringify({ redbtn: 'auth', nonce: bridge.nonce })}\n`);
      const every = vi.spyOn(globalThis, 'setInterval');
      const over = vi.spyOn(globalThis, 'clearInterval');
      const turn = agent(async () => {
        const first = ask(1, 'run_command', { command: waits() });
        const pid = await pidOf();
        // Without a word Claude Code gives a call up after 30 minutes.
        const beat = every.mock.calls.findIndex(([, ms]) => ms === 25_000);
        (every.mock.calls[beat][0] as () => void)();
        await vi.waitFor(() => expect(lines).toContain('{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"call 1","progress":1}}'));
        await later(LANE_IDLE_MS);
        const { jobId, message, isError } = await first;
        expect(over).toHaveBeenCalledWith(every.mock.results[beat].value);
        expect(isError).toBe(false);
        expect(message).toMatch(/^This command is still running\. It was not ended\./);
        const again = ask(2, 'ssh_tail', { jobId, follow: true });
        await later(LANE_IDLE_MS);
        expect(await again).toMatchObject({ isRunning: true, isError: false, message: expect.stringContaining('90 minutes') });
        expect(alive(pid)).toBe(true);
        expect(await ask(3, 'ssh_kill', { jobId })).toMatchObject({ gone: true });
      });
      await turn.done;
      expect(turn.cut).toBe(0);
    } finally {
      socket.destroy();
      await bridge.close();
      __setRedisForTest(null);
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

describe('a quiet command with a lot of output', () => {
  const LINES = `for i in $(seq 60); do head -c 2000 /dev/zero | tr '\\0' y; echo; done`;
  const PROGRESS = `for i in $(seq 4000); do printf 'Downloading part %05d of 04000\\r' $i; done; echo 'ERROR: the disk is on fire'`;

  it.each([
    ['long lines', LINES, /^y*\n(y{2000}\n){14,}$/],
    ['a progress bar in one line', PROGRESS, /part 04000 of 04000\rERROR: the disk is on fire\n$/],
  ])('%s: the agent gets the end of it when it is asked, and its result afterwards', async (_, output, end) => {
    await agent(async () => {
      const first = await asked(`${output}; { ${output}; } >&2; ${waits()}`);
      expect(first).toMatchObject({ isRunning: true, truncated: true, message: expect.stringContaining('Its last output is in stdout and stderr.') });
      expect(first.stdout).toMatch(/begin a\n$/);
      expect(first.stdout.replace(/begin a\n$/, '')).toMatch(end);
      expect(first.stderr).toMatch(end);

      const { jobId } = first;
      for (const lines of [undefined, 10_000]) {
        const look = await call(sshTail, { jobId, lines });
        expect(look).toMatchObject({ isRunning: true, status: 'running', truncated: true });
        expect(look.stdout).toMatch(/begin a\n$/);
        expect(look.stderr).toMatch(end);
      }
      finish();
      const last = await call(sshTail, { jobId, follow: true });
      expect(last).toMatchObject({ success: true, isRunning: false, status: 'exited', exitCode: 3, truncated: true });
      expect(last.stdout).toMatch(/begin a\nbuilt\nend a\n$/);
      const short = await call(sshTail, { jobId, lines: 2 });
      expect(short).toMatchObject({ exitCode: 3, stdout: 'built\nend a\n' });
      expect(short.truncated).toBe(output === PROGRESS ? true : undefined); // its errors are one long line
    }).done;
  }, 60_000);
});

describe('whose job it is', () => {
  const others: string[] = [];
  /** Another run on the same machine, as `run()` registers it. */
  const otherRun = () => {
    const other = runControlRegistry.register(`run_owner_${++runs}`, 'worker', { identity: { userId: 'user-1' } });
    endJobsOnCancel(other);
    others.push(other.runId);
    return other;
  };
  /** Also in its record, which comes last. */
  const ended = (jobId: string, pid: number) =>
    until(() => !alive(pid) && !!redis.data.get(jobsHashKey(environmentId))?.get(jobId)?.includes('"killed"'), 15_000);
  afterEach(() => others.splice(0).forEach((id) => runControlRegistry.unregister(id)));

  it.each([
    ['that is cancelled', async () => { runControlRegistry.cancel(run.runId, 'cancelled by a person'); }],
    ['that finishes, and its workspace goes', () => endLaneJobs(lane, run, true)],
  ])('looked at, followed and asked about by a run %s, it is still the job of the run that started it', async (_, end) => {
    const owner = otherRun();
    const { jobId } = await call(sshRunAsync, { command: waits() }, owner.runId);
    const pid = await pidOf();
    await agent(async () => {
      expect((await call(sshJobs)).jobs).toMatchObject([{ jobId, isRunning: true }]);
      expect(await call(sshTail, { jobId })).toMatchObject({ isRunning: true });
      const answer = call(sshTail, { jobId, follow: true });
      await later(LANE_IDLE_MS);
      expect((await answer).message).toMatch(/^This command is still running/);
    }).done;
    await end();
    await new Promise((done) => setTimeout(done, 1_000));
    expect(alive(pid)).toBe(true);
    // Its own run still ends it.
    runControlRegistry.cancel(owner.runId, 'cancelled by a person');
    await ended(jobId, pid);
  }, 60_000);

  it('a command that was handed back to another run is not said to end with this one', async () => {
    const owner = otherRun();
    const ownerLane = new Lane(owner.runId);
    try {
      const answer = ownerLane.agent(undefined, () => call(runCommand, { command: waits() }, owner.runId));
      const pid = await pidOf();
      await later(LANE_IDLE_MS);
      const { jobId, message } = await answer;
      expect(message).toMatch(/When you finish your work, it is ended\.$/);
      await agent(async () => {
        const followed = call(sshTail, { jobId, follow: true });
        await later(LANE_IDLE_MS);
        expect((await followed).message).toMatch(/Do not start it a second time while it runs\.$/);
      }).done;
      await endLaneJobs(lane, run, true);
      expect(alive(pid)).toBe(true);
      await endLaneJobs(ownerLane, owner, false);
      expect(alive(pid)).toBe(false);
    } finally {
      ownerLane.close();
    }
  }, 60_000);

  it('a run that continues another has its jobs, and keeps them when it is asked about one', async () => {
    const { jobId } = await call(sshRunAsync, { command: waits() }, 'run_before'); // on another worker
    const pid = await pidOf();
    await adoptRunJobs('run_before', run.runId);
    await agent(async () => {
      const answer = call(sshTail, { jobId, follow: true });
      await until(() => !!lane.commands.get(jobId)?.waited);
      redis.data.clear(); // the records last for 24 h
      await later(LANE_IDLE_MS);
      expect(await answer).toMatchObject({ isRunning: true });
    }).done;
    runControlRegistry.cancel(run.runId, 'cancelled by a person');
    await ended(jobId, pid);
  }, 60_000);
});

describe('the check-in', () => {
  /** The engine looks every 30 s; here every 5 minutes. */
  const pass = async (minutes: number) => {
    for (; minutes > 0; minutes -= 5) {
      ahead += 5 * MINUTE;
      expect(lane.expired()).toBe(false);
      const [command] = lane.commands.values();
      await until(() => Date.now() - command.lastSeen < MINUTE);
    }
  };

  it('asks a silent agent beside a command that never ends, each time anew, and leaves the command alone', async () => {
    let turns = 0, jobId = '';
    let next!: () => void;
    const silent = (signal: AbortSignal) => new Promise<void>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error(String(signal.reason))), { once: true }));
    const handedBack = () => until(() => !!jobId && ![...lane.commands.values()][0].waited);
    const turn = lane.agent(undefined, async (signal, checkIn) => {
      expect(checkIn).toBe(turns++ > 0);
      if (turns === 1) ({ jobId } = await asked(waits()));
      if (turns === 2) {
        // It answers, and waits on: now the call asks, not the check-in.
        const answer = call(sshTail, { jobId, follow: true });
        await until(() => lane.commands.get(jobId)!.waited);
        await later(40 * MINUTE);
        expect(lane.expired()).toBe(false);
        await later(5 * MINUTE);
        expect(await answer).toMatchObject({ isRunning: true });
        next();
      }
      if (turns === 3) return new Promise<void>((done) => { next = done; }); // it does not even answer the question
      await silent(signal);
    });
    const pid = await pidOf();
    await until(() => ahead > 0);
    await handedBack();
    expect(lane.expired()).toBe(false); // it has only just got its answer
    await pass(40);
    expect(turns).toBe(1);
    const waitedAgain = new Promise<void>((done) => { next = done; });
    await pass(5); // asks
    await until(() => turns === 2);
    expect(alive(pid)).toBe(true);

    await waitedAgain;
    expect(lane.expired()).toBe(false);
    await pass(40);
    expect(turns).toBe(2);
    await pass(5); // asks again
    await until(() => turns === 3);
    expect(alive(pid)).toBe(true);
    ahead += CHECK_IN_GRACE_MS;
    expect(lane.expired()).toBe(true); // no answer to that either: stuck, as ever
    expect(alive(pid)).toBe(true);
    next();
    await turn;
    expect(CHECK_IN).toMatch(/^Are you still working\?/);
  }, 60_000);

  it('a command that was handed back and has ended is forgotten', async () => {
    await agent(async () => {
      await asked(waits());
      const pid = await pidOf();
      finish();
      await until(() => !alive(pid));
      expect(lane.expired()).toBe(false);
      await until(() => lane.commands.size === 0);
    }).done;
  }, 60_000);

  it('is not held up by a machine that is gone while a graph step waits, with nobody to ask', async () => {
    const { edit } = session;
    const answer = call(runCommand, { command: waits() });
    await pidOf();
    await later(24 * 60 * MINUTE);
    session.edit = (command) => (isLook(command) ? 'exit 1' : edit(command));
    lane.activity();
    ahead += LANE_IDLE_MS + MINUTE;
    expect(lane.expired()).toBe(false);
    ahead += CHECK_IN_GRACE_MS;
    expect(lane.expired()).toBe(true);
    await lane.endCommands();
    session.edit = edit;
    expect(await answer).toMatchObject({ success: false });
  }, 60_000);

  it('is not held up by a machine that is gone', async () => {
    const asks: boolean[] = [];
    await lane.agent(undefined, async (_, checkIn) => {
      asks.push(checkIn);
      if (checkIn) return;
      await asked(waits());
      vi.spyOn(session, 'exec').mockRejectedValue(new Error('offline'));
      lane.activity();
      ahead += LANE_IDLE_MS - MINUTE;
      expect(lane.expired()).toBe(false);
      ahead += MINUTE;
      expect(lane.expired()).toBe(false); // asks
    });
    expect(asks).toEqual([false, true]);
  }, 60_000);
});

describe('what is left ends', () => {
  it('with a cancel by a person: waited for, followed, or handed back', async () => {
    const turn = agent(async () => {
      await asked(waits('back'), 'back');
      const { jobId } = await asked(waits('followed'), 'followed');
      const calls = [call(sshTail, { jobId, follow: true }), call(runCommand, { command: waits('waited') })];
      const pids = [await pidOf('back'), await pidOf('followed'), await pidOf('waited')];
      await until(() => lane.commands.get(jobId)!.waited);
      expect(pids.every(alive)).toBe(true);
      runControlRegistry.cancel(run.runId, 'cancelled by a person');
      expect(await Promise.all(calls)).toMatchObject([{ code: 'KILLED_BY_INTERRUPT' }, { code: 'KILLED_BY_INTERRUPT' }]);
      await until(() => !pids.some(alive), 15_000);
    });
    await turn.done;
  }, 60_000);

  it.each([
    ['its workspace is released: all of it', true, false, { back: false, job: false, outlives: true }],
    ['its workspace is released after a steer: not the jobs of the run that goes on', true, true, { back: false, job: true, outlives: true }],
    ['its machine stays: its commands only', false, false, { back: false, job: true, outlives: true }],
  ])('when the agent has finished and %s', async (_, released, steered, left) => {
    let outlives = 0;
    let givenUp!: Promise<Answer>;
    await agent(async () => {
      await asked(waits('back'), 'back');
      await call(sshRunAsync, { command: waits('job') });
      outlives = (await call(sshRunAsync, { command: waits('outlives'), outliveRun: true })).pid;
      // Its command line agent waits for the answer no more.
      givenUp = call(runCommand, { command: waits('given-up') });
      await pidOf('given-up');
    }).done;
    const pids = { back: await pidOf('back'), job: await pidOf('job'), outlives: await pidOf('outlives') };
    if (steered) runControlRegistry.cancel(run.runId, 'steered', { keepJobs: true });
    await endLaneJobs(lane, run, released);
    expect(Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, alive(pid)]))).toEqual(left);
    expect(alive(await pidOf('given-up'))).toBe(false);
    expect(await givenUp).toMatchObject({ success: false });
    process.kill(-outlives, 'SIGKILL');
  }, 60_000);
});
