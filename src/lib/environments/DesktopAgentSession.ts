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
 * ## A restart of the hub
 *
 * The runner drops off the hub and is back within seconds, and the command it
 * was running goes on meanwhile. So an absence of up to `PRESENCE_GAP_MS` is not
 * a verdict: a new op waits for the machine, a running one keeps its answer
 * channel open. A connector that knows `resultAck` sends the result it could not
 * deliver after it registers again. While a command is unanswered we ask what
 * became of it every `STATUS_EVERY_MS` (`exec_status`): a runner that died and is
 * back within seconds leaves no gap to see. An older connector ignores the
 * question, and the relay timeout decides, as it always did. The op itself is
 * never sent a second time, and a command we stop waiting for is cancelled.
 *
 * @module lib/environments/DesktopAgentSession
 */

import { EventEmitter } from 'events';
import { requestDesktopRaw, type ExecStatus, type RelayLink } from '../tools/native/desktop-request';
import {
  probeDesktopPresence,
  PRESENCE_GAP_MS,
  type LivenessResult,
} from './desktop-presence';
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
 * so a prolonged absence can be detected well before a long relay timeout.
 */
export const LIVENESS_POLL_MS = 10_000;

/** How often to look while the machine is away. */
export const GAP_POLL_MS = 2_000;

/** How long a command may be silent, since it was sent or the machine came back, before we ask about it (again). */
export const STATUS_EVERY_MS = 30_000;

/** The most an op gets beyond its relay timeout: a gap, the question after it, and the answer. */
export const OVERTIME_MS = PRESENCE_GAP_MS + STATUS_EVERY_MS + RELAY_GRACE_MS;

/**
 * Error code for "the connector does not know this op any more": it restarted,
 * or gave up the kept result. Nobody can say whether the op ran.
 */
export const COMMAND_LOST = 'COMMAND_LOST';

