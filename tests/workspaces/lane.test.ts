import { describe, expect, it, vi, afterEach } from 'vitest';
import { exec } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { Lane, LANE_IDLE_MS, CHECK_IN_GRACE_MS } from '../../src/lib/run/lane';
import { laneCommand, observeCommand, laneCommandSilentMs } from '../../src/lib/workspaces/lane-command';
import { alive as isAlive, Cleanup, LocalSession, wait } from '../tools/_job-world';

/** Only an agent can be asked. */
const atWork = <T>(lane: Lane, work: () => Promise<T>) => lane.agent(undefined, work);
/** Nobody ends a command that was handed back but the agent. */
const end = ({ pid, jobId }: { pid: number; jobId: string }) =>
  promisify(exec)(`kill -s KILL -- -${pid}; rm -rf $(dirname $(readlink /tmp/${jobId}_out)) /tmp/${jobId}_*`, { shell: '/bin/bash' });

describe('lane activity', () => {
  afterEach(() => vi.useRealTimers());

  it('does not stop a 20-minute command and asks once before stopping a silent one', async () => {
    vi.useFakeTimers();
    const lane = new Lane('run_20');
    const seen: boolean[] = [];
    const parent = new AbortController();
    const task = lane.agent(parent.signal, (signal, checkIn) => {
      seen.push(checkIn);
      return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(lane.expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(LANE_IDLE_MS - 20 * 60_000);
    expect(lane.expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual([false, true]);
    expect(lane.expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(CHECK_IN_GRACE_MS);
    expect(lane.expired()).toBe(true);
    expect(seen).toEqual([false, true]);
    parent.abort();
    await task;
    lane.close();
  });

  it('uses increasing cpu or stdout/stderr bytes, never PID presence', () => {
    vi.useFakeTimers();
    const lane = new Lane('run_cpu');
    const sample = observeCommand(lane);
    for (const counters of ['10 0 0','20 0 0','20 12 0','20 12 1']) {
      vi.advanceTimersByTime(LANE_IDLE_MS - 1000);
      sample(counters);
      vi.advanceTimersByTime(2000);
      expect(lane.expired()).toBe(false);
    }
    vi.advanceTimersByTime(LANE_IDLE_MS);
    sample('20 12 1');
    expect(lane.expired()).toBe(false);
    vi.advanceTimersByTime(CHECK_IN_GRACE_MS);
    expect(lane.expired()).toBe(true);
    lane.activity();
    expect(lane.expired()).toBe(false);
    lane.close();
  });

  it('joins release when the watchdog wins the abort race', async () => {
    const lane = new Lane('cancel');
    const release = vi.fn(async () => {});
    const finallyRelease = lane.onExit(release);
    await Promise.all([lane.finish(), finallyRelease(), lane.finish()]);
    expect(release).toHaveBeenCalledTimes(1);
    lane.close();
  });

  it('sees a busy child without output, tolerates a lost sample and forwards output once', async () => {
    const lane = new Lane('busy');
    const samples: number[] = [];
    const chunks: string[] = [];
    let launches = 0;
    let dropped = false;
    try {
      const result = await laneCommand(lane, {
        exec: async command => {
          if (command.includes('nohup setsid')) launches++;
          if (command.startsWith('awk') && !dropped) {
            dropped = true;
            throw new Error('missing reply');
          }
          const { stdout, stderr } = await promisify(exec)(command, { shell: '/bin/bash' });
          if (command.startsWith('awk')) samples.push(Number(stdout.split(/\s/)[0]));
          return { stdout, stderr, exitCode: 0, durationMs: 0, truncated: false };
        },
      }, "node -e 'const until = Date.now()+1400; while (Date.now()<until) {}'; echo done", {
        onChunk: chunk => chunks.push(chunk.chunk),
      });
      expect(launches).toBe(1);
      expect(samples.some(value => value > 0)).toBe(true);
      expect(result.stdout).toBe('done\n');
      expect(chunks.join('')).toBe(result.stdout);
    } finally {
      lane.close();
    }
  });

  it('runs and samples an actual Linux command', async () => {
    const lane = new Lane('linux');
    const result = await laneCommand(lane, {
      exec: async command => {
        const {stdout, stderr} = await promisify(exec)(command, { shell: '/bin/bash' });
        return { stdout, stderr, exitCode: 0, durationMs: 0, truncated: false };
      },
    }, "echo 'it works'; echo check >&2; exit 12", {});
    expect(result).toMatchObject({ stdout: 'it works\n', stderr: 'check\n', exitCode: 12 });
    lane.close();
  });
  it('asks about a command that only burns processor time without output, and does not end it', async () => {
    const before = process.env.LANE_COMMAND_SILENT_MS;
    process.env.LANE_COMMAND_SILENT_MS = '3000';
    try {
      expect(laneCommandSilentMs({})).toBe(4 * 60 * 60_000);
      const lane = new Lane('silent');
      const run = (command: string) => laneCommand(lane, {
        exec: async (cmd: string) => {
          const { stdout, stderr } = await promisify(exec)(cmd, { shell: '/bin/bash' });
          return { stdout, stderr, exitCode: 0, durationMs: 0, truncated: false };
        },
      }, command, {});
      const tag = 'lanesilent' + Date.now();
      const busy = await atWork(lane, () => run(`exec -a ${tag} bash -c 'echo start; while :; do :; done'`));
      expect(busy).toMatchObject({ exitCode: null, stdout: 'start\n', stderr: '' });
      expect(busy.running!.question(true)).toMatch(/still running.* uses the processor, but has written no output for \d+ seconds/);
      expect(await alive(tag)).toBe(true);
      await end(busy.running!);
      // Output keeps a long busy command going past the same window.
      const talking = await atWork(lane, () => run(`for i in 1 2 3 4 5 6; do echo $i; t=$((SECONDS+1)); while [ $SECONDS -lt $t ]; do :; done; done`));
      expect(talking).toMatchObject({ exitCode: 0, stdout: '1\n2\n3\n4\n5\n6\n' });
      lane.close();
    } finally {
      if (before === undefined) delete process.env.LANE_COMMAND_SILENT_MS;
      else process.env.LANE_COMMAND_SILENT_MS = before;
    }
  }, 60_000);
});

const isLaunch = (command: string) => command.includes('nohup setsid');
const folderOf = (command: string) => /\/tmp\/lane_[0-9a-f]{32}/.exec(command)![0];
/** What an end leaves behind so that a launch still on its way starts nothing. */
const cancelOf = (command: string) => `/tmp/job_${folderOf(command).slice(10, 22)}_cancel`;
/** A process has this in its arguments. A zombie has none. */
const alive = async (tag: string) =>
  Number((await promisify(exec)(`pgrep -f '[${tag[0]}]${tag.slice(1)}' | wc -l`, { shell: '/bin/bash' })).stdout) > 0;

// LocalSession runs commands with /bin/sh, as the connector does.
describe('a command of a lane while the machine is busy with another one', () => {
  const lane = new Lane('busy-machine');
  const folder = (session: LocalSession) => folderOf(session.commands.find(isLaunch)!);
  const tagged = (tag: string, body: string) => `exec -a ${tag} bash -c '${body}'`;
  /** Another command of the same session, over after `seconds`. Everything not `alongside` stands behind it. */
  const occupy = (session: LocalSession, seconds: number) => {
    const other = { over: false, done: Promise.resolve() };
    other.done = session.exec(`sleep ${seconds}`).then(() => { other.over = true; });
    return other;
  };

  it('is cancelled at once', async () => {
    const session = new LocalSession('own');
    const stop = new AbortController();
    const tag = 'lanecancel' + Date.now();
    const chunks: string[] = [];
    const task = laneCommand(lane, session, tagged(tag, 'echo started; while :; do sleep 1; done'), {
      abortSignal: stop.signal, onChunk: ({ chunk }) => chunks.push(chunk),
    }).catch((error: Error) => error);
    await vi.waitFor(() => expect(session.commands.some(isLaunch)).toBe(true));
    const other = occupy(session, 6);
    // Its output comes too, not only its end.
    await vi.waitFor(() => expect(chunks.join('')).toBe('started\n'), 4_000);
    stop.abort('run cancelled');
    expect(await task).toBeInstanceOf(Error);
    expect(other.over).toBe(false);
    expect(await alive(tag)).toBe(false);
    expect(existsSync(folder(session))).toBe(false);
    await other.done;
  }, 20_000);

  it('gives its result, and is asked about for its silence, without waiting', async () => {
    const session = new LocalSession('own');
    const before = process.env.LANE_COMMAND_SILENT_MS;
    process.env.LANE_COMMAND_SILENT_MS = '1500';
    try {
      const ended = atWork(lane, () => laneCommand(lane, session, 'sleep 0.5; echo fine', {}));
      const tag = 'lanequiet' + Date.now();
      const silent = atWork(lane, () => laneCommand(lane, session, tagged(tag, 'echo start; while :; do sleep 1; done'), {}));
      await vi.waitFor(() => expect(session.commands.filter(isLaunch)).toHaveLength(2));
      const other = occupy(session, 8);
      expect(await ended).toMatchObject({ exitCode: 0, stdout: 'fine\n' });
      const asked = await silent;
      expect(asked).toMatchObject({ exitCode: null, stdout: 'start\n' });
      expect(await alive(tag)).toBe(true);
      expect(other.over).toBe(false);
      await end(asked.running!);
      await other.done;
    } finally {
      if (before === undefined) delete process.env.LANE_COMMAND_SILENT_MS;
      else process.env.LANE_COMMAND_SILENT_MS = before;
    }
  }, 20_000);

  it('is cancelled before its turn has come, and then never starts', async () => {
    // A connector that knows no cancel runs what it was given, however late.
    const session = new LocalSession('shared');
    const stop = new AbortController();
    const mark = `/tmp/lanelate${Date.now()}`;
    const other = occupy(session, 2);
    const task = laneCommand(lane, session, `echo ran > ${mark}`, { abortSignal: stop.signal }).catch((error: Error) => error);
    await wait(200);
    stop.abort('run cancelled');
    expect(await task).toBeInstanceOf(Error);
    expect(other.over).toBe(false);
    await session.exec('true'); // the launch had its turn
    await wait(500);
    expect(existsSync(mark)).toBe(false);
    expect(existsSync(folder(session))).toBe(false);
    rmSync(cancelOf(session.commands.find(isLaunch)!));
  }, 20_000);
});

describe('a launch whose answer is lost', () => {
  const lane = new Lane('lost-answer');
  const lost = Object.assign(new Error('answer lost'), { mayHaveRun: true });

  it('ends the command it started, and passes the error on', async () => {
    const session = new LocalSession('own');
    const mark = `/tmp/lanelost${Date.now()}`;
    let folder = '';
    session.after = async (command) => {
      if (!isLaunch(command)) return;
      folder = folderOf(command);
      await vi.waitFor(async () => expect(await alive(mark)).toBe(true));
      throw lost;
    };
    // The child is in the command's group: all of it goes.
    await expect(laneCommand(lane, session, `(sleep 1; echo ran > ${mark}) & wait`, {})).rejects.toBe(lost);
    expect(await alive(mark)).toBe(false);
    expect(existsSync(folder)).toBe(false);
    await wait(1_500);
    expect(existsSync(mark)).toBe(false);
  }, 20_000);

  it('does the same when the answer has no process number', async () => {
    const session = new LocalSession('own');
    const mark = `/tmp/lanemute${Date.now()}`;
    const mute = { exec: async (command: string, options?: any) => {
      const result = await session.exec(command, options);
      return isLaunch(command) ? { ...result, stdout: '' } : result;
    } };
    await expect(laneCommand(lane, mute, `sleep 1; echo ran > ${mark}`, {})).rejects.toThrow('Failed to start lane command');
    await wait(1_500);
    expect(existsSync(mark)).toBe(false);
  }, 20_000);

  it('a launch that comes after its end starts nothing', async () => {
    const session = new LocalSession('own');
    const mark = `/tmp/lanelater${Date.now()}`;
    let launch = '';
    const late = { exec: async (command: string, options?: any) => {
      if (!isLaunch(command)) return session.exec(command, options);
      launch = command;
      throw lost;
    } };
    await expect(laneCommand(lane, late, `echo ran > ${mark}`, {})).rejects.toBe(lost);
    expect((await session.exec(launch)).exitCode).not.toBe(0);
    await wait(500);
    expect(existsSync(mark)).toBe(false);
    expect(existsSync(folderOf(launch))).toBe(false);
    rmSync(cancelOf(launch));
  }, 20_000);

  it.each(['', '0', '1', '-1', '007', '12x', '12 34', '*', '2345678', 'a stranger', 'a stranger 77'])(
    'with %j written down it ends its own command, and nobody else\'s', async (number) => {
      const session = new LocalSession('own');
      const cleanup = new Cleanup();
      const mark = `/tmp/lanewrong${Date.now()}`;
      try {
        const other = await cleanup.stranger();
        session.after = async (command) => {
          if (!isLaunch(command)) return;
          const file = folderOf(command) + '/job_pid';
          await vi.waitFor(async () => {
            expect(Number(readFileSync(file, 'utf8').split(' ')[0])).toBeGreaterThan(1);
            expect(await alive(mark)).toBe(true);
          });
          writeFileSync(file, number.replace('a stranger', String(other.pid)) + '\n');
          throw lost;
        };
        await expect(laneCommand(lane, session, `(setsid sleep 2; echo ran > ${mark}) & wait`, {})).rejects.toBe(lost);
        expect(await alive(mark)).toBe(false);
        expect([other.pid, other.child].map(isAlive)).toEqual([true, true]);
        await wait(2_000);
        expect(existsSync(mark)).toBe(false);
      } finally {
        cleanup.run();
      }
    }, 20_000);
});
