import { describe, expect, it, vi, afterEach } from 'vitest';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { Lane, LANE_IDLE_MS, CHECK_IN_GRACE_MS } from '../../src/lib/run/lane';
import { laneCommand, observeCommand, laneCommandSilentMs } from '../../src/lib/workspaces/lane-command';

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
  it('ends one command that only burns processor time without output, and the lane goes on', async () => {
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
      const busy = await run(`exec -a ${tag} bash -c 'echo start; while :; do :; done'`);
      expect(busy.exitCode).toBe(124);
      expect(busy.stdout).toBe('start\n');
      expect(busy.stderr).toContain('without any output (LANE_COMMAND_SILENT_MS). The lane goes on.');
      const left = await promisify(exec)(`pgrep -f '[l]${tag.slice(1)}' | wc -l`, { shell: '/bin/bash' });
      expect(left.stdout.trim()).toBe('0');
      // Output keeps a long busy command going past the same window.
      const talking = await run(`for i in 1 2 3 4 5 6; do echo $i; t=$((SECONDS+1)); while [ $SECONDS -lt $t ]; do :; done; done`);
      expect(talking).toMatchObject({ exitCode: 0, stdout: '1\n2\n3\n4\n5\n6\n' });
      lane.close();
    } finally {
      if (before === undefined) delete process.env.LANE_COMMAND_SILENT_MS;
      else process.env.LANE_COMMAND_SILENT_MS = before;
    }
  }, 60_000);
});
