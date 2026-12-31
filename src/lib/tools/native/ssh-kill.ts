/**
 * ssh_kill — Native System Tool (Env Phase D — process pack)
 *
 * End a job started by `ssh_run_async`, or deliver a signal to it.
 *
 * # How
 *
 * 1. Look up the job in the Redis hash.
 * 2. On its machine (`END` in `_job-script.ts`): signal the job's whole process
 *    group and everything that descends from it, wait up to 5 s, send KILL to
 *    what is left, and look again.
 * 3. Update the job's hash entry with what was seen.
 *
 * `TERM` (default), `KILL`, `INT` and `QUIT` end the job this way. `HUP`, `USR1`
 * and `USR2` mean something else to most programs, so they are only delivered.
 *
 * # What the answer says
 *
 * What was seen after the last look, not what was asked for: `gone`, the numbers
 * that `ended`, the processes `remaining` (then the call is an error,
 * `STILL_RUNNING`), and those `leftAlone`: they moved to a group of their own, or
 * nothing proves that they belong to the job. A job that had already ended keeps
 * its status and exit code and is a success.
 *
 * A job of an older version shares its connector's group and has no recorded
 * start time. It is ended through its children, and `note` says so.
 *
 * # Inputs / outputs
 *
 *   Input:   { environmentId, jobId, signal? (default 'TERM') }
 *   Output:  { ok, gone, processWasRunning, exitCode?, ended, remaining, ... }
 *
 * # Allowed signals
 *
 * `'TERM' | 'KILL' | 'INT' | 'HUP' | 'QUIT' | 'USR1' | 'USR2'`. We
 * deliberately constrain the set to the common, safe signals — accepting
 * arbitrary strings would let an LLM agent send malformed signals like
 * `'-9; rm -rf /'`. The validation also rejects numeric signals (e.g. `9`)
 * because the JSON Schema declares the field as a string with an enum.
 *
 * @module lib/tools/native/ssh-kill
 */

import { destroys } from '../tool-annotations';
import type {
  NativeToolDefinition,
  NativeMcpResult,
  NativeToolContext,
} from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { endJobs, JOB_KILL_AFTER_SECONDS } from '../../run/background-jobs';
import { isJobId } from './_job-script';
import { jobsHashKey, getRedisClient, type AsyncJobMetadata } from './_job-store';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

const ALLOWED_SIGNALS = ['TERM', 'KILL', 'INT', 'HUP', 'QUIT', 'USR1', 'USR2'] as const;
type AllowedSignal = (typeof ALLOWED_SIGNALS)[number];
const DEFAULT_SIGNAL: AllowedSignal = 'TERM';
/** These ask a program for something. The others are meant to end it. */
const ONLY_DELIVERED: readonly AllowedSignal[] = ['HUP', 'USR1', 'USR2'];

