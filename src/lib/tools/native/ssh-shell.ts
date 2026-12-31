/**
 * SSH Shell — Native System Tool
 *
 * Opens an SSH connection, runs a command, streams stdout/stderr back through
 * the RunPublisher in real-time. Returns the full output and exit code when
 * the command completes.
 *
 * Key characteristics vs. MCP stdio path:
 * - No JSON-RPC serialization overhead
 * - No hard 90-second timeout (configurable per call, default unlimited)
 * - RunPublisher access for live UI streaming
 * - Large output support (truncated at 100KB in return value, full output
 *   is available as the streaming feed)
 *
 * # Two execution modes (Phase B)
 *
 * 1. **environmentId mode (preferred)** — when `environmentId` is provided,
 *    the tool routes through `EnvironmentManager.acquire()` to use a pooled,
 *    drop-tolerant `EnvironmentSession`. First call opens the SSH session;
 *    subsequent calls reuse it (no per-call handshake). Inline `host`/`user`/
 *    `sshKey`/`sshKeyPath`/`password` are IGNORED in this mode.
 *
 * 2. **inline mode (legacy)** — when `environmentId` is omitted, the tool
 *    opens a one-shot SSH connection using the inline credentials, runs the
 *    command, and tears the connection down. Backwards-compatible — every
 *    existing graph that uses `ssh_shell` continues to work unchanged.
 *
 * For any sustained SSH usage (multiple calls to the same host), prefer the
 * environmentId mode — it removes the handshake cost and adds drop tolerance.
 */

import { destroys } from '../tool-annotations';
import { Client, ConnectConfig } from 'ssh2';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { environmentManager } from '../../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { readAllowlistedSshKey } from './ssh-key-path';
import { runControlRegistry } from '../../run/RunControlRegistry';

// No limits — Claude sessions can produce large outputs and we need
// the full stream-json including the final result event
const MAX_RETURN_BYTES = Infinity;
const MAX_STDERR_BYTES = Infinity;
const MAX_BUFFER_BYTES = Infinity;
type SshClientFactory = () => Client;
let sshClientFactory: SshClientFactory = () => new Client();

export function __setSshClientFactoryForTests(factory: SshClientFactory | null): void {
  sshClientFactory = factory ?? (() => new Client());
}

/**
 * Bash-safe single-quote escape. Wraps the input in `'...'` and turns each
 * embedded `'` into `'\''` (close-quote, escaped quote, re-open-quote).
 *
 * `JSON.stringify` is NOT a substitute — JSON-string syntax is double-quoted
 * and only escapes `"`, `\`, and control chars. Backticks, `$`, `!`, `\n`,
 * etc. survive intact, and inside `bash -c "..."` they remain active for
 * command substitution and variable expansion. A worker prompt containing
 * ```` ```json ```` would make bash misparse the wrapped command — the bug
 * that caused empty `cliResult` outputs and apparent hangs on 2026-05-19.
 *
 * Inside `'...'`, every byte except `'` itself is literal — bulletproof.
 * Same idiom as `shQuote` in `grep-files.ts`.
 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface SshShellArgs {
  /**
   * **Phase B (preferred):** Execute against a managed Environment session.
   * When supplied, all inline auth/host fields are ignored — the engine
   * loads the IEnvironment doc, resolves the secret, and routes through
   * `EnvironmentManager.acquire()` for connection pooling + drop tolerance.
   */
  environmentId?: string;
  host?: string;
  port?: number;
  user?: string;
  sshKeyPath?: string;
  sshKey?: string;
  password?: string;
  command: string;
  workingDir?: string;
  timeout?: number;
  env?: Record<string, string>;
}

