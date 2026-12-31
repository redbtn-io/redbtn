/**
 * ssh_run_async — Native System Tool (Env Phase D — process pack)
 *
 * Kick off a long-running shell command on a managed Environment without
 * waiting for it to finish. Returns a `jobId` immediately; the command keeps
 * running on the remote host. Use `ssh_tail` to inspect output, `ssh_kill`
 * to terminate, and `ssh_jobs` to enumerate.
 *
 * # Why this exists
 *
 * The default `ssh_shell` blocks until the remote process exits. That's the
 * right semantic for short commands (build, test, deploy). Long-running
 * commands (`npm run dev`, `tail -f`, model inference, training jobs) need a
 * fire-and-forget pattern: launch on the remote, get a handle, check on it
 * later. That's the process-pack contract.
 *
 * # How it works on the remote
 *
 * File-backed instead of in-memory streaming (ENVIRONMENT-HANDOFF.md §2 Phase D
 * and §4.2). A small bash, the leader, gets a session and process group of its
 * own, runs the command under `nohup` with its output in `/tmp/<jobId>_out` and
 * `_err`, and once nothing is left in that group writes the exit code to
 * `/tmp/<jobId>_exit`. The scripts and the reasons behind them are in
 * `_job-script.ts`.
 *
 * The call returns once the leader has said its process number and start time,
 * so `success` means the job is there, and `ssh_kill` can end the whole group
 * without ever hitting a process that got the same number later.
 *
 * The source of truth IS the remote filesystem: any worker can call `ssh_tail`
 * and read the same files, and worker restarts don't lose any state.
 *
 * # Job metadata in Redis
 *
 * A per-environment job index (`env:{envId}:jobs`, 24h TTL) says which jobs
 * there are and where to look; a per-run one says what ends with the run
 * (`_job-store.ts`).
 *
 * # Cancelling the run
 *
 * A cancelled run takes its jobs with it (`lib/run/background-jobs.ts`), except
 * those started with `outliveRun: true`. A run that ends by itself leaves them
 * (but not in the workspace that a lane gives back), and so do a steer and a
 * restart of the worker: the run that goes on has them.
 * Cancelled while the job is being started: the command is not sent any more, or
 * the job is ended as soon as the start has answered.
 *
 * # Inputs / outputs
 *
 *   Input:   { environmentId, command, cwd?, env?, outliveRun? }
 *   Output:  { jobId, startedAt }   (on success)
 *            { isError: true, ... } (on failure)
 *
 * # Errors surface as tool errors (isError:true)
 *
 *   - Bad input (missing environmentId/command, wrong types) → VALIDATION
 *   - userId missing in graph state → MISSING_USER
 *   - Environment lookup / access / secret resolution failures pass through
 *     with their original code (ENV_NOT_FOUND, ENV_ACCESS_DENIED, ...)
 *   - Manager.acquire failure → ACQUIRE_FAILED
 *   - Remote exec failure (couldn't even start the wrapper) → EXEC_FAILED. When
 *     the answer was lost the job may be there: then `jobId` comes with it
 *   - The run was cancelled meanwhile → RUN_CANCELLED
 *   - Bad PID returned (non-numeric, empty) → BAD_PID
 *
 * @module lib/tools/native/ssh-run-async
 */

import { destroys } from '../tool-annotations';
import { randomBytes } from 'crypto';
import type {
  NativeToolDefinition,
  NativeMcpResult,
  NativeToolContext,
} from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { runControlRegistry } from '../../run/RunControlRegistry';
import { endJobs, endsWithRun } from '../../run/background-jobs';
import { inOwnContainer } from '../../run/lane';
import { parseStart, shQuote, startCommand } from './_job-script';
import { saveNewJob, type AsyncJobMetadata } from './_job-store';

export {
  jobsHashKey,
  getRedisClient,
  __setRedisClientForTests,
  type AsyncJobMetadata,
} from './_job-store';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/** Standard nanoid URL-safe alphabet (matches generate-id.ts). */
const NANOID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/**
 * Build a fresh job ID. Format: `job_<8 chars>` — 8 chars from a 64-symbol
 * alphabet gives ~48 bits of entropy, comfortably collision-free for any
 * realistic per-environment job count (you'd need millions of concurrent
 * jobs in a single environment for a birthday-paradox collision).
 *
 * Implementation matches `generate-id.ts` so output looks consistent across
 * the toolbox.
 */
function makeJobId(): string {
  const bytes = randomBytes(8);
  let id = '';
  for (let i = 0; i < bytes.length; i++) {
    id += NANOID_ALPHABET[bytes[i] & 0x3f];
  }
  return `job_${id}`;
}

