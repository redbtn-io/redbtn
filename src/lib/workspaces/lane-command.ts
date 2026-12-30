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
    BEGIN {
      # Processes may disappear between glob expansion and open. An
      # unreadable unrelated stat file must not terminate the sample.
      for (i=1; i<ARGC; i++) {
        file=ARGV[i]
        if ((getline < file)>0) {
          id=$1; sub(/^.*\\) /,""); parent[id]=$2; cpu[id]=$12+$13+$14+$15
        }
        close(file)
      }
      for (id in cpu) {
        p=id
        while (p && p!=root && p in parent && p!=parent[p]) p=parent[p]
        if (p==root) total+=cpu[id]
      }
      print (root in cpu ? total+0 : -1)
      exit
    }' /proc/[0-9]*/stat 2>/dev/null
    stat -c %s ${prefix}_out ${prefix}_err
    if test -f ${prefix}_exit; then cat ${prefix}_exit; fi`;
}

export function observeCommand(lane: Lane) {
  let ticks = 0, out = 0, err = 0;
  return (sample: string) => {
    const [cpu, stdout, stderr, exit] = sample.trim().split(/\s+/).map(Number);
    if (![cpu, stdout, stderr].every(Number.isSafeInteger) || stdout < 0 || stderr < 0 ||
        (exit !== undefined && !Number.isSafeInteger(exit))) throw new Error('Missing command status');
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
  let seq = 0;
  const sent = { stdout: 0, stderr: 0 };
  try {
    let delay = 100;
    for (;;) {
      const remaining = options.timeout ? options.timeout - (Date.now() - start) : Infinity;
      if (remaining <= 0) throw new Error('Command exceeded requested timeout');
      await sleep(Math.min(delay, remaining), undefined, { signal: options.abortSignal });
      delay = Math.min(5_000, delay * 2);
      // Retrying a read is safe. Retrying the launch could execute a write twice.
      let sample: ReturnType<typeof observe>;
      try {
        const status = await session.exec(sampleCommand(pid, prefix), { timeout: 15_000, abortSignal: options.abortSignal });
        sample = observe(status.stdout);
      } catch {
        options.abortSignal?.throwIfAborted();
        continue;
      }
      if (sample.exit === undefined) {
        if (sample.cpu < 0) throw new Error('Lane command disappeared');
        if (options.onChunk) {
          for (const stream of ['stdout', 'stderr'] as const) {
            const bytes = sample[stream];
            if (bytes <= sent[stream]) continue;
            const count = Math.min(EXEC_MAX_OUTPUT_BYTES, bytes - sent[stream]);
            const file = prefix + (stream === 'stdout' ? '_out' : '_err');
            const chunk = await session.exec(
              `tail -c +${bytes - count + 1} ${file} | head -c ${count}`,
              { timeout: 15_000, abortSignal: options.abortSignal },
            ).catch(() => null);
            if (chunk?.exitCode === 0 && chunk.stdout) {
              options.onChunk({ stream, chunk: chunk.stdout, seq: seq++ });
              sent[stream] = bytes;
            }
          }
        }
        continue;
      }
      finished = true;
      const result = await session.exec(`tail -c ${EXEC_MAX_OUTPUT_BYTES} ${dir}/job_out; tail -c ${EXEC_MAX_OUTPUT_BYTES} ${dir}/job_err >&2`, { timeout: 30_000 });
      if (result.exitCode !== 0) throw new Error('Failed to read lane command output');
      for (const stream of ['stdout', 'stderr'] as const) {
        const remaining = sample[stream] - sent[stream];
        if (remaining > 0 && options.onChunk) {
          const data = Buffer.from(result[stream]);
          const chunk = data.subarray(Math.max(0, data.length - remaining)).toString();
          if (chunk) options.onChunk({ stream, chunk, seq: seq++ });
        }
      }
      return { ...result, exitCode: sample.exit, durationMs: Date.now() - start,
        truncated: result.truncated || Math.max(sample.stdout, sample.stderr) > EXEC_MAX_OUTPUT_BYTES };
    }
  } finally {
    const stop = finished ? '' : `kill -KILL -- -${pid} 2>/dev/null || true; `;
    await session.exec(stop + 'rm -rf -- ' + dir, { timeout: 15_000 }).catch(() => {});
  }
}
