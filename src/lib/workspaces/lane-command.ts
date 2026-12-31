import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IEnvironmentSession } from '../environments/IEnvironmentSession';
import { EXEC_MAX_OUTPUT_BYTES, type ExecOptions, type ExecResult } from '../environments/types';
import { LANE_IDLE_MS, type AliveCommand, type Lane } from '../run/lane';
import { JOB_MARK, parseStart } from '../tools/native/_job-script';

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
          if (id==root && $1=="Z") dead=1
        }
        close(file)
      }
      for (id in cpu) {
        p=id
        while (p && p!=root && p in parent && p!=parent[p]) p=parent[p]
        if (p==root) total+=cpu[id]
      }
      print (root in cpu && !dead ? total+0 : -1)
      exit
    }' /proc/[0-9]*/stat 2>/dev/null
    stat -L -c %s ${prefix}_out ${prefix}_err
    if test -f ${prefix}_exit; then cat ${prefix}_exit; fi`;
}

/** Reads one sample. What the command did since the last one is noted on `command`; it is the
 * lane's own activity only while a tool call waits for it. */
export function observeCommand(lane: Lane, command?: LaneCommand) {
  let ticks = 0, out = 0, err = 0;
  return (sample: string) => {
    const [cpu, stdout, stderr, exit] = sample.trim().split(/\s+/).map(Number);
    if (![cpu, stdout, stderr].every(Number.isSafeInteger) || stdout < 0 || stderr < 0 ||
        (exit !== undefined && !Number.isSafeInteger(exit))) throw new Error('Missing command status');
    const wrote = stdout > out || stderr > err;
    if (cpu > ticks || wrote) {
      if (command) command.lastSign = Date.now();
      if (!command || command.waited) lane.activity();
    }
    if (command && wrote) command.lastOutput = Date.now();
    ticks = cpu;
    out = stdout;
    err = stderr;
    return { cpu, stdout, stderr, exit };
  };
}
type Sample = ReturnType<ReturnType<typeof observeCommand>>;

/**
 * A command that only uses the processor, without writing any output, is asked
 * about after this long. Any other quiet one after `LANE_IDLE_MS`.
 */
export const LANE_COMMAND_SILENT_MS_DEFAULT = 4 * 60 * 60_000;
export function laneCommandSilentMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.LANE_COMMAND_SILENT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : LANE_COMMAND_SILENT_MS_DEFAULT;
}

/**
 * A command the lane knows: started by `run_command`, or a background job the
 * agent waits for with `ssh_tail`. It is in `lane.commands` until it is over.
 */
export class LaneCommand implements AliveCommand {
  lastSign = Date.now();
  lastOutput = Date.now();
  lastSeen = Date.now();
  end?: () => Promise<unknown>;
  private waits = 0;
  private readonly observe: (sample: string) => Sample;

  constructor(
    private readonly lane: Lane,
    public session: Session,
    readonly jobId: string,
    readonly pid: number,
    readonly command: string,
    readonly startedAt: number,
  ) {
    this.observe = observeCommand(lane, this);
    lane.commands.set(jobId, this);
  }

  get waited(): boolean {
    return this.waits > 0;
  }

  async look(signal?: AbortSignal): Promise<Sample> {
    const { stdout } = await this.session.exec(sampleCommand(this.pid, `/tmp/${this.jobId}`),
      { timeout: 15_000, abortSignal: signal, alongside: true });
    const sample = this.observe(stdout);
    this.lastSeen = Date.now();
    if (sample.exit !== undefined || sample.cpu < 0) this.forget();
    return sample;
  }

  forget(): void {
    if (this.lane.commands.get(this.jobId) === this) this.lane.commands.delete(this.jobId);
  }

  /**
   * Until it is over: its last sample. Or until the agent is to be asked:
   * nothing. The quiet time counts anew with every wait. Where no agent is at
   * work (a graph's own tool step) there is nobody to ask, and it waits on.
   */
  async wait(options: { signal?: AbortSignal; until?: number; onSample?: (sample: Sample) => Promise<void> } = {}): Promise<Sample | undefined> {
    const { signal, until = Infinity, onSample } = options;
    const since = Date.now();
    this.waits++;
    try {
      for (let delay = 100; ; delay = Math.min(5_000, delay * 2)) {
        const remaining = until - Date.now();
        if (remaining <= 0) throw new Error('Command exceeded requested timeout');
        await sleep(Math.min(delay, remaining), undefined, { signal });
        // Retrying a read is safe. Retrying the launch could execute a write twice.
        const sample = await this.look(signal).catch((): undefined => { signal?.throwIfAborted(); });
        if (sample && (sample.exit !== undefined || sample.cpu < 0)) return sample;
        const quiet = (at: number) => Date.now() - Math.max(since, at);
        if (this.lane.hasAgent && (quiet(this.lastSign) >= LANE_IDLE_MS || quiet(this.lastOutput) >= laneCommandSilentMs())) return undefined;
        if (sample) await onSample?.(sample);
      }
    } finally {
      this.waits--;
    }
  }

  /** What the agent reads when the wait ended before the command did. `ends`: not left running after its work. */
  question(ends: boolean): string {
    const now = Date.now();
    const for_ = (at: number) => describeDuration(now - at);
    const seen = now - this.lastSeen < 60_000;
    return [
      seen
        ? 'This command is still running. It was not ended.'
        : `The machine has not answered for ${for_(this.lastSeen)}, so it is not known whether this command still runs. It was not ended.`,
      `It began ${for_(this.startedAt)} ago (${new Date(this.startedAt).toISOString()}).`,
      now - this.lastSign >= LANE_IDLE_MS
        ? `It has been quiet for ${for_(this.lastSign)}: no output and no use of the processor.`
        : `It uses the processor, but has written no output for ${for_(this.lastOutput)}.`,
      'Its last output is in stdout and stderr.',
      'You decide what happens now.',
      `To go on waiting: ssh_tail with jobId "${this.jobId}" and follow true. It answers when the command has ended, or asks you again after another quiet time like this one, as often as you want.`,
      `To look at its output: ssh_tail with jobId "${this.jobId}".`,
      `To end it: ssh_kill with jobId "${this.jobId}".`,
      'Do not start it a second time while it runs.',
      ends && 'When you finish your work, it is ended.',
    ].filter(Boolean).join(' ');
  }
}

function describeDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 120 && minutes % 60 === 0) return `${minutes / 60} hours`;
  return minutes >= 1 ? `${minutes} minutes` : `${Math.round(ms / 1000)} seconds`;
}

/** `kill -KILL -- -1234` signals nothing where /bin/sh is dash, as in a workspace container. */
const killGroup = (pid: number | string) => `kill -s KILL -- -${pid} 2>/dev/null`;

/**
 * Ends a command whose launch gave no usable answer, by the number the command
 * wrote down before it began. The folder settles who came first: made here, a
 * launch that is still on its way finds it and starts nothing.
 */
function endLostLaunch(dir: string, remove: string): string {
  return `mkdir -m 700 ${dir} 2>/dev/null && exit 0
    i=0
    while [ -d ${dir} ] && [ ! -s ${dir}/pid ] && [ $i -lt 20 ]; do i=$((i+1)); sleep 0.1; done
    pid=$(cat ${dir}/pid 2>/dev/null)
    case $pid in ''|0*|1|*[!0-9]*) ;; *) ${killGroup('$pid')};; esac
    ${remove}`;
}

/** The command goes on. Whoever gets this has to record it as a background job, or nobody can end it. */
export interface StillRunning {
  running: LaneCommand;
  /** Start time of its process as the machine words it. */
  startTime?: string;
}

/** The desktop transport serializes commands and imposes a finite RPC
 * timeout. Use short RPCs, never submit a second copy of the actual command.
 * Each job gets a private directory and process group for cancellation.
 * Only the launch takes its turn. All else goes `alongside`: a cancel or an end
 * must not wait until other commands on the machine have finished.
 *
 * On the machine it is a background job from the start (`_job-script.ts`: files
 * `/tmp/<jobId>_*`, a group of its own, the mark), but one that is over when its
 * shell is, whatever that left behind. So nothing has to be changed there when a
 * quiet one is handed back alive. */
export async function laneCommand(lane: Lane, session: Session, command: string, options: ExecOptions): Promise<ExecResult & Partial<StillRunning>> {
  const start = Date.now();
  const key = randomBytes(16).toString('hex');
  const dir = '/tmp/lane_' + key;
  const jobId = 'job_' + key.slice(0, 12);
  const prefix = '/tmp/' + jobId;
  const remove = `rm -rf -- ${dir} ${prefix}_*`;
  // No number, no command: it is written before the command begins. The trap: a
  // signal to the group ends the command, and this shell still writes its code.
  const body = `echo $$ > ${dir}/pid || exit 1; trap : TERM INT HUP QUIT; export ${JOB_MARK}=${jobId}; bash -c ${quote(command)}; echo $? > ${dir}/exit; mv ${dir}/exit ${dir}/job_exit`;
  const launch = `mkdir -m 700 ${dir} || exit 1
    for f in out err exit; do ln -s ${dir}/job_$f ${prefix}_$f; done
    nohup setsid bash -c ${quote(body)} </dev/null >${dir}/job_out 2>${dir}/job_err &
    echo $! $(sed 's/.*) //' /proc/$!/stat 2>/dev/null | cut -d' ' -f20)`;
  options.abortSignal?.throwIfAborted();
  let started: ReturnType<typeof parseStart>;
  try {
    const cancelled = new Promise<never>((_, reject) => options.abortSignal?.addEventListener('abort',
      () => reject(new Error('Command cancelled while it was started')), { once: true }));
    const reply = await Promise.race([cancelled,
      session.exec(launch, { cwd: options.cwd, env: options.env, timeout: 30_000, abortSignal: options.abortSignal })]);
    started = parseStart(reply.stdout);
    if (reply.exitCode !== 0 || !started) throw new Error('Failed to start lane command');
  } catch (error) {
    // It may run all the same, and nobody else knows of it.
    await session.exec(endLostLaunch(dir, remove), { timeout: 15_000, alongside: true }).catch(() => {});
    throw error;
  }
  const { pid, startTime } = started;
  const running = new LaneCommand(lane, session, jobId, pid, command, start);
  running.end = () => session.exec(`${killGroup(pid)} || true`, { timeout: 15_000, alongside: true });
  let finished = false;
  let handedBack = false;
  let seq = 0;
  const sent = { stdout: 0, stderr: 0 };
  const forward = async (sample: Sample) => {
    if (!options.onChunk) return;
    for (const stream of ['stdout', 'stderr'] as const) {
      const bytes = sample[stream];
      if (bytes <= sent[stream]) continue;
      const count = Math.min(EXEC_MAX_OUTPUT_BYTES, bytes - sent[stream]);
      const file = prefix + (stream === 'stdout' ? '_out' : '_err');
      const chunk = await session.exec(
        `tail -c +${bytes - count + 1} ${file} | head -c ${count}`,
        { timeout: 15_000, abortSignal: options.abortSignal, alongside: true },
      ).catch(() => null);
      if (chunk?.exitCode === 0 && chunk.stdout) {
        options.onChunk({ stream, chunk: chunk.stdout, seq: seq++ });
        sent[stream] = bytes;
      }
    }
  };
  try {
    const sample = await running.wait({
      signal: options.abortSignal, until: options.timeout ? start + options.timeout : undefined, onSample: forward,
    });
    if (!sample) {
      const last = await session.exec(`tail -n 50 ${prefix}_out; tail -n 50 ${prefix}_err >&2`, { timeout: 30_000, alongside: true }).catch(() => null);
      options.abortSignal?.throwIfAborted();
      handedBack = true;
      running.end = undefined;
      return { stdout: last?.stdout ?? '', stderr: last?.stderr ?? '', exitCode: null, durationMs: Date.now() - start,
        truncated: false, running, startTime };
    }
    if (sample.exit === undefined) throw new Error('Lane command disappeared');
    finished = true;
    const result = await session.exec(`tail -c ${EXEC_MAX_OUTPUT_BYTES} ${prefix}_out; tail -c ${EXEC_MAX_OUTPUT_BYTES} ${prefix}_err >&2`, { timeout: 30_000, alongside: true });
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
  } finally {
    if (!handedBack) {
      running.forget();
      const stop = finished ? '' : `${killGroup(pid)} || true; `;
      await session.exec(stop + remove, { timeout: 15_000, alongside: true }).catch(() => {});
    }
  }
}
