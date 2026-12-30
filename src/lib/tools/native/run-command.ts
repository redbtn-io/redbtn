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
 */

import { destroys } from '../tool-annotations';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { resolveRunUserIdOrEmpty } from './_run-identity';
import { runControlRegistry } from '../../run/RunControlRegistry';
import {
  BoundedOutputCapture,
  cleanCommandOutput,
  makeOutputFilePath,
  needsShortening,
  shortenCleanedOutput,
} from './_command-output';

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

interface RunCommandArgs {
  command: string;
  cwd?: string;
  timeout?: number;
  env?: Record<string, string>;
  /** Explicit environmentId override. Normally omitted — resolved from graph state. */
  environmentId?: string;
  /** Return unshortened output (still strips ANSI colour codes and progress bars). */
  full?: boolean;
}

const MAX_ARCHIVE_BYTES = 1_800_000;

function countLines(text: string): number {
  if (!text) return 0;
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!body) return 0;
  let n = 1;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 0x0a) n++;
  }
  return n;
}

async function formatCommandStreams(
  session: { sftpWrite?: (path: string, content: Buffer | string) => Promise<void> },
  rawStdout: string,
  rawStderr: string,
  opts: { full: boolean; sessionTruncated?: boolean },
): Promise<{
  stdout: string;
  stderr: string;
  shortened: boolean;
  omittedLines: number;
  omittedChars: number;
  outputFile?: string;
}> {
  const cleanedOut = cleanCommandOutput(rawStdout);
  const cleanedErr = cleanCommandOutput(rawStderr);
  const errMaxChars = cleanedOut.text.length === 0 ? 4000 : 2500;
  const errMaxLines = cleanedOut.text.length === 0 ? 80 : 50;

  const shortenOut = needsShortening(cleanedOut.text, { maxChars: 4000, maxLines: 80, full: opts.full });
  const shortenErr = needsShortening(cleanedErr.text, { maxChars: errMaxChars, maxLines: errMaxLines, full: opts.full });

  let outputFile: string | undefined;
  if ((shortenOut || shortenErr) && typeof session.sftpWrite === 'function') {
    const archiveText =
      cleanedErr.text.length === 0
        ? cleanedOut.text
        : cleanedOut.text.length === 0
          ? cleanedErr.text
          : `${cleanedOut.text}${cleanedOut.text.endsWith('\n') ? '' : '\n'}=== STDERR ===\n${cleanedErr.text}`;
    if (Buffer.byteLength(archiveText, 'utf8') <= MAX_ARCHIVE_BYTES) {
      const candidate = makeOutputFilePath('redbtn-cmd');
      try {
        await session.sftpWrite(candidate, archiveText);
        outputFile = candidate;
      } catch {
        // Non-fatal: e.g. read-only /tmp, Windows desktop connector, or payload cap.
      }
    }
  }

  const outRes = shortenCleanedOutput(cleanedOut, rawStdout.length, countLines(rawStdout), {
    maxChars: 4000,
    maxLines: 80,
    outputFile,
    full: opts.full,
  });
  const errRes = shortenCleanedOutput(cleanedErr, rawStderr.length, countLines(rawStderr), {
    maxChars: errMaxChars,
    maxLines: errMaxLines,
    outputFile,
    full: opts.full,
  });

  return {
    stdout: outRes.text,
    stderr: errRes.text,
    shortened: outRes.shortened || errRes.shortened,
    omittedLines: outRes.omittedLines + errRes.omittedLines,
    omittedChars: outRes.omittedChars + errRes.omittedChars,
    outputFile,
  };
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
    'For long-running processes (builds, tests, watchers) use ssh_run_async instead.',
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
        description: `Hard timeout in milliseconds; the command is killed when it elapses. Defaults to ${DEFAULT_TIMEOUT_MS} when omitted. Raise it for a slow build, or use ssh_run_async for anything genuinely long-running.`,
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
      full: {
        type: 'boolean',
        description: 'When true, skip middle shortening and return all cleaned output. Default false.',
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
    // Omitted timeout = DEFAULT_TIMEOUT_MS, NOT "unbounded" (see the constant).
    const timeout = args.timeout ?? DEFAULT_TIMEOUT_MS;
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
    const unregisterCancel = runId
      ? runControlRegistry.registerOnCancel(runId, () => {
          localAbortController.abort('run cancelled');
        })
      : () => {};

    const stdoutCapture = new BoundedOutputCapture();
    const stderrCapture = new BoundedOutputCapture();

    try {
      let streamedBytes = 0;
      // Isolate nested CLI invocations: a `redbtn` run inside this tool
      // must not resolve the parent session pointer (phantom turns).
      // The CLI honors REDBTN_NO_SESSION=1 (SessionManager.existing);
      // the connector allowlists it through its env scrub.
      const childEnv = { ...(envVars ?? {}), REDBTN_NO_SESSION: '1' };
      const result = await session.exec(command, {
        cwd: workingDir,
        env: childEnv,
        timeout: timeout > 0 ? timeout : undefined,
        abortSignal: localAbortController.signal,
        onChunk: (chunk) => {
          streamedBytes += chunk.chunk.length;
          if (chunk.stream === 'stderr') {
            stderrCapture.append(chunk.chunk);
          } else {
            stdoutCapture.append(chunk.chunk);
          }
          if (context?.onChunk) {
            try {
              context.onChunk(chunk.chunk, chunk.stream);
            } catch (cbErr: unknown) {
              const msg = cbErr instanceof Error ? cbErr.message : String(cbErr);
              console.warn('[run_command] onChunk callback error:', msg);
            }
          }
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
      const success = result.exitCode === 0;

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

      const rawStdout = stdoutCapture.bytes > 0 ? stdoutCapture.toString() : result.stdout;
      const rawStderr = stderrCapture.bytes > 0 ? stderrCapture.toString() : result.stderr;
      const rawTotalBytes =
        (stdoutCapture.bytes > 0 ? stdoutCapture.bytes : result.stdout.length) +
        (stderrCapture.bytes > 0 ? stderrCapture.bytes : result.stderr.length);

      const formatted = await formatCommandStreams(session, rawStdout, rawStderr, {
        full: args.full === true,
        sessionTruncated: result.truncated,
      });

      console.log(
        `[run_command] env=${environmentId} completed in ${duration}ms exitCode=${result.exitCode} stdout=${rawStdout.length}B->${formatted.stdout.length}B stderr=${rawStderr.length}B->${formatted.stderr.length}B`,
      );

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success,
            exitCode: result.exitCode,
            stdout: formatted.stdout,
            stderr: formatted.stderr,
            totalBytes: rawTotalBytes,
            truncated: result.truncated || formatted.shortened,
            durationMs: duration,
            ...(formatted.outputFile ? { outputFile: formatted.outputFile } : {}),
            ...(formatted.shortened
              ? {
                  omittedLines: formatted.omittedLines,
                  omittedChars: formatted.omittedChars,
                }
              : {}),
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
      const errorMessage = isAbort ? 'Command killed by interrupt' : msg;
      console.error(`[run_command] env=${environmentId} exec failed after ${duration}ms (${code}): ${msg}`);

      // Preserve any partial stdout/stderr streamed before the timeout or abort
      // so errors printed while the command was running are never lost.
      let partial: Awaited<ReturnType<typeof formatCommandStreams>> | null = null;
      if (stdoutCapture.bytes > 0 || stderrCapture.bytes > 0) {
        partial = await formatCommandStreams(
          session,
          stdoutCapture.toString(),
          stderrCapture.toString(),
          { full: args.full === true },
        );
      }

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            exitCode: isAbort ? 130 : 1,
            error: errorMessage,
            code,
            durationMs: duration,
            ...(partial
              ? {
                  stdout: partial.stdout,
                  stderr: partial.stderr,
                  ...(partial.outputFile ? { outputFile: partial.outputFile } : {}),
                }
              : {}),
          }),
        }],
        isError: true,
      };
    } finally {
      removeAbortListener?.();
      unregisterCancel();
    }
  },
};

export default runCommandTool;
module.exports = runCommandTool;
