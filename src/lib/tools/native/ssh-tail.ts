/**
 * ssh_tail — Native System Tool (Env Phase D — process pack)
 *
 * Read the most recent stdout / stderr lines from a job started by
 * `ssh_run_async`, plus the job's run/exit status. Designed to be called
 * repeatedly by an agent that's polling a long-running task.
 *
 * # How status is detected
 *
 * Per the v1 spec (ENVIRONMENT-HANDOFF.md §2 Phase D), the source of truth
 * for liveness lives on the remote filesystem:
 *
 *   - `/tmp/<jobId>_out`  — stdout tail (rolling, the OS appends)
 *   - `/tmp/<jobId>_err`  — stderr tail
 *   - `/tmp/<jobId>_exit` — written by the wrapper subshell AFTER the user
 *                            command exits. Contains a single integer.
 *
 * The job runs when there is no exit code file AND its process exists AND that
 * process is no zombie AND it is the job's: same start time, so not a later
 * process with the same number (`_job-script.ts`). `kill -0` says none of this.
 *
 * The leader writes the exit code once nothing is left in the job's group, and
 * before it ends itself. So a job that leaves a server behind runs as long as
 * that server, and one that is gone without a code was killed from outside, or
 * its machine was restarted.
 *
 * # Why a single composite SSH exec
 *
 * We bundle the four sub-queries into ONE SSH exec call so we only pay the
 * channel-open cost once per `ssh_tail`:
 *
 *   tail -n N /tmp/jobId_out | tail -c 30000; printf '\0\0STDERR\0\0'
 *   tail -n N /tmp/jobId_err | tail -c 30000; printf '\0\0ALIVE\0\0'
 *   1 when its process lives, or 0; printf '\0\0EXIT\0\0'
 *   cat /tmp/jobId_exit, or echo NONE when there is none or it is empty
 *
 * A push connector passes on the FIRST 64 KB of an answer, and the state is at its
 * end. So each stream is cut to its last 30,000 bytes; then `truncated` is there.
 *
 * The `\0\0<TAG>\0\0` separators are pairs of NUL bytes around an ASCII tag
 * — extremely unlikely to appear in legitimate command output. We split on
 * those tags to recover each section. The state comes last: unless every section
 * is there and says exactly what it should, the tool reports STATE_UNKNOWN and
 * leaves the job as it was.
 *
 * # Status reconciliation back to Redis
 *
 * If we observe a job has exited, we update the job's
 * Redis hash entry: `status: 'exited'`, `exitCode`, `exitedAt`. Subsequent
 * `ssh_jobs` calls show the freshly-detected exit without asking the machine.
 *
 * # Inputs / outputs
 *
 *   Input:   { environmentId, jobId, lines? (default 50), follow? }
 *   Output:  { stdout, stderr, truncated?, exitCode?, isRunning, status, message? }
 *
 * # follow: true waits, in a lane
 *
 * The answer comes when the job has ended. A lane has no time limit, so when the
 * job has been quiet for 45 minutes the answer comes with the job still running,
 * and `message` asks the agent what to do. Waiting on is the same call again. See
 * `workspaces/lane-command.ts`. Whose job it is does not change: one that another run
 * started does not end with the run that waits for it. In other runs, whose tools have a time limit, and
 * outside a run the flag does nothing: one snapshot, at once.
 *
 * @module lib/tools/native/ssh-tail
 */

import { reads } from '../tool-annotations';
import type {
  NativeToolDefinition,
  NativeMcpResult,
  NativeToolContext,
} from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { findJob, isJobOf } from '../../run/background-jobs';
import { runControlRegistry } from '../../run/RunControlRegistry';
import { laneFor } from '../../run/lane';
import { LaneCommand } from '../../workspaces/lane-command';
import { jobCommand, JOB_LIVES, lastOf, parseStart, readLast } from './_job-script';
import { saveNewJob, updateJob, type AsyncJobMetadata } from './_job-store';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

