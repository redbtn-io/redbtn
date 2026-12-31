/**
 * Run Command — Environment-scoped shell execution
 *
 * Execute a shell command on a managed Environment. SSH details are handled
 * transparently by the engine — the LLM only needs to supply the command.
 *
 * # environmentId resolution order
 *
 * 1. `args.environmentId` — explicit per-call override (uncommon; useful for
 *    multi-environment graphs that switch targets mid-run)
 * 2. `context.state.data.environmentId` — the normal case: set once by the
 *    graph's preflight/setup node and reused by every subsequent tool call.
 *    The LLM never has to pass it.
 *
 * This pattern mirrors how `read_file`, `write_file`, etc. work — the tool
 * enforces the environmentId requirement at the handler level, but the graph
 * author injects the value into state so the LLM doesn't have to manage it.
 *
 * # Relationship to ssh_shell
 *
 * `run_command` is the high-level, environment-aware shell tool for use in
 * coding-agent graphs. `ssh_shell` is the lower-level, full-credential
 * version for one-shot or inline-SSH-credential use cases. For sustained
 * coding work, prefer `run_command` — it hides SSH from the LLM, reads the
 * environmentId from state, and routes through the same pooled
 * EnvironmentSession (no per-call handshake).
 *
 * # Output
 *
 * Returns the same `{ success, exitCode, stdout, stderr, durationMs }` shape
 * as `ssh_shell` so callers that switch between the two see identical output.
 *
 * # Timeout
 *
 * `timeout` defaults to `DEFAULT_TIMEOUT_MS` (10 minutes, overridable per
 * deployment with `RUN_COMMAND_DEFAULT_TIMEOUT_MS`) when the caller omits it.
 *
 * It used to default to "no timeout at all". That was never literally forever:
 * `toolExecutor` already wraps every native tool step in a 30-minute idle
 * watchdog (`NATIVE_TOOL_IDLE_TIMEOUT_MS`) that kills the step and the remote
 * process group, so the real prior behaviour was "unbounded up to 30 minutes",
 * not "unbounded". Leaning on that watchdog is still a bad deal, which is why a
 * default exists: one command that never returns (an interactive prompt, a dev
 * server, a `read` waiting on stdin) holds the pooled session's serialized op
 * chain, burns the run's ENTIRE step budget, and then surfaces as a generic
 * step-level idle kill that names no command. A default well inside the
 * watchdog fails this one command loudly and leaves the step alive to react.
 *
 * So the default has to sit between two walls: comfortably UNDER the 30-minute
 * watchdog (so `run_command` reports the timeout, with the command in it), and
 * comfortably OVER the slow-but-normal call — `npm ci`, `docker build` and a
 * large `git clone` all run past two minutes routinely, and killing those
 * mid-write is a worse failure than waiting. Callers that need longer still
 * pass `timeout` explicitly; anything genuinely long-running belongs in
 * `ssh_run_async`.
 *
 * # In a lane
 *
 * No default timeout. A command that has been quiet for 45 minutes, or has used
 * the processor for 4 hours without output, is not ended: the call answers with
 * `isRunning: true` and a `jobId`, and the agent goes on waiting (`ssh_tail` with
 * `follow`), looks at its output, or ends it (`ssh_kill`). See `lane-command.ts`.
 * `note` says what the exit code and the output do not: that the shell was killed and
 * there is no code, that the command's files were removed, that the disk is full.
 *
 * # What is left of an ended command
 *
 * Over SSH the session ends the command's whole process group. A push connector
 * up to 0.0.17 does not: at a timeout it kills only the shell it started, a cancel
 * it does not know, and the command goes on in the connector's own group. A newer
 * one ends the group, but not what has left it (`timeout`, `setsid`). So a command
 * there carries a mark in its environment, and when it is overdue or was ended, its
 * processes are found by that and ended (`_job-script.ts`).
 *
 * Its living descendants end, and a daemon that has become independent of it does not:
 * others may use it by now. It is listed in `leftAlone`. The two can only be told apart
 * while the command lives. So at a cancel its processes are ended before the connector
 * hears of it, and shortly before a timeout they are looked at. In a lane nothing of
 * this is needed, and in a lane's own container a daemon ends too.
 *
 * Not covered with such an old connector: a machine without `/proc` (macOS), where
 * the mark cannot be read, and PowerShell, where the script cannot run.
 */