/** Error thrown when a relay op fails (connector error, timeout, oversized, offline). */
export class DesktopAgentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /** The op was sent and its outcome is unknown: it must not be repeated unasked. */
    public readonly mayHaveRun = false,
  ) {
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
  /** The absence we are in: when it began and when we last saw it. Null while the machine is there. */
  private absence: { since: number; seenAt: number } | null = null;

  constructor(
    private readonly env: IEnvironment,
    private readonly userId: string,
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
    const inTurn = opts.alongside
      ? (op: () => Promise<ExecResult>) => op()
      : (op: () => Promise<ExecResult>) => this.serialize(op);
    return inTurn(async () => {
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
      let receivedChunk = false;
      const onChunk = (chunk: ExecChunk) => {
        receivedChunk = true;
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
          onSent: opts.onSent,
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
      if (!receivedChunk && opts.onChunk) {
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
   * Before: wait for a machine that has just dropped off the hub, and refuse one
   * that stays away. During: keep the answer channel open across the same gap.
   * An absence longer than `PRESENCE_GAP_MS` ends either wait with `ENV_OFFLINE`
   * instead of holding the step for the full relay timeout.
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
      onSent?: () => void;
      abortSignal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    await this.waitForMachine(extra?.abortSignal);

    return new Promise((resolve, reject) => {
      let settled = false;
      let link: RelayLink | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let away = false;
      let hadGap = false;
      /** When we last asked what became of the op, or the machine came back. */
      let askedAt = 0;
      /** The relay timeout does not count before this: the answer may still be on its way. */
      let holdUntil = 0;
      /** The end of that patience, however often the hub restarts. */
      let latestEnd: number | null = null;

      /** Settle once, and let go of the relay: at most a cancel is sent for this op afterwards. */
      const settle = (how: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        link?.close();
        how();
      };

      let checking: Promise<void> | undefined;
      let awaitingStatus = false;

      const look = async (): Promise<void> => {
        const result = await this.probeLiveness().catch(() => null);
        if (settled) return;
        const now = Date.now();
        const sentAt = link?.deliveredAt() ?? null;
        if (result?.verdict === 'offline') {
          away = hadGap = true;
          awaitingStatus = false;
          if (this.absentForMs() >= PRESENCE_GAP_MS) {
            const err = this.offlineError(sentAt === null
              ? `The ${kind} request was not sent`
              : `The ${kind} request had been sent before that and may have run`, sentAt !== null);
            return settle(() => reject(err));
          }
          return;
        }
        this.absence = null;
        if (away) {
          away = false;
          askedAt = now;
          holdUntil = now + STATUS_EVERY_MS + RELAY_GRACE_MS;
        }
        if (kind !== 'exec' || sentAt === null) return;
        // The relay repeats a cancel until a hub has it. The hub may still have
        // lost it, or passed it on before the command itself.
        if (extra?.abortSignal?.aborted) link?.send('exec_cancel').catch(() => undefined);
        if (now >= Math.max(sentAt, askedAt) + STATUS_EVERY_MS) {
          askedAt = now;
          awaitingStatus = true;
          // Without an answer (an old connector) the relay deadline decides.
          link?.send('exec_status').catch(() => undefined);
        }
      };

      // The relay deadline can fall between polls. Share any probe in
      // progress and check once more before closing the reply channel.
      const check = (): Promise<void> => {
        if (checking) return checking;
        if (timer) clearTimeout(timer);
        checking = look().finally(() => {
          checking = undefined;
          if (!settled) schedule();
        });
        return checking;
      };

      const schedule = (): void => {
        timer = setTimeout(() => void check(), away ? GAP_POLL_MS : LIVENESS_POLL_MS);
        // Never let the poller hold the process open on its own.
        timer.unref?.();
      };

      const onStatus = (status: ExecStatus): void => {
        if (!awaitingStatus) return;
        awaitingStatus = false;
        if (status === 'unknown') {
          settle(() => reject(new DesktopAgentError(COMMAND_LOST,
            `The connector of environment ${this.environmentId} does not know this ${kind} request (any more): it was ` +
            'restarted, or never got it. It may have run, in full or in part: check before you run it again', true)));
          return;
        }
        // `done`: the result is on its way again. `running`: after a gap it may come a little late.
        if (hadGap || status === 'done') holdUntil = Date.now() + RELAY_GRACE_MS;
      };

      schedule();
      requestDesktopRaw({
        userId: this.userId,
        installId: this.installId,
        kind,
        timeoutMs,
        payload,
        onChunk: extra?.onChunk,
        onSent: extra?.onSent,
        abortSignal: extra?.abortSignal,
        deliveryWaitMs: PRESENCE_GAP_MS,
        keepWaiting: async () => {
          const end = (latestEnd ??= Date.now() + OVERTIME_MS);
          const wait = (): boolean => Date.now() < end && (away || Date.now() < holdUntil);
          if (wait()) return true;
          await check();
          return wait();
        },
        onOpen: (opened) => {
          link = opened;
          if (settled) opened.close();
        },
        onStatus,
      }).then(
        (reply: Record<string, unknown>) => settle(() => resolve(reply)),
        (err: unknown) => settle(() => reject(err)),
      );
    });
  }

  /** Return once the machine is on the hub; throw `ENV_OFFLINE` when it stays away. */
  private async waitForMachine(abortSignal?: AbortSignal): Promise<void> {
    for (;;) {
      const result = await this.probeLiveness();
      if (result.verdict !== 'offline') {
        this.absence = null;
        return;
      }
      if (this.absentForMs() >= PRESENCE_GAP_MS) {
        throw this.offlineError('The request was not run');
      }
      if (abortSignal?.aborted) throw new DesktopAgentError('command_cancelled', 'Command killed by interrupt');
      await new Promise((r) => setTimeout(r, GAP_POLL_MS));
    }
  }

  /** Note that the machine is away right now, and say for how long it has been. */
  private absentForMs(): number {
    const now = Date.now();
    // Not looked at for longer than a gap lasts: it may have been back in between.
    if (!this.absence || now - this.absence.seenAt > PRESENCE_GAP_MS) this.absence = { since: now, seenAt: now };
    this.absence.seenAt = now;
    return now - this.absence.since;
  }

  /** Ask the hub whether this connector is still registered. Never throws. */
  private probeLiveness(): Promise<LivenessResult> {
    return probeDesktopPresence({
      userId: this.userId,
      installId: this.installId,
      lastSeenAt: this.env.lastSeenAt,
      checkCommandChannel: true,
    });
  }

  private offlineError(outcome: string, mayHaveRun = false): DesktopAgentError {
    // The environment document is a snapshot. Even on the first operation
    // only a continuously observed absence establishes the duration.
    const absent = offlineMessage(this.environmentId, Math.round(this.absentForMs() / 1000));
    return new DesktopAgentError(ENV_OFFLINE, `${absent}. ${outcome}`, mayHaveRun);
  }

  private replyError(reply: Record<string, unknown> | null | undefined, kind: string): DesktopAgentError {
    const err = (reply?.error ?? {}) as { code?: string; message?: string; mayHaveRun?: boolean };
    return new DesktopAgentError(err.code ?? 'desktop_failed',
      err.message ?? `${kind} failed on desktop-agent environment ${this.environmentId}`, err.mayHaveRun === true);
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