const DEFAULT_LINES = 50;
const MAX_LINES = 10_000;
/** Of each stream. Both, with the state, have to fit into the 64 KB a connector passes on. */
const MAX_BYTES = 30_000;

interface SshTailArgs {
  environmentId?: string;
  jobId?: string;
  lines?: number;
  follow?: boolean;
}

function validationError(message: string, code = 'VALIDATION'): NativeMcpResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ success: false, error: message, code }),
      },
    ],
    isError: true,
  };
}

function resolveUserId(context: NativeToolContext): string {
  const state = (context?.state ?? {}) as AnyObject;
  // Delegated caller identity first (run-as-caller): SSH session ownership
  // must follow the identity whose environment/credentials opened it.
  return String(state.callerUserId || state?.data?.callerUserId || state.userId || state?.data?.userId || '');
}

/**
 * Sentinel separators used to split the composite SSH output. Pairs of NUL
 * bytes flank an ASCII tag. We use NUL because shell `tail`/`cat` won't
 * naturally emit them (binary terminal/log output is rare and our
 * coding-agent tools work against text files).
 */
const TAG_STDERR = '\0\0STDERR\0\0';
const TAG_ALIVE = '\0\0ALIVE\0\0';
const TAG_EXIT = '\0\0EXIT\0\0';

/**
 * Build the composite read script. Echoes happen via printf `\0\0TAG\0\0`
 * because plain `echo` will quote-mangle the NULs on some shells. printf is
 * portable.
 *
 * A stream file that does not exist yet reads as empty: an agent might race the
 * wrapper and call ssh_tail before the redirect targets are even created. Any
 * other failed read ends the script there, so the later sections are missing.
 */
function buildReadScript(job: AsyncJobMetadata, lines: number): string {
  const { jobId } = job;
  const outFile = `/tmp/${jobId}_out`;
  const errFile = `/tmp/${jobId}_err`;
  const exitFile = `/tmp/${jobId}_exit`;
  // printf with \0 produces literal NUL bytes; the surrounding quoting keeps
  // bash from interpreting any of the tag characters.
  const sep = (label: string) => `printf '\\0\\0${label}\\0\\0'`;
  const read = (file: string) =>
    `{ [ ! -e ${file} ] || { ${lastOf(file, lines, MAX_BYTES)}; [ "\${PIPESTATUS[0]}" = 0 ]; }; }`;
  // The exit code last: a job that ends in between has written it by then.
  return jobCommand(job, [
    read(outFile),
    sep('STDERR'),
    read(errFile),
    sep('ALIVE'),
    JOB_LIVES,
    sep('EXIT'),
    `{ [ ! -s ${exitFile} ] && echo NONE || cat ${exitFile} 2>/dev/null; }`,
  ].join(' && '));
}

/** The sections of a complete answer. Anything else says nothing about the job. */
function parseReadOutput(raw: string): { stdout: string; stderr: string; truncated: boolean; isRunning: boolean; exitCodeRaw: string } | null {
  // From the end: the state comes last, and the output may contain anything.
  const [beforeExit, exit] = splitLast(raw, TAG_EXIT);
  const [beforeAlive, alive] = splitLast(beforeExit, TAG_ALIVE);
  const [stdout, stderr] = splitLast(beforeAlive, TAG_STDERR);
  if (stderr === null || !/^[01]\r?\n$/.test(alive ?? '') || !/^(?:NONE|\d+)\r?\n$/.test(exit ?? '')) return null;
  const exitCodeRaw = exit!.trim();
  const [out, err] = [stdout, stderr].map((text) => readLast(text, MAX_BYTES));
  return { stdout: out.text, stderr: err.text, truncated: out.cut || err.cut, isRunning: alive!.startsWith('1') && exitCodeRaw === 'NONE', exitCodeRaw };
}

function splitLast(text: string, tag: string): [string, string | null] {
  const at = text.lastIndexOf(tag);
  return at < 0 ? [text, null] : [text.slice(0, at), text.slice(at + tag.length)];
}

