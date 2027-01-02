import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IEnvironmentSession } from '../environments/IEnvironmentSession';
import { EXEC_MAX_OUTPUT_BYTES, type ExecOptions, type ExecResult } from '../environments/types';
import { type AliveCommand, type Lane } from '../run/lane';
import { endAtOnce } from '../run/background-jobs';
import { again } from '../run/RunControlRegistry';
import { JOB_MARK, lastOf, LEFT_ALONE, parseStart, readLast, shQuote, type JobEnd } from '../tools/native/_job-script';

type Session = Pick<IEnvironmentSession, 'exec'>;

/**
 * Prints processor time, size of the output, size of the errors, exit code.
 *
 * The time is that of this process tree only, in Linux /proc ticks (including reaped
 * children), without the sampling shell and unrelated jobs in the same container. -1:
 * the process is over. It is a zombie where the connector is process 1 and collects
 * nobody, and gone where an init process does; then its number can be somebody else's,
 * with another start time. `group`: it lives as long as anything in its group does.
 *
 * A size is -1 when the file is gone. The exit code is read after the process and before
 * the sizes: it is there when the process has ended, and then all output is counted.
 */
export function sampleCommand(pid: number, prefix: string, startTime = '', group = false): string {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !/^\/tmp\/[a-zA-Z0-9_-]+(?:\/job)?$/.test(prefix)) throw new Error('Invalid job');
  return `awk -v root=${pid} -v start=${/^\d+$/.test(startTime) ? startTime : ''} -v group=${group ? 1 : 0} '
    BEGIN {
      # Processes may disappear between glob expansion and open. An
      # unreadable unrelated stat file must not terminate the sample.
      for (i=1; i<ARGC; i++) {
        file=ARGV[i]
        if ((getline < file)>0) {
          id=$1; sub(/^.*\\) /,""); parent[id]=$2; cpu[id]=$12+$13+$14+$15
          grp[id]=$3
          if ($1 !~ /[ZXx]/) alive[id]=1
          if (id==root && start!="" && $20!=start) other=1
        }
        close(file)
      }
      for (id in cpu) {
        p=id
        while (p && p!=root && p in parent && p!=parent[p]) p=parent[p]
        if (p==root || (group && grp[id]==root)) {
          total+=cpu[id]
          if (id==root || (group && grp[id]==root)) lives+=alive[id]
        }
      }
      print (lives && !other ? total+0 : -1)
      exit
    }' /proc/[0-9]*/stat 2>/dev/null
    code=$(cat ${prefix}_exit 2>/dev/null)
    for f in out err; do stat -L -c %s ${prefix}_$f 2>/dev/null || echo -1; done
    echo $code`;
}

/** Reads one sample. What the command did since the last one is noted on `command`; it is the
 * lane's own activity only while a tool call waits for it. */
