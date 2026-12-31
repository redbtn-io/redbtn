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

/**
 * One command that only uses the processor, without writing any output, is
 * ended after this long and the agent gets that as the command's result. The
 * lane itself has no time limit and goes on. Background jobs never count as
 * lane activity, so they need no limit here.
 */
export const LANE_COMMAND_SILENT_MS_DEFAULT = 4 * 60 * 60_000;
export function laneCommandSilentMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.LANE_COMMAND_SILENT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : LANE_COMMAND_SILENT_MS_DEFAULT;
}

function describeDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 120 && minutes % 60 === 0) return `${minutes / 60} hours`;
  return minutes >= 1 ? `${minutes} minutes` : `${Math.round(ms / 1000)} seconds`;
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
  const silentMs = laneCommandSilentMs();
  let lastOutput = Date.now();
  const seen = { stdout: 0, stderr: 0 };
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
      if (sample.stdout > seen.stdout || sample.stderr > seen.stderr) {
        lastOutput = Date.now();
        seen.stdout = sample.stdout;
        seen.stderr = sample.stderr;
      }
      if (sample.exit === undefined && Date.now() - lastOutput >= silentMs) {
        // Busy without output for the whole window: end this command only.
        finished = true;
        await session.exec(`kill -KILL -- -${pid} 2>/dev/null || true`, { timeout: 15_000 }).catch(() => {});
        const tails = await session.exec(
          `tail -c ${EXEC_MAX_OUTPUT_BYTES} ${dir}/job_out; tail -c ${EXEC_MAX_OUTPUT_BYTES} ${dir}/job_err >&2`,
          { timeout: 30_000 },
        ).catch(() => null);
        const note = `Command ended after ${describeDuration(silentMs)} without any output (LANE_COMMAND_SILENT_MS). The lane goes on.`;
        options.onChunk?.({ stream: 'stderr', chunk: note + '\n', seq: seq++ });
        return {
          stdout: tails?.stdout ?? '',
          stderr: [tails?.stderr, note].filter(Boolean).join('\n'),
          exitCode: 124,
          durationMs: Date.now() - start,
          truncated: Math.max(sample.stdout, sample.stderr) > EXEC_MAX_OUTPUT_BYTES,
        };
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