const sshShell: NativeToolDefinition = {
  annotations: destroys(),
  description: 'Execute a command on a remote machine via SSH with real-time output streaming. Returns stdout, stderr, and exit code. Pass `environmentId` (preferred) to use a pooled, drop-tolerant managed Environment session — first call opens, subsequent calls reuse. Inline `host`/`user`/`sshKey` still work for one-shot use.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'PREFERRED: ID of a managed Environment configured under /api/v1/environments. When set, the tool uses a pooled SSH session (no per-call handshake, drop-tolerant). All inline host/user/sshKey fields are ignored when this is set.',
      },
      host: {
        type: 'string',
        description: 'SSH hostname or IP address (ignored when environmentId is set)',
      },
      port: {
        type: 'number',
        description: 'SSH port (default: 22)',
        default: 22,
      },
      user: {
        type: 'string',
        description: 'SSH username (default: alpha)',
        default: 'alpha',
      },
      sshKeyPath: {
        type: 'string',
        description: 'Path to an SSH private key file on the worker machine. Supports ~ expansion. Reads are confined to the operator-allowlisted directories in the SSH_KEY_PATH_ALLOWED_DIRS env var (and are refused entirely when it is unset) — it cannot read arbitrary worker paths. Prefer passing the key content inline via `sshKey` from `_secrets`.',
      },
      sshKey: {
        type: 'string',
        description: 'SSH private key content (PEM string). Preferred: use this with a key stored in `_secrets` instead of sshKeyPath.',
      },
      password: {
        type: 'string',
        description: 'SSH password. Only used when sshKeyPath is not provided.',
      },
      command: {
        type: 'string',
        description: 'Shell command to execute on the remote machine.',
      },
      workingDir: {
        type: 'string',
        description: 'Working directory on the remote machine. If set, the command is prefixed with cd <dir> &&.',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds. 0 means no timeout (default: 0).',
        default: 0,
      },
      env: {
        type: 'object',
        description: 'Environment variables to export before running the command.',
        default: {},
      },
    },
    required: ['command'],
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = rawArgs as SshShellArgs;
    const {
      environmentId,
      host,
      port = 22,
      user = 'alpha',
      sshKeyPath,
      sshKey,
      password,
      command,
      workingDir,
      timeout = 0,
      env = {},
    } = args;

    const publisher = context?.publisher || null;
    const runId = context?.runId || null;
    const nodeId = context?.nodeId || 'ssh_shell';

    // -----------------------------------------------------------------------
    // Phase B: environmentId mode — route through EnvironmentManager
    //
    // When the caller passes an environmentId, we bypass the inline SSH path
    // entirely. The session is pooled per-process so subsequent invocations
    // reuse the same connection (no per-call handshake) and we get drop
    // tolerance "for free" via EnvironmentSession's reconnect machinery.
    // -----------------------------------------------------------------------
    if (environmentId && typeof environmentId === 'string') {
      return executeViaEnvironment({
        environmentId,
        command,
        workingDir,
        timeout,
        env,
        context,
        publisher,
        runId,
        nodeId,
      });
    }

    // -----------------------------------------------------------------------
    // Inline mode (legacy) — one-shot SSH connection
    //
    // Host is required when environmentId is not provided. Surface that as a
    // clean tool error rather than letting ssh2 throw `Cannot connect to
    // undefined`.
    // -----------------------------------------------------------------------
    if (!host) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: 'ssh_shell requires either `environmentId` (preferred) or inline `host` to connect',
          }),
        }],
        isError: true,
      };
    }

    console.log(`[ssh_shell] Connecting to ${user}@${host}:${port}`);
    console.log(`[ssh_shell] Command: ${command.substring(0, 200)}${command.length > 200 ? '...' : ''}`);
    if (runId) console.log(`[ssh_shell] Run: ${runId}, Node: ${nodeId}`);

    // Build the full command to execute on the remote shell
    let fullCommand = command;

    if (workingDir) {
      fullCommand = `cd ${shQuote(workingDir)} && ${command}`;
    }

    if (env && Object.keys(env).length > 0) {
      const envExports = Object.entries(env)
        .map(([k, v]) => `export ${k}=${shQuote(String(v))}`)
        .join(' && ');
      fullCommand = `${envExports} && ${fullCommand}`;
    }

    // Wrap the user command so we can (a) capture the remote PID for
    // cancel-time force-kill and (b) put the process in its own process
    // group via `set -m` so a single kill -<pid> takes the children too.
    // `set -m` enables job control; `exec` replaces the wrapping bash
    // with the user command, keeping the captured $$ valid. The marker
    // is emitted on stderr and filtered out before output is returned.
    // shQuote (NOT JSON.stringify) — the inner command rides inside
    // single-quoted bash so backticks, $, `!`, and friends in any prompt
    // stay literal.
    const PID_MARKER = '__RDBTN_PID__=';
    // Long commands ride the channel's STDIN (`bash -s`) instead of the exec
    // command line. SSH exec command strings traverse the remote host's
    // process-spawn machinery, which on Windows OpenSSH (cmd/Git-Bash
    // marshalling) silently truncates around 8191 chars — chopping the
    // closing quote off the `bash -c '…'` wrapper and failing the run with
    // "unexpected EOF while looking for matching `'`" (2026-08-24 Become
    // Agent incident: a long Discord message + attachment URLs pushed the
    // PowerShell -EncodedCommand blob past the limit). Stdin is a stream
    // with no length cliff, verified to carry 40KB+ through the same sshd.
    // Threshold is conservative: well under 8191 minus wrapper overhead.
    // Caveat: in stdin mode the executed script's own stdin is the script
    // channel (consumed/EOF) — commands that READ stdin must pipe internally,
    // which every graph-built CLI command already does (printf … | cli -).
    const STDIN_EXEC_THRESHOLD = 6000;
    let stdinScript: string | null = null;
    if (fullCommand.length > STDIN_EXEC_THRESHOLD) {
      stdinScript = fullCommand;
      fullCommand = `set -m; echo ${PID_MARKER}$$ 1>&2; exec bash -s`;
      console.log(`[ssh_shell] Command length ${stdinScript.length} > ${STDIN_EXEC_THRESHOLD} — sending via stdin (bash -s)`);
    } else {
      fullCommand = `set -m; echo ${PID_MARKER}$$ 1>&2; exec bash -c ${shQuote(fullCommand)}`;
    }

    return new Promise((resolve) => {
      const conn = sshClientFactory();
      let stdout = '';
      let stderr = '';
      let exitCode: number | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let settled = false;
      let remotePid: number | null = null;
      let unregisterCancel: (() => void) | null = null;
      // Kill-then-settle machinery. `beginKill` is assigned once the exec
      // callback runs (it closes over the live stream + captured pid).
      // `killing` makes the sequence idempotent AND suppresses the natural
      // stream-close settle so the caller sees the kill reason, not a
      // spurious success with a null exit code.
      let beginKill: ((reason: string) => void) | null = null;
      let killing = false;
      let pendingKillReason: string | null = null;
      // Set once the in-band side-channel kill exec has confirmably RUN on
      // the remote host. When we settle with an error and this is still
      // false while a remote pid is known, the process may be orphaned with
      // no live channel to stop it — settle() then fires a last-resort kill
      // over a FRESH connection (the keepalive-timeout zombie class).
      let remoteKillConfirmed = false;
      // Entry point for every kill trigger (run interrupt, caller abort,
      // timeout). There is a real window where the REMOTE command has
      // already spawned but ssh2's exec callback — which assigns
      // `beginKill` — has not run yet on this side (observed under CI
      // load). Settling in that window orphans the remote process, so park
      // the reason and let the exec callback fire the kill the moment it
      // lands; a bounded fallback settles if the callback never arrives
      // (connection died — nothing identifiable to kill).
      const requestKill = (reason: string) => {
        if (settled || killing) return;
        if (beginKill) {
          beginKill(reason);
          return;
        }
        if (pendingKillReason) return;
        pendingKillReason = reason;
        setTimeout(() => {
          if (!settled && !killing && !beginKill) {
            settle(new Error(reason));
          }
        }, 3000);
      };
      // Declared here (not down in the ready handler) so `settle` can safely
      // reference it even when it fires before a connection is established —
      // e.g. an sshKeyPath rejected by the allowlist guard. A later `let`
      // would leave it in the temporal dead zone on that early-error path.
      let statusInterval: NodeJS.Timeout | null = null;
      const startTime = Date.now();

      // Best-effort kill over a FRESH connection. Used when the primary
      // connection died (keepalive timeout, transport drop) or the in-band
      // kill could not be confirmed — without this, the remote command runs
      // to completion unsupervised (the 2026-08-10 camxw4 zombie class).
      // Entirely detached: never blocks or re-triggers settle().
      const fireLastResortKill = (pid: number) => {
        console.log(`[ssh_shell] Fresh-connection kill for pid ${pid} on ${host}:${port}`);
        try {
          const kconn = sshClientFactory();
          const guard = setTimeout(() => { try { kconn.end(); } catch (_) { /* ignore */ } }, 10000);
          kconn.on('ready', () => {
            kconn.exec(`kill -KILL -- -${pid} 2>/dev/null; true`, { pty: false }, (kerr, kstream) => {
              if (kerr) {
                clearTimeout(guard);
                try { kconn.end(); } catch (_) { /* ignore */ }
                return;
              }
              kstream.on('close', () => {
                console.log(`[ssh_shell] Fresh-connection kill for pid ${pid} completed`);
                clearTimeout(guard);
                try { kconn.end(); } catch (_) { /* ignore */ }
              });
              kstream.resume();
              kstream.stderr.resume();
            });
          });
          kconn.on('error', (e: Error) => {
            clearTimeout(guard);
            console.warn(`[ssh_shell] Fresh-connection kill failed: ${e.message}`);
          });
          kconn.connect(connConfig);
        } catch (e: unknown) {
          console.warn('[ssh_shell] Fresh-connection kill threw:', e instanceof Error ? e.message : String(e));
        }
      };

      const settle = (error: Error | null) => {
        if (settled) return;
        settled = true;

        // Error settle with a live-looking remote process and no confirmed
        // kill → last-resort fresh-connection kill (fire-and-forget).
        if (error && remotePid && remotePid > 1 && !remoteKillConfirmed) {
          fireLastResortKill(remotePid);
        }

        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }

        if (statusInterval) {
          clearInterval(statusInterval);
          statusInterval = null;
        }

        if (unregisterCancel) {
          try { unregisterCancel(); } catch (_) { /* ignore */ }
          unregisterCancel = null;
        }

        try { conn.end(); } catch (_) { /* ignore */ }

        const duration = Date.now() - startTime;

        if (error) {
          console.error(`[ssh_shell] Error after ${duration}ms: ${error.message}`);
          resolve({
            content: [{
              type: 'text',
              text: JSON.stringify({
                success: false,
                error: error.message,
                stdout: stdout.length > MAX_RETURN_BYTES
                  ? stdout.substring(stdout.length - MAX_RETURN_BYTES)
                  : stdout,
                stderr: stderr.length > MAX_STDERR_BYTES
                  ? stderr.substring(stderr.length - MAX_STDERR_BYTES)
                  : stderr,
                exitCode,
                durationMs: duration,
              }),
            }],
            isError: true,
          });
          return;
        }

        const success = exitCode === 0;
        console.log(`[ssh_shell] Completed in ${duration}ms. exitCode=${exitCode}, stdout=${stdout.length}B, stderr=${stderr.length}B`);
        if (stderr.length > 0) console.log(`[ssh_shell] stderr: ${stderr.substring(0, 500)}`);
        // When the remote command fails, surface the output so diagnostics are
        // not lost. With 2>&1 redirection, error messages end up in stdout.
        if (!success) {
          const stdoutPreview = stdout.length > 1000 ? stdout.substring(0, 1000) + '...[truncated]' : stdout;
          console.error(`[ssh_shell] Non-zero exit (${exitCode}). stdout: ${stdoutPreview}`);
        }

        resolve({
          content: [{
            type: 'text',
            text: JSON.stringify({
              success,
              exitCode,
              stdout: stdout.length > MAX_RETURN_BYTES
                ? stdout.substring(stdout.length - MAX_RETURN_BYTES)
                : stdout,
              stderr: stderr.length > MAX_STDERR_BYTES
                ? stderr.substring(stderr.length - MAX_STDERR_BYTES)
                : stderr,
              totalBytes: stdout.length + stderr.length,
              truncated: stdout.length > MAX_RETURN_BYTES || stderr.length > MAX_STDERR_BYTES,
              durationMs: duration,
            }),
          }],
        });
      };

      if (timeout > 0) {
        timeoutTimer = setTimeout(() => {
          // Kill the remote process group before dropping the connection —
          // a bare settle() here used to leave the remote command running
          // to completion after every timeout.
          requestKill(`SSH command timed out after ${Math.round(timeout / 1000)}s`);
        }, timeout);
      }

      if (context?.abortSignal) {
        context.abortSignal.addEventListener('abort', () => {
          requestKill('SSH command aborted by caller');
        }, { once: true });
      }

      const connConfig: ConnectConfig = {
        host,
        port,
        username: user,
        readyTimeout: 15000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 5,
      };

      if (sshKey) {
        // Key content passed directly (e.g. from secrets store)
        connConfig.privateKey = Buffer.from(sshKey, 'utf8');
        console.log(`[ssh_shell] Using key auth: inline key (${sshKey.length} chars)`);
      } else if (sshKeyPath) {
        try {
          connConfig.privateKey = readAllowlistedSshKey(sshKeyPath);
          console.log(`[ssh_shell] Using key auth: allowlisted sshKeyPath`);
        } catch (readErr: unknown) {
          const msg = readErr instanceof Error ? readErr.message : String(readErr);
          return settle(new Error(msg));
        }
      } else if (password) {
        connConfig.password = password;
        console.log('[ssh_shell] Using password auth');
      } else {
        console.warn('[ssh_shell] No auth method provided — connection may fail');
      }

      // Periodic status publisher — keeps client informed during long SSH runs
      // (statusInterval is declared above so the early-error path can clear it).

      conn.on('ready', () => {
        console.log(`[ssh_shell] SSH connection established to ${user}@${host}:${port}`);

        if (publisher) {
          try {
            (publisher as AnyObject).publish({
              type: 'tool_start',
              nodeId,
              data: {
                tool: 'ssh_shell',
                host,
                user,
                command: command.substring(0, 200),
                timestamp: Date.now(),
              },
            });
          } catch (pubErr: unknown) {
            const msg = pubErr instanceof Error ? pubErr.message : String(pubErr);
            console.warn('[ssh_shell] Failed to publish tool_start:', msg);
          }

          // Publish periodic status updates every 15 seconds so the UI shows activity
          statusInterval = setInterval(() => {
            if (settled) {
              if (statusInterval) clearInterval(statusInterval);
              return;
            }
            const elapsed = Math.round((Date.now() - startTime) / 1000);
            try {
              (publisher as AnyObject).publish({
                type: 'status',
                action: 'running_command',
                description: `SSH command running (${elapsed}s, ${stdout.length + stderr.length} bytes)`,
                timestamp: Date.now(),
              });
            } catch (_) { /* ignore */ }
          }, 15000);
        }

        conn.exec(fullCommand, { pty: false }, (err, stream) => {
          if (err) {
            console.error('[ssh_shell] exec() failed:', err.message);
            return settle(err);
          }

          // Stdin mode: feed the script to the remote `bash -s`, then EOF so
          // it starts executing. Must happen before any output handling — the
          // remote produces nothing until the script arrives.
          if (stdinScript !== null) {
            try {
              stream.write(stdinScript);
              stream.end();
            } catch (werr) {
              console.error('[ssh_shell] failed to write stdin script:', (werr as Error).message);
              return settle(werr as Error);
            }
          }

          // Kill-then-settle: terminate the REMOTE process group, then — and
          // only then — settle (settle() calls conn.end(), and tearing the
          // connection down early is exactly the race that used to strand
          // the kill and leave remote `claude` processes running for hours;
          // see 2026-08-10 Become Agent incident).
          beginKill = (reason: string) => {
            if (settled || killing) return;
            killing = true;
            console.log(`[ssh_shell] Kill sequence starting — pid=${remotePid ?? 'unknown'} run=${runId ?? 'none'}: ${reason}`);
            // 1. Channel signal. Modern OpenSSH (>=7.9) delivers this to the
            //    remote process group immediately; verified effective against
            //    the fleet's sshd. Free to try everywhere.
            try { stream.signal('KILL'); } catch (_) { /* ignore */ }
            let finished = false;
            const finish = () => {
              if (finished) return;
              finished = true;
              settle(new Error(reason));
            };
            // 2. Force-kill via a side-channel exec on the SAME connection.
            //    Kills the process group so any children spawned by the user
            //    command die too. The connection MUST stay open until this
            //    exec closes; the 2.5s cap bounds the wait when the
            //    connection is already dead (e.g. keepalive timeout).
            const sideChannelKill = (pid: number) => {
              const cap = setTimeout(finish, 2500);
              try {
                conn.exec(`kill -TERM -- -${pid} 2>/dev/null; sleep 0.5; kill -KILL -- -${pid} 2>/dev/null; true`, { pty: false }, (kerr, kstream) => {
                  if (kerr) {
                    console.warn(`[ssh_shell] kill side-channel exec failed: ${kerr.message}`);
                    clearTimeout(cap);
                    return finish();
                  }
                  kstream.on('close', () => {
                    console.log(`[ssh_shell] Remote pid ${pid} kill exec completed`);
                    remoteKillConfirmed = true;
                    clearTimeout(cap);
                    finish();
                  });
                  kstream.on('error', () => {
                    clearTimeout(cap);
                    finish();
                  });
                  kstream.resume();
                  kstream.stderr.resume();
                });
              } catch (e: unknown) {
                console.warn('[ssh_shell] kill side-channel threw:', e instanceof Error ? e.message : String(e));
                clearTimeout(cap);
                finish();
              }
            };
            if (remotePid && remotePid > 1) {
              sideChannelKill(remotePid);
            } else {
              // No pid captured yet — when the kill lands moments after exec
              // starts, the PID marker may still be in flight on stderr.
              // Give it a brief window, then fall back to the channel signal
              // alone.
              setTimeout(() => {
                if (remotePid && remotePid > 1) sideChannelKill(remotePid);
                else finish();
              }, 250);
            }
          };

          // Register with the run-control registry so an external interrupt
          // (run:interrupt:{runId} → runControlRegistry.cancel) triggers the
          // kill. The registry fires these callbacks BEFORE aborting the run
          // controller, so this runs ahead of the abortSignal listener above
          // — that ordering is what makes the kill reachable at all.
          if (runId) {
            unregisterCancel = runControlRegistry.registerOnCancel(runId, () => {
              requestKill('SSH command cancelled by run interrupt');
            });
          }

          // A kill requested during the exec-request window (remote command
          // already spawned server-side, this callback not yet run) fires
          // now that the stream exists.
          if (pendingKillReason) {
            const reason = pendingKillReason;
            pendingKillReason = null;
            beginKill(reason);
          }

          stream.on('data', (data: Buffer) => {
            const chunk = data.toString('utf8');
            stdout += chunk;

            // Rolling buffer — discard oldest bytes if we exceed the limit
            if (stdout.length > MAX_BUFFER_BYTES) {
              stdout = stdout.substring(stdout.length - MAX_BUFFER_BYTES);
            }

            if (publisher) {
              try {
                (publisher as AnyObject).publish({
                  type: 'tool_output',
                  nodeId,
                  data: { chunk, stream: 'stdout', totalBytes: stdout.length },
                });
              } catch (pubErr: unknown) {
                const msg = pubErr instanceof Error ? pubErr.message : String(pubErr);
                console.warn('[ssh_shell] Failed to publish stdout chunk:', msg);
              }
            }

            // Parser/streaming callback
            if (context.onChunk) {
              try {
                context.onChunk(chunk, 'stdout');
              } catch (cbErr: unknown) {
                const msg = cbErr instanceof Error ? cbErr.message : String(cbErr);
                console.warn('[ssh_shell] onChunk callback error (stdout):', msg);
              }
            }
          });

          stream.stderr.on('data', (data: Buffer) => {
            let chunk = data.toString('utf8');

            // Strip + capture the PID marker emitted by the wrapper. The
            // marker line is "__RDBTN_PID__=<n>\n" — extract the number,
            // remove the line so callers don't see it in stderr output.
            if (remotePid === null && chunk.includes(PID_MARKER)) {
              const m = chunk.match(/__RDBTN_PID__=(\d+)\r?\n?/);
              if (m) {
                remotePid = parseInt(m[1], 10);
                chunk = chunk.replace(/__RDBTN_PID__=\d+\r?\n?/, '');
                if (runId) console.log(`[ssh_shell] Captured remote pid=${remotePid} run=${runId}`);
              }
            }

            if (!chunk) return; // marker-only chunk
            stderr += chunk;

            if (stderr.length > MAX_BUFFER_BYTES) {
              stderr = stderr.substring(stderr.length - MAX_BUFFER_BYTES);
            }

            if (publisher) {
              try {
                (publisher as AnyObject).publish({
                  type: 'tool_output',
                  nodeId,
                  data: { chunk, stream: 'stderr', totalBytes: stderr.length },
                });
              } catch (pubErr: unknown) {
                const msg = pubErr instanceof Error ? pubErr.message : String(pubErr);
                console.warn('[ssh_shell] Failed to publish stderr chunk:', msg);
              }
            }

            // Parser/streaming callback
            if (context.onChunk) {
              try {
                context.onChunk(chunk, 'stderr');
              } catch (cbErr: unknown) {
                const msg = cbErr instanceof Error ? cbErr.message : String(cbErr);
                console.warn('[ssh_shell] onChunk callback error (stderr):', msg);
              }
            }
          });

          stream.on('close', (code: number, signal: string) => {
            exitCode = code;
            if (signal) {
              console.log(`[ssh_shell] Process killed by signal: ${signal}`);
            }
            // During a kill sequence the close is a CONSEQUENCE of the kill
            // (signal/KILL landed) — let finish() settle with the kill
            // reason instead of reporting a spurious null-exit success.
            if (killing) return;
            settle(null);
          });

          stream.on('error', (streamErr: Error) => {
            console.error('[ssh_shell] Stream error:', streamErr.message);
            settle(streamErr);
          });
        });
      });

      conn.on('error', (connErr: Error) => {
        console.error(`[ssh_shell] Connection error: ${connErr.message}`);
        settle(connErr);
      });

      conn.on('timeout', () => {
        settle(new Error(`SSH connection to ${host}:${port} timed out`));
      });

      conn.on('end', () => {
        if (!settled) {
          settle(new Error('SSH connection closed unexpectedly by remote'));
        }
      });

      conn.connect(connConfig);
    });
  },
};

