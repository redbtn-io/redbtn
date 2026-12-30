import { AsyncLocalStorage } from 'node:async_hooks';
/**
 * DesktopAgentSession — an IEnvironmentSession over the push-connector relay
 * (exec-binding Goal 4, P4b).
 *
 * Implements the SAME surface as `EnvironmentSession` but instead of an ssh2
 * socket it round-trips through the existing `/ws/desktop` gateway relay
 * (`requestDesktopRaw` → `desktop:cmd:{userId}:{installId}` → `desktop:reply:{id}`).
 * So the env tools (`run_command`/`ssh_shell`/`read_file`/`ssh_copy`) work against
 * a `desktop-agent`/`cli` connector with NO tool changes — the concrete class is
 * chosen by `env.kind` in `EnvironmentManager.acquire` (P4c).
 *
 * MVP is BUFFERED exec (reuses the existing `desktop_exec` wire shape). Live
 * streaming (`desktop:stream:{id}` chunks, D15) layers on in P4d once the gateway
 * forwards `exec_chunk` and the connector emits them — buffered is the degrade path.
 *
 * SFTP rides new relay kinds (`sftp_read`/`sftp_write`/`sftp_stat`/`sftp_readdir`)
 * the connector implements in Goal 5. Payloads are base64; a single sftp payload is
 * capped (EXEC_SFTP_MAX_BYTES) — larger reads/writes must chunk via offset/length.
 *
 * There is no socket to hold open. Readiness is the hub's own presence key
 * (`desktop-presence.ts`), checked before a relay op and re-checked while one is
 * in flight; the relay timeout remains the backstop for everything presence
 * cannot see. `open()`/`close()` just manage lifecycle state so the manager pool
 * evicts correctly.
 *
 * @module lib/environments/DesktopAgentSession
 */

import { EventEmitter } from 'events';
import { requestDesktopRaw } from '../tools/native/desktop-request';
import { probeDesktopPresence, type LivenessResult } from './desktop-presence';
import type { IEnvironmentSession } from './IEnvironmentSession';
import type {
  IEnvironment,
  ExecOptions,
  ExecResult,
  ExecChunk,
  SftpReadOptions,
  SftpWriteOptions,
  SftpStatResult,
  SftpDirEntry,
  EnvironmentLifecycleState,
} from './types';

/** Max bytes for a single sftp payload over the relay (Redis pub/sub, not a stream). */
const SFTP_MAX_BYTES = (() => {
  const v = parseInt(process.env.EXEC_SFTP_MAX_BYTES ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : 8 * 1024 * 1024; // 8 MB
})();

/**
 * Headroom the relay wait gets ON TOP of the command's own budget, in ms.
 *
 * These are two different clocks and they must not be set to the same number.
 * The connector runs the command under `payload.timeoutMs` and, when that
 * elapses, kills it and replies with a real exec result. The engine waits
 * `timeoutMs` for that reply. Set them equal — which is exactly what
 * `timeoutMs: opts.timeout` did — and the two fire together: the engine
 * abandons the round trip in the same tick the connector is composing its
 * answer, so a plain command timeout comes back as
 * `desktop_failed: No desktop responded within 120000ms`. That message is a
 * presence error. It sends the reader hunting a disconnected connector when the
 * connector was connected and answering, and it loses the stdout/stderr the
 * connector had already captured.
 *
 * 30 s covers the connector's kill-and-reply (SIGTERM, drain, publish) plus a
 * Redis pub/sub hop, with room for a loaded box. Long enough that the connector
 * always wins the race; short enough that a genuinely absent connector is still
 * detected inside the step budget.
 */
export const RELAY_GRACE_MS = 30_000;

/**
 * Error code for "the hub says this connector is gone".
 *
 * Distinct from `desktop_failed`, which every relay timeout already produces and
 * which reads as "nothing answered — maybe it is slow". `ENV_OFFLINE` is a
 * verdict, not a guess: the gateway's presence key for this install is absent,
 * so no amount of further waiting can help. Tools surface the code so the agent
 * can report blocked in one turn instead of burning the step budget.
 */
export const ENV_OFFLINE = 'ENV_OFFLINE';

/**
 * How often a relay op in flight re-checks that the connector is still there.
 *
 * The pre-flight check alone would not have caught the 2026-09-15 incident: the
 * hub was redeployed WHILE tool calls were already waiting, so the environment
 * went offline mid-op. 10 s is ~7x cheaper than the 70 s presence TTL it polls,
 * so the worst case is one poll interval of wasted wait rather than the full
 * relay timeout, and the probe is a single Redis `EXISTS`.
 */
export const LIVENESS_POLL_MS = 10_000;

/** Error thrown when a relay op fails (connector error, timeout, oversized, offline). */
export class DesktopAgentError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'DesktopAgentError';
  }
}

/** The message an `ENV_OFFLINE` failure carries. Shared so tests pin one string. */
export function offlineMessage(environmentId: string, offlineForSeconds?: number): string {
  const n = offlineForSeconds ?? 0;
  return (
    `Environment ${environmentId} is offline (no presence for ${n} s); ` +
    'the runner may have lost its hub session'
  );
}