export function observeCommand(lane: Lane, command?: LaneCommand) {
  let ticks = 0, out = 0, err = 0;
  return (sample: string) => {
    const [cpu, stdout, stderr, exit] = sample.trim().split(/\s+/).map(Number);
    if (![cpu, stdout, stderr].every(Number.isSafeInteger) ||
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
const isOver = (sample: Sample) => sample.exit !== undefined || sample.cpu < 0;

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
  /** A background job lives as long as anything in its group, a `run_command` as long as its shell. */
  group = false;
  /** Its time was over, but the machine has not confirmed its end. */
  overdue = false;
  private filesGone = false;
  private waits = 0;
  private readonly observe: (sample: string) => Sample;

  constructor(
    private readonly lane: Lane,
    public session: Session,
    readonly jobId: string,
    readonly pid: number,
    readonly command: string,
    readonly startedAt: number,
    /** As the machine words it. A process with the same number and another one is not this command. */
    readonly startTime?: string,
  ) {
    this.observe = observeCommand(lane, this);
    lane.commands.set(jobId, this);
  }

  get waited(): boolean {
    return this.waits > 0;
  }

  async look(signal?: AbortSignal): Promise<Sample> {
    const { stdout } = await this.session.exec(sampleCommand(this.pid, `/tmp/${this.jobId}`, this.startTime, this.group),
      { timeout: 15_000, abortSignal: signal, alongside: true });
    const sample = this.observe(stdout);
    this.lastSeen = Date.now();
    this.filesGone = Math.min(sample.stdout, sample.stderr) < 0;
    if (isOver(sample)) this.forget();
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
    this.overdue = false;
    try {
      for (let delay = 100; ; delay = Math.min(5_000, delay * 2)) {
        const remaining = until - Date.now();
        if (remaining <= 0) throw new Error('Command exceeded requested timeout');
        await sleep(Math.min(delay, remaining), undefined, { signal });
        // Retrying a read is safe. Retrying the launch could execute a write twice.
        const sample = await this.look(signal).catch((): undefined => { signal?.throwIfAborted(); });
        if (sample && isOver(sample)) return sample;
        const quiet = (at: number) => Date.now() - Math.max(since, at);
        if (this.lane.hasAgent && (quiet(this.lastSign) >= this.lane.policy.idleMs || quiet(this.lastOutput) >= laneCommandSilentMs())) return undefined;
        if (sample) await onSample?.(sample);
      }
    } finally {
      this.waits--;
      this.lane.activity(); // the agent gets an answer now, and its own silence begins anew
    }
  }

  /**
   * What the agent reads when the wait ended before the command did. `ends`: not left
   * running after its work. `unread`: its last output is not in the answer.
   */
  question(ends: boolean, unread = false): string {
    const now = Date.now();
    const for_ = (at: number) => describeDuration(now - at);
    const seen = now - this.lastSeen < 60_000;
    return [
      this.overdue
        ? 'The time you gave this command is over. It was to be ended, but the machine has not confirmed that, so it is not known whether it still runs.'
        : seen
        ? 'This command is still running. It was not ended.'
        : `The machine has not answered for ${for_(this.lastSeen)}, so it is not known whether this command still runs. It was not ended.`,
      `It began ${for_(this.startedAt)} ago (${new Date(this.startedAt).toISOString()}).`,
      !this.overdue && seen && (now - this.lastSign >= this.lane.policy.idleMs
        ? `It has been quiet for ${for_(this.lastSign)}: no output and no use of the processor.`
        : `It uses the processor, but has written no output for ${for_(this.lastOutput)}.`),
      this.filesGone
        ? 'Its files in /tmp were removed while it ran, so its output is lost and its exit code will not be known.'
        : unread ? 'Its last output could not be read.' : 'Its last output is in stdout and stderr.',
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

/** For so long an answer that was lost is asked for again. */
const READ_AGAIN_MS = 60_000;
/** The same before an end that is due. */
const LAST_LOOK_MS = 5_000;

/** So much of each stream comes with the question. */
const LAST_BYTES = 60_000;

/** What the last read of a command says with its exit code. */
const NOT_STARTED = 71, FILES_GONE = 72, DISK_FULL = 73;

/** The command goes on. Whoever gets this has to record it as a background job, or nobody can end it. */
export interface StillRunning {
  running: LaneCommand;
  /** Its last output could not be read. */
  unread?: boolean;
}

export type LaneResult = ExecResult & Partial<StillRunning> & {
  /** What the exit code and the output do not say. */
  note?: string;
  leftAlone?: JobEnd['leftAlone'];
};

/** What an end has left alone goes with the error: the agent hears of it. */
function withLeftAlone(error: unknown, end?: JobEnd): unknown {
  return end?.leftAlone.length && error instanceof Error ? Object.assign(error, { leftAlone: end.leftAlone }) : error;
}

const STREAMS = ['stdout', 'stderr'] as const;

/** The desktop transport serializes commands and imposes a finite RPC
 * timeout. Use short RPCs, never submit a second copy of the actual command.
 * Each job gets a private directory and process group for cancellation.
 * Only the launch takes its turn. All else goes `alongside`: a cancel or an end
 * must not wait until other commands on the machine have finished. And all else
 * is sent again when its answer is lost.
 *
 * On the machine it is a background job from the start (`_job-script.ts`: files
 * `/tmp/<jobId>_*`, a group of its own, the mark), but one that is over when its
 * shell is, whatever that left behind. So nothing has to be changed there when a
 * quiet one is handed back alive, and it is ended in the same way. `everything`: the
 * machine is the lane's own container, so nothing of the command outlives an end. */
export async function laneCommand(lane: Lane, session: Session, command: string, options: ExecOptions, everything = false): Promise<LaneResult> {
  const start = Date.now();
  const key = randomBytes(16).toString('hex');
  const dir = '/tmp/lane_' + key;
  const jobId = 'job_' + key.slice(0, 12);
  const prefix = '/tmp/' + jobId;
  const remove = () => session.exec(`rm -rf -- ${dir} ${prefix}_*`, { timeout: 15_000, alongside: true }).catch(() => {});
  // The shell above the command. No number, no command: whoever ends a launch without
  // an answer leaves `_cancel` first and then looks for the number. The exit code has
  // its place before the command begins, for a disk that is full at the end. The trap:
  // a signal to the group ends the command, and this shell still writes its code.
  const body = `trap : TERM INT HUP QUIT USR1 USR2
    f=$(</proc/$$/stat); f=(\${f##*) })
    echo $$ \${f[19]} > ${dir}/job_pid && echo 000 > ${dir}/exit || exit 1
    if [ -e ${prefix}_cancel ]; then rm -rf ${dir} ${prefix}_pid ${prefix}_out ${prefix}_err ${prefix}_exit; exit 1; fi
    bash -c ${shQuote(command)}
    c=$?
    trap "" TERM INT HUP QUIT USR1 USR2
    printf %03d $c 1<> ${dir}/exit && mv ${dir}/exit ${dir}/job_exit`;
  const launch = `[ ! -e ${prefix}_cancel ] && mkdir -m 700 ${dir} && : > ${dir}/job_out && : > ${dir}/job_err || exit 1
    for f in pid out err exit; do ln -s ${dir}/job_$f ${prefix}_$f || exit 1; done
    ${JOB_MARK}=${jobId} nohup setsid bash -c ${shQuote(body)} redbtn-job ${jobId} </dev/null >${dir}/job_out 2>${dir}/job_err &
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
    // It may run all the same, and nobody else knows of it. If it has not begun, what
    // the end left behind keeps a launch that is still on its way from starting it.
    const end = await endAtOnce(session, { jobId }, everything).catch(() => undefined);
    if (end?.started || end?.ended.length) await remove();
    throw withLeftAlone(error, end);
  }
  const { pid, startTime } = started;
  const running = new LaneCommand(lane, session, jobId, pid, command, start, startTime);
  const end = async () => {
    const ended = await endAtOnce(session, { jobId, pid, startTime }, everything);
    if (ended.leftAlone.length) console.warn(`[lane] ${jobId} left behind:`, JSON.stringify(ended.leftAlone));
    return ended;
  };
  running.end = end;
  const isCancelled = () => !!options.abortSignal?.aborted;
  let filesStay = false;

  let seq = 0;
  /** Bytes of a file that were passed on, and its size at that time. */
  const sent = { stdout: 0, stderr: 0 }, seen = { stdout: 0, stderr: 0 };
  /** `text`: the file from byte `from` to `to`. Unless it is the `last`, a character whose rest has not come yet waits for it. */
  const pass = (stream: typeof STREAMS[number], text: string, from: number, to: number, last = false) => {
    let leftOut = '';
    if (from > sent[stream]) {
      const rest = /^\uFFFD{0,3}/.exec(text)![0].length; // of a character that is left out
      text = text.slice(rest);
      from += rest;
      leftOut = `${sent[stream] ? '\n' : ''}[${from - sent[stream]} bytes left out]\n`;
    }
    const whole = text.replace(/\uFFFD$/, '');
    const waiting = to - from - Buffer.byteLength(whole);
    if (!last && whole !== text && waiting >= 1 && waiting <= 3) {
      text = whole;
      to -= waiting;
    }
    if (leftOut + text) options.onChunk?.({ stream, chunk: leftOut + text, seq: seq++ });
    sent[stream] = to;
  };
  const forward = async (sample: Sample) => {
    if (!options.onChunk) return;
    for (const stream of STREAMS) {
      const to = sample[stream];
      if (to <= seen[stream]) continue;
      const from = Math.max(sent[stream], to - EXEC_MAX_OUTPUT_BYTES);
      const chunk = await session.exec(
        `tail -c +${from + 1} ${prefix}_${stream === 'stdout' ? 'out' : 'err'} | head -c ${to - from}`,
        { timeout: 15_000, abortSignal: options.abortSignal, alongside: true },
      ).catch(() => null);
      if (chunk?.exitCode === 0 && chunk.stdout) {
        pass(stream, chunk.stdout, from, to);
        seen[stream] = to;
      }
    }
  };
  /** The same for the end of the output, which is in `result`. */
  const forwardEnd = async (sample: Sample, result: ExecResult) => {
    for (const stream of STREAMS) {
      const to = sample[stream], from = Math.max(0, to - EXEC_MAX_OUTPUT_BYTES);
      const rest = () => (sent[stream] > from ? Buffer.from(result[stream]).subarray(sent[stream] - to).toString() : result[stream]);
      // Bytes that are no characters are longer in `result` than in the file.
      if (sent[stream] > from && sent[stream] < to && rest().includes('\uFFFD')) await forward(sample);
      if (sent[stream] < to) pass(stream, rest(), Math.max(from, sent[stream]), to, true);
    }
  };

  const handBack = async (): Promise<LaneResult> => {
    const last = await again(() => session.exec(
      `${lastOf(`${prefix}_out`, 50, LAST_BYTES)}; ${lastOf(`${prefix}_err`, 50, LAST_BYTES)} >&2
        { tail -c 1 ${prefix}_out && tail -c 1 ${prefix}_err; } >/dev/null 2>&1`,
      { timeout: 30_000, alongside: true }), 10_000, options.abortSignal).catch(() => null);
    if (!running.overdue) options.abortSignal?.throwIfAborted(); // else who gets it has to end it
    filesStay = true;
    running.end = undefined;
    running.group = true;
    const [stdout, stderr] = STREAMS.map((stream) => readLast(last?.[stream] ?? '', LAST_BYTES));
    return { stdout: stdout.text, stderr: stderr.text, exitCode: null, durationMs: Date.now() - start,
      truncated: stdout.cut || stderr.cut, running, unread: last?.exitCode !== 0 };
  };

  try {
    let sample: Sample | undefined;
    try {
      sample = await running.wait({
        signal: options.abortSignal, until: options.timeout ? start + options.timeout : undefined, onSample: forward,
      });
      if (!sample) return await handBack();
    } catch (error) {
      // Cancelled, or its time is over. Unless it has ended by itself, and the look that
      // would have shown it was lost.
      if (!isCancelled()) sample = await again(() => running.look(), LAST_LOOK_MS, options.abortSignal).catch(() => undefined);
      if (!sample || !isOver(sample)) {
        const ended = await end().catch(() => undefined);
        if (ended) throw withLeftAlone(error, ended);
        if (!isCancelled()) {
          running.overdue = true;
          return await handBack();
        }
        filesStay = true;
        console.warn(`[lane] The machine has not confirmed the end of ${jobId} (pid ${pid}) after a cancel`);
        throw error;
      }
    }
    running.forget();

    const code = sample.exit;
    // Its shell was killed. What still runs of it nobody would know of any more.
    const rest = code === undefined ? await end().catch(() => null) : undefined;
    const file = (stream: typeof STREAMS[number], name: string) =>
      `head -c ${Math.max(0, sample[stream])} ${prefix}_${name} | tail -c ${EXEC_MAX_OUTPUT_BYTES}`;
    let result: ExecResult;
    try {
      result = await again(async () => {
        const read = await session.exec(`[ -e ${prefix}_out ] && [ -e ${prefix}_err ] || exit ${FILES_GONE}
          [ -s ${prefix}_pid ] || exit ${NOT_STARTED}
          ${file('stdout', 'out')}
          ${file('stderr', 'err')} >&2
          { echo > ${dir}/space; } 2>/dev/null || exit ${DISK_FULL}`, { timeout: 30_000, alongside: true });
        if (![0, NOT_STARTED, FILES_GONE, DISK_FULL].includes(read.exitCode!)) throw new Error('Failed to read lane command output');
        return read;
      }, READ_AGAIN_MS, options.abortSignal);
    } catch (error) {
      if (isCancelled()) throw error;
      filesStay = true;
      throw Object.assign(new Error(`The command has ended${code === undefined ? '' : ` with exit code ${code}`}, but its output could not be read: `
        + `${error instanceof Error ? error.message : error}. Do not run it again only for its output: that is on the machine, in ${dir}/job_out and ${dir}/job_err.`),
      { mayHaveRun: true });
    }
    if (result.exitCode === NOT_STARTED) throw new Error('The command was not started: its files in /tmp could not be written. The disk may be full.');

    await forwardEnd(sample, result);
    const long = STREAMS.filter(stream => sample[stream] > EXEC_MAX_OUTPUT_BYTES);
    for (const stream of long) result[stream] = result[stream].replace(/^\uFFFD{1,3}/, ''); // the rest of a character
    const note = [
      result.exitCode === FILES_GONE
        ? `The command has ended, but its files in /tmp were removed while it ran, so its output${code === undefined ? ' and its exit code are' : ' is'} not known.`
        : code === undefined && 'The command ended without an exit code: its shell was killed, by the command itself, from outside, or with the machine.',
      rest === null && 'It is not known whether something it started still runs.',
      !!rest?.ended.length && `${rest.ended.length} process(es) of it still ran and were ended.`,
      !!rest?.leftAlone.length && LEFT_ALONE,
      result.exitCode === DISK_FULL && 'The disk with /tmp is full, so output may be missing.',
    ].filter(Boolean).join(' ');
    return { ...result, exitCode: code ?? null, durationMs: Date.now() - start,
      truncated: result.truncated || long.length > 0, ...(note ? { note } : {}),
      ...(rest?.leftAlone.length ? { leftAlone: rest.leftAlone } : {}) };
  } finally {
    if (!running.group) running.forget();
    if (!filesStay) await remove();
  }
}