import { laneCommand, type LaneResult } from '../../workspaces/lane-command';
import { laneFor } from '../../run/lane';
import { destroys } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import type { ExecOptions } from '../../environments/types';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { randomBytes } from 'crypto';
import { resolveRunUserIdOrEmpty } from './_run-identity';
import { endCommand, JOB_MARK, LEFT_ALONE, parseEnd, type JobEnd } from './_job-script';
import { saveNewJob, type AsyncJobMetadata } from './_job-store';
import { endAtOnce } from '../../run/background-jobs';
import { runControlRegistry, waitAtMost } from '../../run/RunControlRegistry';
import { outputCounts } from '../../run/waiting';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/**
 * Fallback used when `RUN_COMMAND_DEFAULT_TIMEOUT_MS` is unset or unusable, in ms.
 *
 * 10 minutes: long enough for the slow-but-normal call (`npm ci`, `docker
 * build`, a big `git clone`) and a third of `toolExecutor`'s 30-minute native
 * tool-step idle watchdog, so a timeout here is reported by THIS tool, naming
 * the command, instead of arriving later as a generic step-level kill.
 */
const FALLBACK_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Default hard timeout applied when the caller omits `timeout`, in ms.
 *
 * Externalised so a deployment can move it without an engine publish plus a
 * worker deploy (a worker deploy severs in-flight runs, so a hardcoded value is
 * expensive to correct in prod). Read once at module load, matching how
 * `toolExecutor` reads `NATIVE_TOOL_IDLE_TIMEOUT_MS`.
 *
 * The env value is VALIDATED rather than passed straight to `Number(...)`: a
 * typo'd `RUN_COMMAND_DEFAULT_TIMEOUT_MS=10m` yields `NaN`, and a `NaN` timeout
 * is not "no timeout" — it makes the underlying `setTimeout` fire on the next
 * tick, killing every command instantly. Non-numeric, `NaN`, zero and negative
 * all fall back to `FALLBACK_TIMEOUT_MS`.
 *
 * Deliberately NOT exported: the file ends with `module.exports = runCommandTool`
 * (the registry's require contract, shared with every other native tool), which
 * replaces the CJS exports object wholesale — a named export here would resolve
 * under vitest's ESM transform and be `undefined` in the built worker. Tests
 * assert the value through what reaches `session.exec`.
 */
const DEFAULT_TIMEOUT_MS: number = ((): number => {
  const raw = Number(process.env.RUN_COMMAND_DEFAULT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : FALLBACK_TIMEOUT_MS;
})();

/** What a connector gets to end a command by itself, after the timeout or a cancel. */
const OVERDUE_MS = 2_000;
/** So long before a timeout its processes are looked at, or a tenth of a short one. */
const LOOK_BEFORE_MS = 1_500;
/** Between TERM and KILL. Its time is up already. */
const LEFTOVER_KILL_AFTER_SECONDS = 2;
const LEFTOVER_TIMEOUT_MS = 15_000;

interface RunCommandArgs {
  command: string;
  cwd?: string;
  timeout?: number;
  env?: Record<string, string>;
  /** Explicit environmentId override. Normally omitted — resolved from graph state. */
  environmentId?: string;
}

function validationError(message: string): NativeMcpResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, code: 'VALIDATION', isError: true, success: false }) }],
    isError: true,
  };
}

function toolError(code: string, message: string, extra?: AnyObject): NativeMcpResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, code, isError: true, success: false, ...extra }) }],
    isError: true,
  };
}