// ---------------------------------------------------------------------------
// Phase B — environmentId-mode handler
// ---------------------------------------------------------------------------

interface ExecuteViaEnvironmentArgs {
  environmentId: string;
  command: string;
  workingDir?: string;
  timeout: number;
  env: Record<string, string>;
  context: NativeToolContext;
  publisher: AnyObject | null;
  runId: string | null;
  nodeId: string;
}

/**
 * Execute a command through the EnvironmentManager. Loads the IEnvironment
 * doc, resolves its secret, acquires (or reuses) the pooled session, and
 * runs the command via `session.exec()`.
 *
 * # Why this is a separate function
 *
 * The inline-SSH path is an entire ~250 line ssh2 promise dance. The
 * environment path is a 30-line acquire+exec. Splitting them keeps the
 * inline path completely unchanged for backwards compat, while letting the
 * env path stay readable.
 *
 * # State streaming
 *
 * `EnvironmentSession.exec` is request/response — it doesn't stream output
 * mid-command (the underlying ssh2 stream is buffered into stdout/stderr
 * tails before resolving). We still emit `tool_start` and a final
 * `tool_output` so the UI sees activity. For chunk-by-chunk streaming the
 * caller should use the inline path or the upcoming `ssh_run_async` (Phase
 * D) which is purpose-built for long-running commands.
 *
 * # Userid
 *
 * Pulled from `context.state.userId` (graph state root) — this is the
 * userId of the run that triggered the tool. The access check inside
 * `loadAndResolveEnvironment` enforces owner-OR-public.
 */