const sshTail: NativeToolDefinition = {
  annotations: reads(),
  description:
    'Read the most recent stdout/stderr lines and run/exit status of a job started by ssh_run_async. Running means: a process of the job is alive. A job that leaves something running in the background counts as running until that has ended, and shows its exit code then. Default lines=50, and at most the last 30,000 bytes of each stream (then truncated: true). Returns { stdout, stderr, exitCode?, isRunning, status }. Updates the per-environment job index in Redis when a freshly-detected exit is observed.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'ID of the managed Environment the job was started on.',
      },
      jobId: {
        type: 'string',
        description: 'Job ID returned by ssh_run_async.',
      },
      lines: {
        type: 'integer',
        description: 'How many recent lines of stdout/stderr to return (1-10000). Default 50.',
        default: DEFAULT_LINES,
        minimum: 1,
        maximum: MAX_LINES,
      },
      follow: {
        type: 'boolean',
        description: 'In a lane: wait until the job has ended instead of answering at once. A job that is quiet for 45 minutes goes on, and the answer asks you what to do; to wait on, call this again, as often as you want. Elsewhere it does nothing.',
        default: false,
      },
    },
    required: ['environmentId', 'jobId'],
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = (rawArgs ?? {}) as SshTailArgs;

    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }
    if (!args.jobId || typeof args.jobId !== 'string') {
      return validationError('jobId is required and must be a string');
    }

    let lines = DEFAULT_LINES;
    if (args.lines !== undefined) {
      if (typeof args.lines !== 'number' || !Number.isInteger(args.lines)) {
        return validationError('lines must be an integer when provided');
      }
      if (args.lines < 1 || args.lines > MAX_LINES) {
        return validationError(`lines must be between 1 and ${MAX_LINES}`);
      }
      lines = args.lines;
    }

    if (args.follow !== undefined && typeof args.follow !== 'boolean') {
      return validationError('follow must be a boolean when provided');
    }

    const userId = resolveUserId(context);
    if (!userId) {
      return validationError(
        'ssh_tail requires a userId in graph state — got empty.',
        'MISSING_USER',
      );
    }

    const { environmentId, jobId } = args;

    // ── Look up the job in Redis to get its PID ─────────────────────────────
    // We need the PID and start time to know its process. The job hash entry
    // also gives us the original metadata so we can fold updated status back
    // without a fresh exec.
    const runId = context?.runId ?? (context?.state as AnyObject | undefined)?.runId;
    const meta = await findJob(environmentId, jobId, runId);
    if (!meta) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Job ${jobId} not found for environment ${environmentId}. It may have been cleaned up (24h TTL) or never existed.`,
            code: 'JOB_NOT_FOUND',
            environmentId,
            jobId,
          }),
        }],
        isError: true,
      };
    }

    // ── Resolve env + acquire pooled session ────────────────────────────────
    let envDoc, sshKey;
    try {
      const resolved = await loadAndResolveEnvironment(environmentId, userId);
      envDoc = resolved.env;
      sshKey = resolved.sshKey;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ success: false, error: msg, code, environmentId }),
        }],
        isError: true,
      };
    }

    let session;
    try {
      session = await environmentManager.acquire(envDoc, sshKey, userId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Failed to acquire environment session: ${msg}`,
            code: 'ACQUIRE_FAILED',
            environmentId,
          }),
        }],
        isError: true,
      };
    }

    // ── In a lane: wait first ───────────────────────────────────────────────
    const lane = args.follow ? laneFor(runId) : undefined;
    let question: string | undefined;
    if (lane && !meta.pid && meta.status === 'running') {
      // The answer to its start was lost. Its own file has the number.
      const file = await session.exec(`cat /tmp/${jobId}_pid`, { timeout: 15_000, alongside: true }).catch(() => null);
      Object.assign(meta, parseStart(file?.stdout ?? ''));
    }
    if (lane && meta.pid && meta.status === 'running') {
      const job = lane.commands.get(jobId) as LaneCommand | undefined
        ?? new LaneCommand(lane, session, jobId, meta.pid, meta.command, Date.parse(meta.startedAt), meta.startTime);
      job.group = true;
      job.session = session; // the one it began with can be closed by now
      const mine = await isJobOf(runId, jobId);
      const signals = [context?.abortSignal, runControlRegistry.get(runId)?.controller.signal].filter((s) => !!s);
      try {
        if (!await job.wait({ signal: AbortSignal.any(signals) })) {
          question = job.question(mine && !!meta.fromCommand);
          // The record lasts for 24 h, and the agent may wait for days.
          await saveNewJob(environmentId, meta, mine && !meta.outliveRun ? runId : null).catch(() => {});
        }
      } catch (err: unknown) {
        console.warn(`[ssh_tail] The wait for env=${environmentId} job=${jobId} ended early:`, err instanceof Error ? err.message : err);
        return validationError(`The wait for job ${jobId} was interrupted.`, 'KILLED_BY_INTERRUPT');
      }
    }

    // ── Composite read ──────────────────────────────────────────────────────
    let composite;
    try {
      composite = await session.exec(buildReadScript(meta, lines), {
        timeout: 30_000,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Read script failed: ${msg}`,
            code: 'READ_FAILED',
            environmentId,
            jobId,
          }),
        }],
        isError: true,
      };
    }

    const parsed = parseReadOutput(composite.stdout);
    if (!parsed) {
      console.warn(`[ssh_tail] Incomplete read (exit ${composite.exitCode}) for env=${environmentId} job=${jobId}`);
      return validationError(
        `The state of job ${jobId} is not known: its files could not be read, or the answer ended early. Ask again.`,
        'STATE_UNKNOWN',
      );
    }

    // ── Resolve exitCode ────────────────────────────────────────────────────
    // The exit-code file may legitimately not yet exist (cat returned NONE),
    // OR may contain a stale code from a previous job (shouldn't happen because
    // we mint a unique jobId per call, but defensive).
    let exitCode: number | null | undefined = undefined;
    if (parsed.exitCodeRaw && parsed.exitCodeRaw !== 'NONE') {
      const n = Number.parseInt(parsed.exitCodeRaw.trim(), 10);
      if (Number.isFinite(n)) exitCode = n;
    }

    // ── Reconcile status back to Redis if the job has exited ────────────────
    let statusUpdate: 'exited' | undefined;
    if (!parsed.isRunning && meta.status === 'running') {
      // First poll that observes the exit. Update the hash so ssh_jobs
      // reflects it without asking the machine.
      statusUpdate = 'exited';
      await updateJob(environmentId, {
        ...meta,
        status: 'exited',
        exitCode: exitCode ?? null,
        exitedAt: new Date().toISOString(),
      });
    } else if (!parsed.isRunning && meta.status !== 'running') {
      // Job was already known to be exited — preserve the recorded exitCode.
      // Only fall back to the freshly-read one if the recorded one is missing.
      if (exitCode === undefined && typeof meta.exitCode === 'number') {
        exitCode = meta.exitCode;
      }
    }

    const status: 'running' | 'exited' | 'killed' = parsed.isRunning
      ? 'running'
      : (statusUpdate ?? meta.status);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          ...(question && parsed.isRunning ? { message: question } : {}),
          jobId,
          environmentId,
          stdout: parsed.stdout,
          stderr: parsed.stderr,
          ...(parsed.truncated ? { truncated: true } : {}),
          isRunning: parsed.isRunning,
          // Only include exitCode key when we actually have one — avoids
          // misleading callers into thinking exitCode=null === "still running".
          ...(exitCode !== undefined ? { exitCode } : {}),
          status,
          pid: meta.pid,
          ...(!parsed.isRunning && exitCode === undefined
            ? { note: 'The job is gone and left no exit code: it was killed from outside, its machine was restarted, or its files in /tmp were removed or could not be written (a full disk).' }
            : {}),
        }),
      }],
    };
  },
};

export default sshTail;
// See ssh-run-async.ts footer for the CJS-shim explanation. Same pattern
// here — registry uses `.default || X` so the standard TS CJS output works.