interface SshKillArgs {
  environmentId?: string;
  jobId?: string;
  signal?: string;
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

const sshKill: NativeToolDefinition = {
  annotations: destroys(),
  description:
    'End a job started by ssh_run_async, with all its child processes: signal TERM (default, graceful), INT, QUIT or KILL, then KILL for what is still there after 5 s, then a check. The answer says what is gone and what is not. HUP, USR1 and USR2 are only delivered. Idempotent — succeeds when the job has already ended.',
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
      signal: {
        type: 'string',
        enum: [...ALLOWED_SIGNALS],
        description: 'Signal name to send. Default TERM (graceful, KILL follows after 5 s). Use KILL for forced shutdown.',
        default: DEFAULT_SIGNAL,
      },
    },
    required: ['environmentId', 'jobId'],
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = (rawArgs ?? {}) as SshKillArgs;

    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }
    if (!args.jobId || typeof args.jobId !== 'string') {
      return validationError('jobId is required and must be a string');
    }

    let signal: AllowedSignal = DEFAULT_SIGNAL;
    if (args.signal !== undefined) {
      if (typeof args.signal !== 'string') {
        return validationError('signal must be a string when provided');
      }
      // Strip a leading SIG prefix if present — `kill -SIGTERM` and
      // `kill -TERM` both work but the unix convention is the short form.
      const normalized = args.signal.toUpperCase().replace(/^SIG/, '');
      if (!(ALLOWED_SIGNALS as readonly string[]).includes(normalized)) {
        return validationError(
          `signal must be one of: ${ALLOWED_SIGNALS.join(', ')} (got ${args.signal})`,
        );
      }
      signal = normalized as AllowedSignal;
    }

    const userId = resolveUserId(context);
    if (!userId) {
      return validationError(
        'ssh_kill requires a userId in graph state — got empty.',
        'MISSING_USER',
      );
    }

    const { environmentId, jobId } = args;

    // ── Look up PID ─────────────────────────────────────────────────────────
    let meta: AsyncJobMetadata | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const redis: any = await getRedisClient();
      const raw = await redis.hget(jobsHashKey(environmentId), jobId);
      if (raw && isJobId(jobId)) {
        meta = { ...(JSON.parse(raw) as AsyncJobMetadata), jobId };
      }
    } catch (redisErr: unknown) {
      const msg = redisErr instanceof Error ? redisErr.message : String(redisErr);
      console.warn(`[ssh_kill] Redis lookup failed for env=${environmentId} job=${jobId}: ${msg}`);
    }

    if (!meta) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Job ${jobId} not found for environment ${environmentId}.`,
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

    // ── Signal, wait, look again ────────────────────────────────────────────
    const ending = !ONLY_DELIVERED.includes(signal);
    let ends;
    try {
      ends = await endJobs(session, environmentId, [meta], signal, ending ? JOB_KILL_AFTER_SECONDS : null);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Kill command exec failed: ${msg}`,
            code: 'KILL_FAILED',
            mayHaveRun: (err as { mayHaveRun?: boolean })?.mayHaveRun,
            environmentId,
            jobId,
          }),
        }],
        isError: true,
      };
    }
    const end = ends?.get(jobId);
    if (!end) {
      return validationError(
        `The signal may have been sent, but the answer for job ${jobId} was cut short, so nobody knows what is left of it. Ask again.`,
        'STATE_UNKNOWN',
      );
    }

    const gone = !end.isRunning && end.remaining.length === 0;
    const ok = gone || !ending;
    const notes = [
      !end.started && 'The job had not started on the machine.' + (ending ? ' It will not start any more.' : ''),
      end.started && !meta.startTime && meta.pid > 0 &&
        'Started by an older version, without a process group of its own: ended through its child processes, as far as they could be found.',
      end.leftAlone.length > 0 && 'The processes in leftAlone were not signalled and are still running.',
    ].filter(Boolean);
    console.log(`[ssh_kill] env=${environmentId} jobId=${jobId} pid=${meta.pid} signal=${signal} wasRunning=${end.wasRunning} gone=${gone} ended=${end.ended.length} remaining=${end.remaining.length}`);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: ok,
          ok,
          ...(ok ? {} : { error: `Job ${jobId} is not gone: ${end.remaining.length} process(es) are still there, also after KILL.`, code: 'STILL_RUNNING' }),
          gone,
          ...(gone ? { terminatedAt: new Date().toISOString() } : {}),
          jobId,
          environmentId,
          signal,
          pid: meta.pid,
          processWasRunning: end.wasRunning,
          ...(end.exitCode !== null ? { exitCode: end.exitCode } : {}),
          ended: end.ended,
          remaining: end.remaining,
          ...(end.leftAlone.length ? { leftAlone: end.leftAlone } : {}),
          ...(notes.length ? { note: notes.join(' ') } : {}),
        }),
      }],
      ...(ok ? {} : { isError: true }),
    };
  },
};

export default sshKill;
// See ssh-run-async.ts footer for the CJS-shim explanation.