async function executeViaEnvironment(args: ExecuteViaEnvironmentArgs): Promise<NativeMcpResult> {
  const { environmentId, command, workingDir, timeout, env, context, publisher, runId, nodeId } = args;
  const startTime = Date.now();
  // Identity source — the DELEGATED caller identity (state.callerUserId, set
  // by buildInitialState iff the run executes as executionIdentity:'caller')
  // takes precedence: a delegated run must resolve environments and SSH
  // credentials against the CALLER, never the automation owner. Falls back to
  // the run owner (state.userId) for normal runs, with a defensive
  // state.data.* fallback for callers that didn't go through the standard
  // graph init path.
  const userId =
    (context?.state as AnyObject | undefined)?.callerUserId
    || (context?.state as AnyObject | undefined)?.data?.callerUserId
    || (context?.state as AnyObject | undefined)?.userId
    || (context?.state as AnyObject | undefined)?.data?.userId
    || '';

  console.log(`[ssh_shell] env=${environmentId} cmd: ${command.substring(0, 200)}${command.length > 200 ? '...' : ''}`);
  if (runId) console.log(`[ssh_shell] Run: ${runId}, Node: ${nodeId}, User: ${userId}`);

  if (!userId) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: `ssh_shell with environmentId requires a userId in graph state — got empty. This usually means the tool was invoked outside a run context.`,
        }),
      }],
      isError: true,
    };
  }

  // ── Load + access-check + secret-resolve ────────────────────────────────
  let env_, sshKey;
  try {
    const resolved = await loadAndResolveEnvironment(environmentId, userId);
    env_ = resolved.env;
    sshKey = resolved.sshKey;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
    console.error(`[ssh_shell] Environment resolution failed for ${environmentId}: ${msg}`);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: msg,
          code,
          environmentId,
        }),
      }],
      isError: true,
    };
  }

  // ── Acquire session (pooled — first call opens, rest reuse) ─────────────
  let session;
  try {
    session = await environmentManager.acquire(env_, sshKey, userId);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[ssh_shell] EnvironmentManager.acquire failed for ${environmentId}: ${msg}`);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: `Failed to acquire environment session: ${msg}`,
          environmentId,
        }),
      }],
      isError: true,
    };
  }

  if (publisher) {
    try {
      (publisher as AnyObject).publish({
        type: 'tool_start',
        nodeId,
        data: {
          tool: 'ssh_shell',
          environmentId,
          host: env_.host,
          user: env_.user,
          command: command.substring(0, 200),
          timestamp: Date.now(),
          mode: 'environment',
        },
      });
    } catch (pubErr: unknown) {
      const msg = pubErr instanceof Error ? pubErr.message : String(pubErr);
      console.warn('[ssh_shell] Failed to publish tool_start:', msg);
    }
  }

  // ── Exec ────────────────────────────────────────────────────────────────
  try {
    let streamedBytes = 0;
    const result = await session.exec(command, {
      cwd: workingDir,
      env,
      timeout: timeout > 0 ? timeout : undefined,
      abortSignal: context?.abortSignal || undefined,
      onChunk: (chunk) => {
        streamedBytes += chunk.chunk.length;
        if (context?.onChunk) {
          try {
            context.onChunk(chunk.chunk, chunk.stream);
          } catch (cbErr: unknown) {
            const msg = cbErr instanceof Error ? cbErr.message : String(cbErr);
            console.warn('[ssh_shell] onChunk callback error:', msg);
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

    console.log(`[ssh_shell] env=${environmentId} completed in ${duration}ms exitCode=${result.exitCode} stdout=${result.stdout.length}B stderr=${result.stderr.length}B`);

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
          environmentId,
        }),
      }],
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const duration = Date.now() - startTime;
    // Carry the session's own failure code when it has one (DesktopAgentError:
    // ENV_OFFLINE, capability_disabled, payload_too_large). Without it an
    // offline push connector reads as a generic exec failure and the agent
    // retries a machine that is not there.
    const sessionCode = (err as { code?: unknown })?.code;
    const code = typeof sessionCode === 'string' && sessionCode ? sessionCode : undefined;
    console.error(`[ssh_shell] env=${environmentId} exec failed after ${duration}ms${code ? ` (${code})` : ''}: ${msg}`);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: msg,
          ...(code ? { code } : {}),
          mayHaveRun: (err as { mayHaveRun?: boolean })?.mayHaveRun,
          environmentId,
          durationMs: duration,
        }),
      }],
      isError: true,
    };
  }
}

export default sshShell;
// Also export as module.exports for CJS require() compatibility (the .js files use require())
module.exports = sshShell;