interface SshRunAsyncArgs {
  environmentId?: string;
  command?: string;
  cwd?: string;
  env?: Record<string, string>;
  outliveRun?: boolean;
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

/**
 * Resolve userId from the graph state root, falling back to nested data
 * (mirrors the helper used by ssh-shell/ssh-copy).
 */
function resolveUserId(context: NativeToolContext): string {
  const state = (context?.state ?? {}) as AnyObject;
  // Delegated caller identity first (run-as-caller): SSH session ownership
  // must follow the identity whose environment/credentials opened it.
  return String(state.callerUserId || state?.data?.callerUserId || state.userId || state?.data?.userId || '');
}

/** What the job's shell runs. No `cd` unless a cwd was given, so `~` keeps its meaning. */
function jobBody(command: string, cwd: string | undefined, env: Record<string, string> | undefined): string {
  let body = command;
  if (env && Object.keys(env).length > 0) {
    const envExports = Object.entries(env)
      .map(([k, v]) => `export ${k}=${shQuote(String(v))}`)
      .join(' && ');
    body = `${envExports} && ${body}`;
  }
  return cwd ? `cd ${shQuote(cwd)} && ${body}` : body;
}

const sshRunAsync: NativeToolDefinition = {
  annotations: destroys(),
  description:
    'Start a long-running shell command on a managed Environment without waiting for it to finish. Returns { jobId, startedAt } immediately. Use ssh_tail to inspect output, ssh_kill to terminate, ssh_jobs to enumerate. The command runs under nohup in a process group of its own, with stdout/stderr captured to /tmp/<jobId>_out and /tmp/<jobId>_err on the remote — survives SSH drops. Cancelling the run ends the job while it runs, and so does the end of a lane that gives its workspace back, unless outliveRun is set. The job counts as running until the last process in its group has ended. Needs bash on the machine: not covered is one whose shell is PowerShell.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description:
          'ID of a managed Environment configured under /api/v1/environments. Required.',
      },
      command: {
        type: 'string',
        description: 'Shell command to execute on the remote machine.',
      },
      cwd: {
        type: 'string',
        description:
          'Working directory on the remote machine. If set, the wrapper prefixes the command with `cd <dir> && `.',
      },
      env: {
        type: 'object',
        description: 'Environment variables to export before running the command.',
        default: {},
      },
      outliveRun: {
        type: 'boolean',
        description: 'Keep the job running when this run is cancelled. Default false: cancelling the run ends it.',
        default: false,
      },
    },
    required: ['environmentId', 'command'],
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = (rawArgs ?? {}) as SshRunAsyncArgs;

    // ── Validation ──────────────────────────────────────────────────────────
    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }
    if (!args.command || typeof args.command !== 'string') {
      return validationError('command is required and must be a string');
    }
    if (args.cwd !== undefined && typeof args.cwd !== 'string') {
      return validationError('cwd must be a string when provided');
    }
    if (
      args.env !== undefined &&
      args.env !== null &&
      (typeof args.env !== 'object' || Array.isArray(args.env))
    ) {
      return validationError('env must be an object when provided');
    }
    if (args.outliveRun !== undefined && typeof args.outliveRun !== 'boolean') {
      return validationError('outliveRun must be a boolean when provided');
    }

    const userId = resolveUserId(context);
    if (!userId) {
      return validationError(
        'ssh_run_async requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.',
        'MISSING_USER',
      );
    }

    const { environmentId, command, cwd, env } = args;
    const outliveRun = args.outliveRun === true;
    const publisher = context?.publisher || null;
    const nodeId = context?.nodeId || 'ssh_run_async';
    const runId = context?.runId || null;
    const run = runControlRegistry.get(runId ?? undefined);
    const cancelled = () => !outliveRun && endsWithRun(runId, run);
    const everything = inOwnContainer(runId, environmentId); // now: a cancel closes the lane

    console.log(`[ssh_run_async] env=${environmentId} cmd: ${command.substring(0, 200)}${command.length > 200 ? '...' : ''}`);
    if (runId) console.log(`[ssh_run_async] Run: ${runId}, Node: ${nodeId}, User: ${userId}`);

    // ── Load + access-check + secret-resolve ────────────────────────────────
    let envDoc, sshKey;
    try {
      const resolved = await loadAndResolveEnvironment(environmentId, userId);
      envDoc = resolved.env;
      sshKey = resolved.sshKey;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
      console.error(`[ssh_run_async] Environment resolution failed for ${environmentId}: ${msg}`);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ success: false, error: msg, code, environmentId }),
        }],
        isError: true,
      };
    }

    // ── Acquire pooled session ──────────────────────────────────────────────
    let session;
    try {
      session = await environmentManager.acquire(envDoc, sshKey, userId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[ssh_run_async] EnvironmentManager.acquire failed for ${environmentId}: ${msg}`);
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

    if (cancelled()) {
      return validationError('The run was cancelled, so the job was not started.', 'RUN_CANCELLED');
    }

    // ── Mint the jobId, build the wrapper, exec it ──────────────────────────
    const jobId = makeJobId();
    const startedAt = new Date().toISOString();
    const wrapper = startCommand(jobId, jobBody(command, cwd, env));
    const meta: AsyncJobMetadata = {
      jobId,
      command,
      cwd,
      env,
      startedAt,
      status: 'running',
      userId,
      ...(outliveRun ? { outliveRun } : {}),
    };

    /** From here on others can find the job, also a cancel of the run. */
    const remember = async (): Promise<void> => {
      if (run && !outliveRun) (run.backgroundJobs ??= new Map()).set(jobId, { environmentId, meta });
      // Best-effort. If Redis is unavailable, the job still ran and ends with
      // its run. ssh_tail, ssh_kill and ssh_jobs would just miss it.
      try {
        await saveNewJob(environmentId, meta, outliveRun ? null : runId);
      } catch (redisErr: unknown) {
        const msg = redisErr instanceof Error ? redisErr.message : String(redisErr);
        console.warn(`[ssh_run_async] Redis stash failed (job ${jobId} still launched): ${msg}`);
      }
    };

    /** The run was cancelled while the job was being started: nobody waits for it. */
    const endAgain = async (): Promise<NativeMcpResult> => {
      const end = await endJobs(session, environmentId, [meta], everything).then((ends) => ends?.get(jobId), () => undefined);
      const gone = !!end && !end.isRunning && end.remaining.length === 0;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: gone
              ? 'The run was cancelled while the job was being started. The job was ended.'
              : 'The run was cancelled while the job was being started. The job may still be running.',
            code: 'RUN_CANCELLED',
            environmentId,
            jobId,
            gone,
          }),
        }],
        isError: true,
      };
    };

    if (publisher) {
      try {
        (publisher as AnyObject).publish({
          type: 'tool_start',
          nodeId,
          data: {
            tool: 'ssh_run_async',
            environmentId,
            host: envDoc.host,
            user: envDoc.user,
            command: command.substring(0, 200),
            jobId,
            timestamp: Date.now(),
          },
        });
      } catch (pubErr: unknown) {
        const msg = pubErr instanceof Error ? pubErr.message : String(pubErr);
        console.warn('[ssh_run_async] Failed to publish tool_start:', msg);
      }
    }

    try {
      const result = await session.exec(wrapper, {
        // No cwd here — cwd is baked into the wrapper body. We do NOT want
        // session.exec to ALSO `cd ...` because we already did.
        env: undefined,
        // Wrapper itself is instant; if it doesn't return within 30 seconds
        // something is very wrong. The user command keeps running regardless.
        timeout: 30_000,
      });

      if (result.exitCode !== 0) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: false,
              error: `Wrapper exec returned non-zero exit code (${result.exitCode}). stderr: ${result.stderr.substring(0, 500)}`,
              code: 'EXEC_FAILED',
              environmentId,
            }),
          }],
          isError: true,
        };
      }

      const started = parseStart(result.stdout);
      if (!started) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: false,
              error: `Wrapper returned non-numeric PID: ${JSON.stringify(result.stdout.trim().substring(0, 200))}`,
              code: 'BAD_PID',
              environmentId,
              stdout: result.stdout.substring(0, 200),
              stderr: result.stderr.substring(0, 200),
            }),
          }],
          isError: true,
        };
      }
      Object.assign(meta, started);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[ssh_run_async] Wrapper exec failed for env=${environmentId}: ${msg}`);
      const mayHaveRun = (err as { mayHaveRun?: boolean })?.mayHaveRun;
      // Unless it certainly never got there, the job may be running with nobody
      // knowing its number. Its own file on the machine has it.
      if (mayHaveRun !== false) {
        const saved = remember();
        if (cancelled()) return endAgain();
        await saved;
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: msg,
            code: 'EXEC_FAILED',
            mayHaveRun,
            ...(mayHaveRun !== false ? { jobId, note: 'The job may have started. Ask ssh_tail for this jobId before you start it again.' } : {}),
            environmentId,
          }),
        }],
        isError: true,
      };
    }

    const saved = remember();
    if (cancelled()) return endAgain();
    await saved;

    console.log(`[ssh_run_async] env=${environmentId} jobId=${jobId} pid=${meta.pid} launched`);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          jobId,
          startedAt,
          pid: meta.pid,
          environmentId,
        }),
      }],
    };
  },
};

export default sshRunAsync;
// NB: we deliberately do NOT do `module.exports = sshRunAsync` here — that's
// the pattern used by tools that have NO named exports beyond the default
// (ssh-shell, ssh-copy, etc). This module exports a handful of helpers
// (jobsHashKey, getRedisClient, AsyncJobMetadata, __setRedisClientForTests)
// that the sibling process-pack tools import. Overwriting module.exports
// with the tool def would clobber those helpers when the file is loaded via
// require() from compiled JS. The native-registry already calls
// `sshRunAsync.default || sshRunAsync` so the absence of the CJS shim is
// fine — TypeScript's `export default` compiles to `exports.default = ...`
// in CJS output, which is exactly what the registry expects.
