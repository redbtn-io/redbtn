import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IEnvironmentSession } from '../environments/IEnvironmentSession';
import { EXEC_MAX_OUTPUT_BYTES, type ExecOptions, type ExecResult } from '../environments/types';
import type { Lane } from '../run/lane';

type Session = Pick<IEnvironmentSession, 'exec'>;
const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

/** Linux /proc ticks of this process tree only (including reaped children).
 * Exclude the sampling shell and unrelated jobs in the same container. */
export function sampleCommand(pid: number, prefix: string): string {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !/^\/tmp\/[a-zA-Z0-9_-]+(?:\/job)?$/.test(prefix)) throw new Error('Invalid job');
  return `awk -v root=${pid} '
    { id=$1; sub(/^.*\\) /,""); parent[id]=$2; cpu[id]=$12+$13+$14+$15 }
    END {
      for (id in cpu) {
        p=id
        while (p && p!=root && p in parent && p!=parent[p]) p=parent[p]
        if (p==root) total+=cpu[id]
      }
      print (root in cpu ? total+0 : -1)
    }' /proc/[0-9]*/stat 2>/dev/null
    stat -c %s ${prefix}_out ${prefix}_err
    if test -f ${prefix}_exit; then cat ${prefix}_exit; fi`;
}

export function observeCommand(lane: Lane) {
  let ticks = 0, out = 0, err = 0;
  return (sample: string) => {
    const [cpu, stdout, stderr, exit] = sample.trim().split(/\s+/).map(Number);
    if (![cpu, stdout, stderr].every(Number.isFinite)) throw new Error('Missing command status');
    if (cpu > ticks || stdout > out || stderr > err) lane.activity();
    ticks = cpu;
    out = stdout;
    err = stderr;
    return { cpu, stdout, stderr, exit };
  };
}

/** ssh_run_async already writes these files. Polling a sleeping PID is not progress. */
export function watchBackground(lane: Lane, session: Session, job: string, pid: number): void {
  const observe = observeCommand(lane);
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const result = await session.exec(sampleCommand(pid, '/tmp/' + job), { timeout: 15_000 });
      const { cpu, exit } = observe(result.stdout);
      if (cpu < 0 || exit !== undefined) clearInterval(timer);
    } catch { /* no evidence of progress */ }
    finally { running = false; }
  }, 30_000);
  timer.unref();
  lane.onExit(async () => clearInterval(timer));
}

/** The desktop transport serializes commands and imposes a finite RPC
 * timeout. Use short RPCs, never submit a second copy of the actual command.
 * Each job gets a private directory and process group for cancellation. */
export async function laneCommand(lane: Lane, session: Session, command: string, options: ExecOptions): Promise<ExecResult> {
  const start = Date.now();
  const dir = '/tmp/lane_' + randomBytes(16).toString('hex');
  const prefix = dir + '/job';
  const body = `bash -c ${quote(command)}; echo $? > ${dir}/exit; mv ${dir}/exit ${dir}/job_exit`;
  const launch = `mkdir -m 700 ${dir} || exit 1
    nohup setsid bash -c ${quote(body)} </dev/null >${dir}/job_out 2>${dir}/job_err & echo $!`;
  options.abortSignal?.throwIfAborted();
  const reply = await session.exec(launch, { cwd: options.cwd, env: options.env, timeout: 30_000 });
  const pid = Number(reply.stdout.trim());
  if (reply.exitCode !== 0 || !Number.isSafeInteger(pid) || pid <= 1) throw new Error('Failed to start lane command');
  const observe = observeCommand(lane);
  let finished = false;
  try {
    let delay = 100;
    for (;;) {
      const remaining = options.timeout ? options.timeout - (Date.now() - start) : Infinity;
      if (remaining <= 0) throw new Error('Command exceeded requested timeout');
      await sleep(Math.min(delay, remaining), undefined, { signal: options.abortSignal });
      delay = Math.min(5_000, delay * 2);
      const status = await session.exec(sampleCommand(pid, prefix), { timeout: 15_000 });
      const sample = observe(status.stdout);
      if (sample.exit === undefined) {
        if (sample.cpu < 0) throw new Error('Lane command disappeared');
        continue;
      }
      finished = true;
      const result = await session.exec(`tail -c ${EXEC_MAX_OUTPUT_BYTES} ${dir}/job_out; tail -c ${EXEC_MAX_OUTPUT_BYTES} ${dir}/job_err >&2`, { timeout: 30_000 });
      if (result.exitCode !== 0) throw new Error('Failed to read lane command output');
      return { ...result, exitCode: sample.exit, durationMs: Date.now() - start,
        truncated: result.truncated || Math.max(sample.stdout, sample.stderr) > EXEC_MAX_OUTPUT_BYTES };
    }
  } finally {
    const stop = finished ? '' : `kill -KILL -- -${pid} 2>/dev/null || true; `;
    await session.exec(stop + 'rm -rf -- ' + dir, { timeout: 15_000 }).catch(() => {});
  }
}