const runCommandTool: NativeToolDefinition = {
  annotations: destroys(),
  description:
    'Execute a shell command on the configured coding environment. SSH and connection details are handled automatically — just provide the command. ' +
    'Returns stdout, stderr, exit code, and duration. Use `cwd` to set working directory. ' +
    'For long-running processes (builds, tests, watchers) use ssh_run_async instead. ' +
    'In a lane a command has no time limit: one that has been quiet for 45 minutes goes on as a background job, and the answer (isRunning: true, with a jobId) asks you what to do. ' +
    'A timeout or a cancel ends the command with its child processes. A daemon that has become independent of it, such as a tmux server, goes on and is listed in leftAlone, except in the container of a lane. Not covered: a computer without /proc (macOS) or with PowerShell, where child processes may go on running after that.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to execute. Runs inside bash -c.',
      },
      cwd: {
        type: 'string',
        description: 'Working directory for the command (absolute path). Defaults to the environment home/default dir.',
      },
      timeout: {
        type: 'integer',
        description: `Hard timeout in milliseconds; the command is killed when it elapses. When omitted, lanes monitor inactivity and other runs default to ${DEFAULT_TIMEOUT_MS}. Raise it for a slow build, or use ssh_run_async for anything genuinely long-running.`,
        minimum: 100,
      },
      env: {
        type: 'object',
        description: 'Additional environment variables to set for this command.',
        additionalProperties: { type: 'string' },
      },
      environmentId: {
        type: 'string',
        description: 'Override the environment to run in. Normally omitted — the graph supplies this automatically from state.',
      },
    },
    required: ['command'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<RunCommandArgs>;

    // ── Validate command ──────────────────────────────────────────────────
    if (!args.command || typeof args.command !== 'string' || args.command.trim() === '') {
      return validationError('command is required and must be a non-empty string');
    }
    if (args.timeout !== undefined && (typeof args.timeout !== 'number' || args.timeout < 100)) {
      return validationError('timeout must be a positive integer >= 100');
    }

    // ── Resolve environmentId: arg override → graph state ────────────────
    const state = context?.state as AnyObject | undefined;
    const environmentId: string =
      (args.environmentId && typeof args.environmentId === 'string' ? args.environmentId : null)
      ?? state?.data?.environmentId
      ?? '';

    if (!environmentId) {
      return validationError(
        'No environmentId available. Either pass environmentId explicitly, or ensure the graph preflight ' +
        'has written one to state.data.environmentId. Configure an Environment at /studio/environments/.',
      );
    }

    // ── userId source — the DELEGATED caller first (state.callerUserId, set by
    // buildInitialState iff the run executes as executionIdentity:'caller'),
    // then the run owner. An environment and its SSH key are caller-side
    // resources under docs/RUN-AS-CALLER-DELEGATION-SPEC.md, exactly as for the
    // ssh_* tools. Resolving only the owner here is what denied every file/exec
    // tool on a delegated run with ENV_ACCESS_DENIED while ssh_run_async on the
    // SAME environment worked (run_1789534315735_ixbvhn, 2026-09-16).
    // Undelegated runs carry no callerUserId, so they are unchanged.
    const userId = resolveRunUserIdOrEmpty(context);
    if (!userId) {
      return toolError(
        'NO_USER',
        'run_command requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.',
      );
    }

    const command = args.command;
    const workingDir = args.cwd;
    // Lanes use command CPU and output under the run watchdog unless a caller sets a deadline.
    const lane = laneFor(context.runId ?? state?.runId);
    const everything = !!lane?.containers.has(environmentId); // now: a release takes it away
    const timeout = args.timeout ?? (lane ? 0 : DEFAULT_TIMEOUT_MS);
    const envVars = args.env;
    const startTime = Date.now();
    const publisher = context?.publisher ?? null;
    const runId = context?.runId ?? null;
    const nodeId = context?.nodeId ?? 'unknown';

    console.log(`[run_command] env=${environmentId} cmd: ${command.substring(0, 200)}${command.length > 200 ? '...' : ''}`);
    if (runId) console.log(`[run_command] Run: ${runId}, Node: ${nodeId}, User: ${userId}`);

    // ── Load + access-check + resolve SSH key ─────────────────────────────
    let resolvedEnv, sshKey;
    try {
      const resolved = await loadAndResolveEnvironment(environmentId, userId);
      resolvedEnv = resolved.env;
      sshKey = resolved.sshKey;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
      console.error(`[run_command] Environment resolution failed for ${environmentId}: ${msg}`);
      return toolError(code, msg, { environmentId });
    }

    // ── Acquire pooled session ────────────────────────────────────────────
    let session;
    try {
      session = await environmentManager.acquire(resolvedEnv, sshKey, userId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[run_command] EnvironmentManager.acquire failed for ${environmentId}: ${msg}`);
      return toolError('ENV_ACQUIRE_FAILED', `Failed to acquire environment session: ${msg}`, { environmentId });
    }

    // ── Publish tool_start ────────────────────────────────────────────────
    if (publisher) {
      try {
        (publisher as AnyObject).publish({
          type: 'tool_start',
          nodeId,
          data: {
            tool: 'run_command',
            environmentId,
            command: command.substring(0, 200),
            timestamp: Date.now(),
          },
        });
      } catch { /* ignore */ }
    }

    // ── Execute ───────────────────────────────────────────────────────────
    const localAbortController = new AbortController();
    let removeAbortListener: (() => void) | null = null;
    if (context?.abortSignal) {
      if (context.abortSignal.aborted) {
        localAbortController.abort(context.abortSignal.reason);
      } else {
        const onAbort = () => localAbortController.abort(context.abortSignal?.reason);
        context.abortSignal.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () => context.abortSignal?.removeEventListener('abort', onAbort);
      }
    }

    // See "What is left of an ended command". SSH environments need none of it, and a
    // lane's command runs in a group of its own that `laneCommand` ends.
    const mark = lane || resolvedEnv.kind === 'self-hosted' ? null : `cmd_${randomBytes(9).toString('base64url')}`;
    let sentAt = Infinity;
    let answered = false;
    const timers: { overdue?: ReturnType<typeof setTimeout>; look?: ReturnType<typeof setTimeout> } = {};
    const later = (timer: keyof typeof timers, ms: number, work: () => void) => {
      clearTimeout(timers[timer]);
      if (mark && !answered) timers[timer] = setTimeout(work, Math.min(ms, 2 ** 31 - 1)); // more would fire at once
    };
    const askMachine = async (signal: string, killAfterSeconds: number | null, descendants?: number[]) => {
      const command = endCommand([{ jobId: mark!, descendants }], signal, killAfterSeconds);
      const { stdout } = await session.exec(command, { timeout: LEFTOVER_TIMEOUT_MS, alongside: true });
      return parseEnd(stdout)?.get(mark!);
    };
    /** What it had running shortly before its timeout or at a cancel. */
    let descendants: Promise<number[] | undefined> | undefined;
    const look = () => {
      descendants = askMachine('0', null).then((now) => now?.remaining.map(({ pid }) => pid), () => undefined);
    };
    let leftovers: Promise<JobEnd | undefined> | undefined;
    const endLeftovers = (anew = false) => {
      if (anew) leftovers = undefined;
      return (leftovers ??= (async () => {
        const end = await askMachine('TERM', LEFTOVER_KILL_AFTER_SECONDS, descendants && await waitAtMost(descendants, OVERDUE_MS));
        if (end?.ended.length || end?.remaining.length) {
          console.log(`[run_command] env=${environmentId} ended ${end.ended.length} process(es) the connector left, ${end.remaining.length} remain`);
        }
        return end;
      })().catch(() => undefined)); // no bash there, or no connection: nothing more can be done
    };
    /** What the session hears of a cancel. With a mark it waits until the processes of the command have ended, for a moment. */
    const stop = mark ? new AbortController() : localAbortController;
    const cancel = async () => {
      if (sentAt !== Infinity) { // else it will not be sent any more
        look();
        await waitAtMost(endLeftovers(true), OVERDUE_MS);
      }
      stop.abort(localAbortController.signal.reason);
      later('overdue', OVERDUE_MS, () => void endLeftovers(true));
    };
    if (mark && localAbortController.signal.aborted) void cancel();
    else if (mark) localAbortController.signal.addEventListener('abort', () => void cancel(), { once: true });

    const unregisterCancel = runId
      ? runControlRegistry.registerOnCancel(runId, () => {
          localAbortController.abort('run cancelled');
        })
      : () => {};

    try {
      let streamedBytes = 0;
      const outputCounted = outputCounts(runId);
      // Isolate nested CLI invocations: a `redbtn` run inside this tool
      // must not resolve the parent session pointer (phantom turns).
      // The CLI honors REDBTN_NO_SESSION=1 (SessionManager.existing);
      // the connector allowlists it through its env scrub.
      const childEnv = { ...(envVars ?? {}), REDBTN_NO_SESSION: '1', ...(mark ? { [JOB_MARK]: mark } : {}) };
      const exec = (cmd: string, opts: ExecOptions): Promise<LaneResult> => lane
        ? laneCommand(lane, session, cmd, opts, everything)
        : session.exec(cmd, opts);
      const result = await exec(command, {
        cwd: workingDir,
        env: childEnv,
        timeout: timeout > 0 ? timeout : undefined,
        abortSignal: stop.signal,
        // Its time starts here, not when it was queued behind another command.
        onSent: () => {
          sentAt = Date.now();
          if (timeout > 0 && !localAbortController.signal.aborted) {
            later('look', timeout - Math.min(LOOK_BEFORE_MS, timeout / 10), look);
            later('overdue', timeout + OVERDUE_MS, () => void endLeftovers(true));
          }
        },
        onChunk: (chunk) => {
          streamedBytes += chunk.chunk.length;
          if (context?.onChunk) {
            try {
              context.onChunk(chunk.chunk, chunk.stream);
            } catch (cbErr: unknown) {
              const msg = cbErr instanceof Error ? cbErr.message : String(cbErr);
              console.warn('[run_command] onChunk callback error:', msg);
            }
          }
          if (!publisher) outputCounted();
          if (publisher) {
            try {
              (publisher as AnyObject).publish({
                type: 'tool_output',
                nodeId,
                data: {
                  chunk: chunk.chunk,
                  stream: chunk.stream,
                  seq: chunk.seq,
                  totalBytes: streamedBytes,
                },
              });
            } catch { /* ignore */ }
          }
        },
      });
      const duration = Date.now() - startTime;
      if (result.running) {
        // Quiet for long: the agent decides. From here on it is a background job like any
        // other, for ssh_tail, ssh_kill and ssh_jobs, and for a cancel of the run.
        const { running } = result;
        const meta: AsyncJobMetadata = {
          jobId: running.jobId, command, cwd: workingDir, env: envVars, startedAt: new Date(running.startedAt).toISOString(),
          status: 'running', pid: running.pid, startTime: running.startTime, userId, fromCommand: true,
        };
        const run = runControlRegistry.get(runId ?? undefined);
        if (run) (run.backgroundJobs ??= new Map()).set(meta.jobId, { environmentId, meta });
        if (localAbortController.signal.aborted) {
          await endAtOnce(session, meta, everything).catch((err: unknown) => console.warn(`[run_command] env=${environmentId}:`, err instanceof Error ? err.message : err));
          throw Object.assign(new Error('Command killed by interrupt'), { code: 'command_cancelled' });
        }
        await saveNewJob(environmentId, meta, runId).catch((err: unknown) =>
          console.warn(`[run_command] Redis stash failed (job ${meta.jobId} still runs):`, err instanceof Error ? err.message : err));
        console.log(`[run_command] env=${environmentId} quiet after ${duration}ms, goes on as jobId=${meta.jobId} pid=${meta.pid}`);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              isRunning: true,
              message: running.question(true, result.unread) + (args.timeout && !running.overdue ? ' Its timeout no longer applies.' : ''),
              jobId: meta.jobId,
              environmentId,
              command,
              startedAt: meta.startedAt,
              stdout: result.stdout,
              stderr: result.stderr,
              ...(result.truncated ? { truncated: true } : {}),
              durationMs: duration,
            }),
          }],
        };
      }
      const interrupted = localAbortController.signal.aborted
        // It may have taken the signal well, and ended with 0.
        && (result.exitCode !== 0 || !!(mark && (await waitAtMost(endLeftovers(), LEFTOVER_TIMEOUT_MS))?.ended.length));
      if (interrupted) {
        throw Object.assign(new Error('Command killed by interrupt'), { code: 'command_cancelled' });
      }
      const success = result.exitCode === 0;
      // The shell was killed at the timeout, and its children no longer hold its output.
      const timedOut = !!mark && result.exitCode === 137 && Date.now() - sentAt >= timeout;
      const left = timedOut ? await waitAtMost(endLeftovers(), LEFTOVER_TIMEOUT_MS) : undefined;
      const leftAlone = result.leftAlone ?? left?.leftAlone ?? [];
      const note = result.note ?? (leftAlone.length ? LEFT_ALONE : undefined);

      if (publisher && streamedBytes === 0 && (result.stdout || result.stderr)) {
        try {
          (publisher as AnyObject).publish({
            type: 'tool_output',
            nodeId,
            data: {
              chunk: result.stdout,
              stream: 'stdout',
              totalBytes: result.stdout.length + result.stderr.length,
            },
          });
        } catch { /* ignore */ }
      }

      console.log(`[run_command] env=${environmentId} completed in ${duration}ms exitCode=${result.exitCode} stdout=${result.stdout.length}B stderr=${result.stderr.length}B`);

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            totalBytes: result.stdout.length + result.stderr.length,
            truncated: result.truncated,
            durationMs: duration,
            ...(note ? { note } : {}),
            ...(timedOut ? { timedOut } : {}),
            ...(left?.remaining.length ? { stillRunning: left.remaining } : {}),
            ...(leftAlone.length ? { leftAlone } : {}),
          }),
        }],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const duration = Date.now() - startTime;
      const isAbort =
        msg.includes('abort') ||
        msg.includes('cancel') ||
        (err as any)?.code === 'command_cancelled' ||
        localAbortController.signal.aborted;
      // A session that carries its own code (DesktopAgentError: ENV_OFFLINE,
      // capability_disabled, payload_too_large) has already named the failure
      // more precisely than EXEC_FAILED can. Pass it through so the agent can
      // act on it — an offline push connector is blocked, not retryable.
      const sessionCode = (err as { code?: unknown })?.code;
      const code = isAbort
        ? 'KILLED_BY_INTERRUPT'
        : (typeof sessionCode === 'string' && sessionCode ? sessionCode : 'EXEC_FAILED');
      // Its group is gone by now. What has left the group is not.
      const left = mark && sentAt !== Infinity && (isAbort || sessionCode === 'command_timeout')
        ? await waitAtMost(endLeftovers(isAbort), LEFTOVER_TIMEOUT_MS) : undefined;
      const leftAlone = left?.leftAlone ?? (err as Partial<JobEnd>)?.leftAlone ?? [];
      const errorMessage = isAbort ? 'Command killed by interrupt' : msg;
      console.error(`[run_command] env=${environmentId} exec failed after ${duration}ms (${code}): ${msg}`);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            exitCode: isAbort ? 130 : 1,
            error: errorMessage,
            code,
            mayHaveRun: (err as { mayHaveRun?: boolean })?.mayHaveRun,
            durationMs: duration,
            ...(leftAlone.length ? { leftAlone, note: LEFT_ALONE } : {}),
          }),
        }],
        isError: true,
      };
    } finally {
      answered = true;
      Object.values(timers).forEach(clearTimeout);
      removeAbortListener?.();
      unregisterCancel();
    }
  },
};

export default runCommandTool;
module.exports = runCommandTool;