export class DesktopAgentSession extends EventEmitter implements IEnvironmentSession {
  readonly environmentId: string;
  state: EnvironmentLifecycleState = 'closed';
  private opChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly env: IEnvironment,
    readonly userId: string,
    private readonly installId: string,
    private readonly timeoutMs?: number,
  ) {
    super();
    this.environmentId = env.environmentId;
  }

  async open(): Promise<void> {
    // No socket. Presence is the readiness check; the relay timeout is the
    // detector. Mark open so the pool treats us as live.
    this.transition('open');
  }

  async close(reason = 'explicit'): Promise<void> {
    this.transition('closed', reason);
  }

  /** Keepalive no-op — push sessions have no idle socket to keep warm. */
  touch(): void {
    /* intentional no-op */
  }

  // ── exec ────────────────────────────────────────────────────────────────
  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (opts.onChunk) opts = { ...opts, onChunk: AsyncLocalStorage.bind(opts.onChunk) };
    return this.serialize(async () => {
      // The connector's command budget. Falling back to the session budget is
      // load-bearing, not tidiness: this used to be `opts.timeout` alone, so
      // every tool that calls exec without a timeout (`read_file`, `glob`,
      // `grep_files`, `list_dir`, `ssh_shell` at its default of 0) shipped a
      // payload with NO timeoutMs. The connector then ran the command with no
      // budget at all, the engine gave up at the session timeout, and the
      // process stayed alive on the user's machine with nothing left holding a
      // handle to it. Every exec now carries a budget the far side can enforce.
      // `ExecOptions.timeout` documents 0 as "no timeout", and a bad caller can
      // hand over NaN; neither is a budget, so both defer to the session's.
      const explicit = Number(opts.timeout);
      const commandTimeoutMs = Number.isFinite(explicit) && explicit > 0 ? explicit : this.timeoutMs;
      const chunksReceived: ExecChunk[] = [];
      const onChunk = (chunk: ExecChunk) => {
        chunksReceived.push(chunk);
        try {
          this.emit('exec_chunk', {
            environmentId: this.environmentId,
            command,
            ...chunk,
          });
        } catch { /* best-effort emit */ }
        opts.onChunk?.(chunk);
      };

      const reply = await this.roundTrip(
        'exec',
        {
          command,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          // Isolate nested CLI invocations from the parent terminal session
          // (REDBTN_NO_SESSION=1 → CLI runs sessionless, no phantom turns).
          // The connector allowlists this non-secret flag through its scrub.
          env: { ...(opts.env ?? {}), REDBTN_NO_SESSION: '1' },
          ...(commandTimeoutMs !== undefined ? { timeoutMs: commandTimeoutMs } : {}),
        },
        // Strictly longer than the command budget — see RELAY_GRACE_MS.
        commandTimeoutMs !== undefined ? commandTimeoutMs + RELAY_GRACE_MS : undefined,
        {
          onChunk,
          abortSignal: opts.abortSignal,
        },
      );
      if (!reply || reply.ok !== true) {
        throw this.replyError(reply, 'exec');
      }
      const r = (reply.result ?? {}) as Partial<ExecResult>;
      const stdout = typeof r.stdout === 'string' ? r.stdout : '';
      const stderr = typeof r.stderr === 'string' ? r.stderr : '';

      // Buffered fallback for older connectors that don't emit chunks
      if (chunksReceived.length === 0 && opts.onChunk) {
        if (stdout) {
          opts.onChunk({ stream: 'stdout', chunk: stdout, seq: 0 });
        }
        if (stderr) {
          opts.onChunk({ stream: 'stderr', chunk: stderr, seq: stdout ? 1 : 0 });
        }
      }

      return {
        stdout,
        stderr,
        exitCode: typeof r.exitCode === 'number' ? r.exitCode : (reply.ok ? 0 : 1),
        durationMs: typeof r.durationMs === 'number' ? r.durationMs : 0,
        truncated: r.truncated === true,
      };
    });
  }

  // ── sftp ──────────────────────────────────────────────────────────────────
  sftpRead(path: string, opts: SftpReadOptions = {}): Promise<Buffer> {
    return this.serialize(async () => {
      const reply = await this.relay('sftp_read', { path, ...opts });
      const b64 = (reply.result as { contentB64?: string } | undefined)?.contentB64 ?? '';
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > SFTP_MAX_BYTES) {
        throw new DesktopAgentError('payload_too_large',
          `sftpRead of ${path} exceeds ${SFTP_MAX_BYTES} bytes; read a byte range (offset/length).`);
      }
      return buf;
    });
  }

  sftpWrite(path: string, content: Buffer | string, opts: SftpWriteOptions = {}): Promise<void> {
    return this.serialize(async () => {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      if (buf.length > SFTP_MAX_BYTES) {
        throw new DesktopAgentError('payload_too_large',
          `sftpWrite of ${path} exceeds ${SFTP_MAX_BYTES} bytes; write in chunks.`);
      }
      await this.relay('sftp_write', {
        path,
        contentB64: buf.toString('base64'),
        ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      });
    });
  }

  sftpStat(path: string): Promise<SftpStatResult> {
    return this.serialize(async () => {
      const reply = await this.relay('sftp_stat', { path });
      const s = (reply.result ?? {}) as Record<string, unknown>;
      return {
        size: Number(s.size ?? 0),
        mode: Number(s.mode ?? 0),
        modifiedAt: s.modifiedAt ? new Date(s.modifiedAt as string | number) : new Date(0),
        isDirectory: s.isDirectory === true,
        isFile: s.isFile === true,
        isSymbolicLink: s.isSymbolicLink === true,
      };
    });
  }

  sftpReaddir(path: string): Promise<SftpDirEntry[]> {
    return this.serialize(async () => {
      const reply = await this.relay('sftp_readdir', { path });
      const entries = ((reply.result as { entries?: unknown[] } | undefined)?.entries ?? []) as Record<string, unknown>[];
      return entries.map((e) => ({
        name: String(e.name ?? ''),
        type: (['file', 'dir', 'link', 'other'].includes(String(e.type)) ? e.type : 'other') as SftpDirEntry['type'],
        size: Number(e.size ?? 0),
        modifiedAt: e.modifiedAt ? new Date(e.modifiedAt as string | number) : new Date(0),
      }));
    });
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /** Round-trip a relay op; throw a mapped error on failure. */
  private async relay(kind: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const reply = await this.roundTrip(kind, payload, this.timeoutMs);
    if (!reply || reply.ok !== true) throw this.replyError(reply, kind);
    return reply;
  }

  /**
   * One relay round-trip, fenced by the hub's presence key.
   *
   * Before: refuse to start an op against a connector the hub has already lost.
   * During: re-probe every `LIVENESS_POLL_MS` and abandon the wait the moment
   * the verdict flips — the redeploy case, where the connector was live when the
   * op started. Either way the caller gets `ENV_OFFLINE` in seconds instead of
   * holding the step for the full relay timeout.
   *
   * A probe that cannot reach a verdict resolves to `unknown` and is treated as
   * online, so a Redis hiccup can never fail a run that would otherwise work.
   */
  private async roundTrip(
    kind: string,
    payload: Record<string, unknown>,
    timeoutMs: number | undefined,
    extra?: {
      onChunk?: (chunk: ExecChunk) => void;
      abortSignal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    const before = await this.probeLiveness();
    if (before.verdict === 'offline') throw this.offlineError(before);

    const work = requestDesktopRaw({
      userId: this.userId,
      installId: this.installId,
      kind,
      timeoutMs,
      payload,
      onChunk: extra?.onChunk,
      abortSignal: extra?.abortSignal,
    }) as Promise<Record<string, unknown>>;

    return this.watchLiveness(work);
  }

  /** Ask the hub whether this connector is still registered. Never throws. */
  private probeLiveness(): Promise<LivenessResult> {
    return probeDesktopPresence({
      userId: this.userId,
      installId: this.installId,
      lastSeenAt: this.env.lastSeenAt,
    });
  }

  private offlineError(result: LivenessResult): DesktopAgentError {
    return new DesktopAgentError(ENV_OFFLINE, offlineMessage(this.environmentId, result.offlineForSeconds));
  }

  /**
   * Settle with `work`, or reject early with `ENV_OFFLINE` if the environment
   * goes offline while we wait.
   *
   * An abandoned `work` is left to its own timeout: `requestDesktopRaw` tears
   * its Redis pair down in a `finally` regardless of who is still listening, and
   * failing fast is the entire point — holding the op chain for a connector that
   * is gone is the bug.
   */
  private watchLiveness<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setInterval(() => void poll(), LIVENESS_POLL_MS);
      // Never let the poller hold the process open on its own.
      if (typeof timer.unref === 'function') timer.unref();

      /** Claim the single settlement slot; false when someone already has it. */
      const claim = (): boolean => {
        if (settled) return false;
        settled = true;
        clearInterval(timer);
        return true;
      };

      const poll = async (): Promise<void> => {
        if (settled) return;
        const result = await this.probeLiveness();
        if (settled || result.verdict !== 'offline') return;
        if (claim()) reject(this.offlineError(result));
      };

      work.then(
        (value) => {
          if (claim()) resolve(value);
        },
        (err: unknown) => {
          if (claim()) reject(err);
        },
      );
    });
  }

  private replyError(reply: Record<string, unknown> | null | undefined, kind: string): DesktopAgentError {
    const err = (reply?.error ?? {}) as { code?: string; message?: string };
    return new DesktopAgentError(err.code ?? 'desktop_failed',
      err.message ?? `${kind} failed on desktop-agent environment ${this.environmentId}`);
  }

  private transition(to: EnvironmentLifecycleState, reason = ''): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.emit('lifecycle', { environmentId: this.environmentId, from, to, reason, at: new Date() });
  }

  /** Serialize ops behind any prior in-flight op (mirrors EnvironmentSession). */
  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(() => op(), () => op());
    this.opChain = next.catch(() => undefined);
    return next;
  }
}
