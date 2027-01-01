/**
 * EnvironmentManager — per-process pool of EnvironmentSession instances.
 *
 * # What this is
 *
 * A worker-process singleton that owns the live sessions. A worker runs graphs
 * for many people, so sessions belong to their caller: one per environment,
 * userId, SSH credential and target (`sessionKey`). The first `acquire()` of a
 * key opens a fresh session; later calls with the same key return it and reset
 * its idle timer. `status()`, `ids()` and `forceClose()` go by environmentId.
 * After `idleTimeoutMs` of no activity (or `maxLifetimeMs` of total uptime),
 * the session closes itself and removes itself from the pool.
 *
 * # Why this exists (Phase A scope)
 *
 * Coding-agent tools (fs pack — Phase C, process pack — Phase D) make many
 * small operations against the same SSH target. Without pooling, every tool
 * call would pay the SSH handshake cost (~hundreds of ms) AND the network
 * would see a thundering herd of TCP open/close churn.
 *
 * The manager is the "thin pool" layer that turns one-shot tool calls into
 * a long-lived, drop-tolerant connection. The actual SSH machinery lives in
 * `EnvironmentSession`.
 *
 * # Phase A vs Phase B division
 *
 * Phase A (this PR) is **pure runtime**. The manager NEVER:
 *   - Touches MongoDB. Callers load the `IEnvironment` doc themselves.
 *   - Resolves secrets. Callers pass the resolved `sshKey: string` in.
 *   - Checks per-user access. Callers handle authorization themselves.
 *
 * Phase B will add a thin wrapper (in webapp / worker entry points) that
 * does the lookup + secret resolution + access check, then calls
 * `acquire()` here. Keeping the manager free of that infrastructure means
 * Phase A is testable in complete isolation (no Mongo, no Redis, no
 * `@redbtn/redsecrets`).
 *
 * # Singleton pattern
 *
 * Same shape as `runControlRegistry`: one instance per worker process,
 * exported as a module-level constant. The class is also exported so tests
 * can construct fresh instances and avoid state bleed.
 *
 * @module lib/environments/EnvironmentManager
 */

import { createHash } from 'node:crypto';
import { EnvironmentSession, type SshClientFactory, type OnExecCompleteHandler } from './EnvironmentSession';
import { DesktopAgentSession } from './DesktopAgentSession';
import { BrowserSession } from './BrowserSession';
import type { IEnvironmentSession } from './IEnvironmentSession';
import { getProcessMeteringClient } from '../run/meteringClient';

/**
 * redToken usage metering for an environment session that just closed. Emits one
 * `environment` event series (per-hour ticks + remainder) for the session's
 * lifetime. Fire-and-forget, fully guarded — metering must never affect a
 * session's teardown. No-op when metering isn't initialised (no run has run yet).
 */
function emitEnvironmentSessionUsage(session: EnvironmentSession): void {
  try {
    const resource = getProcessMeteringClient()?.resource;
    if (!resource || !session.openedAt) return;
    const durationSeconds = Math.max(0, (Date.now() - session.openedAt.getTime()) / 1000);
    if (durationSeconds <= 0) return;
    resource.recordEnvironmentSession({
      runId: session.runIdForMetering || `env-${session.environmentId}`,
      accountId: session.userId, // accountId == redbtn userId
      durationSeconds,
      sessionId: `env-${session.environmentId}-${session.userId}-${session.openedAt.getTime()}`,
      nodeId: session.environmentId,
    });
  } catch (e) {
    console.warn('[metering] environment session emit failed (non-fatal):', e instanceof Error ? e.message : e);
  }
}
import {
  type IEnvironment,
  type EnvironmentStatus,
  type EnvironmentLifecycleEvent,
} from './types';

/**
 * Floor for a push (desktop-agent/cli) session's relay timeout, in ms.
 *
 * `desktop-request` defaults an op with no explicit `timeoutMs` to 12 s, which
 * is a UI-latency budget, not a command budget: a `run_command`/`ssh_copy`/
 * `read_file` against a `cli` connector that took longer than 12 s failed with
 * `No desktop responded within 12000ms` even though the connector answered.
 * 5 min matches `ENV_DEFAULTS.idleTimeoutMs`, the closest existing per-session
 * budget. Tools that want less pass `opts.timeout`, which still wins.
 */
export const DESKTOP_RELAY_MIN_TIMEOUT_MS = 300_000;

/**
 * Ceiling for a push session's relay timeout, in ms.
 *
 * `idleTimeoutMs` is a per-environment field an owner edits and Mongo stores
 * unclamped, so it can arrive as any number at all. Without a ceiling, one
 * fat-fingered value becomes a relay wait that outlives every bound above it:
 * `DesktopAgentSession` has no socket to drop and does not observe
 * `abortSignal`, so nothing shortens the wait once it starts — the op sits on
 * the session's serialized op chain, holding an ioredis pub/sub pair open, and
 * a cancelled run cannot reclaim it.
 *
 * 30 min is the wall above this one: `toolExecutor`'s native tool-step idle
 * watchdog (`NATIVE_TOOL_IDLE_TIMEOUT_MS`, also 30 min) kills the step anyway,
 * so waiting longer buys nothing and only leaves the orphan behind. An explicit
 * `opts.timeout` is caller intent rather than stored config and is NOT clamped
 * here.
 */
export const DESKTOP_RELAY_MAX_TIMEOUT_MS = 1_800_000;

/**
 * Resolve the relay timeout a push session should carry, clamped to
 * `[DESKTOP_RELAY_MIN_TIMEOUT_MS, DESKTOP_RELAY_MAX_TIMEOUT_MS]`.
 *
 * A non-numeric or non-finite `idleTimeoutMs` (a legacy doc holding a string, a
 * `null`, a field that never existed) resolves to the floor rather than to
 * `NaN`: `Math.max(NaN, 300_000)` is `NaN`, and `desktop-request` treats a
 * `NaN` timeout as "unset" and silently reapplies its own 12 s default — the
 * exact bug this floor exists to prevent.
 */
export function resolveDesktopRelayTimeoutMs(idleTimeoutMs?: number | null): number {
  const raw = Number(idleTimeoutMs);
  const base = Number.isFinite(raw) && raw > 0 ? raw : 0;
  return Math.min(Math.max(base, DESKTOP_RELAY_MIN_TIMEOUT_MS), DESKTOP_RELAY_MAX_TIMEOUT_MS);
}

/**
 * Optional dependencies passed into the manager constructor.
 *
 * Tests use `clientFactory` to swap in `MockSshClient` so they can simulate
 * drops without an SSH server. Phase B will pass `onExecComplete` to wire up
 * the Mongo `environmentLogs` write.
 */
export interface EnvironmentManagerOptions {
  clientFactory?: SshClientFactory;
  onExecComplete?: OnExecCompleteHandler;
}

/**
 * What a warm or pending session may be shared by. The credential goes in as a
 * fingerprint, so a rotated key or a moved target opens a new session (the old
 * one ends by its idle or lifetime timer).
 */
function sessionKey(env: IEnvironment, sshKey: string, userId: string): string {
  const credential = createHash('sha256').update(sshKey ?? '').digest('base64');
  return JSON.stringify([env.environmentId, userId, credential, env.kind, env.host, env.port, env.user, env.installId]);
}

interface PooledSession {
  environmentId: string;
  session: IEnvironmentSession;
  /** Set while the session opens: concurrent acquires share it, not two handshakes. */
  opening?: Promise<IEnvironmentSession>;
}

export class EnvironmentManager {
  /** By `sessionKey`, least recently acquired first. */
  private readonly sessions = new Map<string, PooledSession>();

  private clientFactory?: SshClientFactory;
  private onExecComplete?: OnExecCompleteHandler;

  constructor(opts: EnvironmentManagerOptions = {}) {
    this.clientFactory = opts.clientFactory;
    this.onExecComplete = opts.onExecComplete;
  }

  /**
   * Configure (or reconfigure) the global hooks. Useful for test setup and
   * for the worker entry point to wire in the Mongo-backed onExecComplete
   * after the manager singleton has been imported.
   */
  configure(opts: EnvironmentManagerOptions): void {
    if (opts.clientFactory) this.clientFactory = opts.clientFactory;
    if (opts.onExecComplete) this.onExecComplete = opts.onExecComplete;
  }

  /**
   * Get-or-open the caller's session for an environment. Cold path opens a new
   * SSH session; warm path returns the existing one (with its idle timer reset
   * so the session stays alive).
   *
   * # Idempotent under concurrency
   *
   * If the same caller races to acquire a cold environment, the later calls
   * await the first one's opening promise — they end up sharing the same
   * `EnvironmentSession` instance.
   *
   * # Caller responsibilities (NOT this method's job — see Phase B)
   *
   *   - Load the `IEnvironment` doc from Mongo.
   *   - Resolve `env.secretRef` to an actual SSH key via
   *     `@redbtn/redsecrets` (passed in here as the resolved `sshKey`).
   *   - Verify the `userId` has access to this environment.
   */
  async acquire(env: IEnvironment, sshKey: string, userId: string): Promise<IEnvironmentSession> {
    const key = sessionKey(env, sshKey, userId);

    // 1. Warm or pending session of this caller.
    const pooled = this.sessions.get(key);
    if (pooled && (pooled.opening || ['open', 'opening', 'degraded'].includes(pooled.session.state))) {
      // Reset idle timer so this caller's use keeps the session alive.
      pooled.session.touch();
      this.sessions.delete(key);
      this.sessions.set(key, pooled);
      return pooled.opening ?? pooled.session;
    }

    // 2. Cold path — construct session (by kind), kick off open(), record in maps.
    //    Push connectors (desktop-agent/cli) speak the /ws/desktop relay via
    //    DesktopAgentSession; self-hosted uses SSH via EnvironmentSession. Both
    //    implement IEnvironmentSession so the tools don't care which.
    // `browser` gets its OWN session class, not DesktopAgentSession: a
    // browser env has no exec/sftp surface at all, and BrowserSession makes
    // those methods fail loudly as unsupported instead of relaying them to an
    // extension that cannot run them; the browser_* tools dispatch through
    // BrowserSession.browser() instead.
    // A device runs its own small commands (device_* tools) and has no shell or files.
    if (env.kind === 'device') {
      throw new Error(`"${env.name}" is a device: use the device_* tools, it has no shell.`);
    }
    const isBrowser = env.kind === 'browser';
    const isPush = env.kind === 'desktop-agent' || env.kind === 'cli';
    const session: IEnvironmentSession = isBrowser
      ? new BrowserSession(
          env,
          userId,
          env.installId ?? '',
          resolveDesktopRelayTimeoutMs(env.idleTimeoutMs),
        )
      : isPush
      ? new DesktopAgentSession(
          env,
          userId,
          env.installId ?? '',
          // 4th arg is POSITIONAL `timeoutMs` (see the DesktopAgentSession ctor) —
          // NOT an options object. Leaving it off (as this call did) leaves
          // `this.timeoutMs` undefined, so every relay op falls back to
          // desktop-request's DEFAULT_TIMEOUT_MS of 12 s and any exec/sftp longer
          // than that dies with `No desktop responded within 12000ms` while the
          // command keeps running on the connector. Clamped both ways: floored so
          // a push connector gets at least the headroom an SSH session gets,
          // capped so an unclamped Mongo `idleTimeoutMs` cannot mint a relay wait
          // that outlives the tool-step watchdog.
          resolveDesktopRelayTimeoutMs(env.idleTimeoutMs),
        )
      : new EnvironmentSession({
          env,
          sshKey,
          userId,
          clientFactory: this.clientFactory,
          onExecComplete: this.onExecComplete,
        });

    const entry: PooledSession = { environmentId: env.environmentId, session };

    // Forward lifecycle events to the manager so observers can subscribe at
    // the manager level (Phase F dashboard).
    session.on('lifecycle', (evt: EnvironmentLifecycleEvent) => {
      this.emitLifecycle(evt);
      // When a session reaches `closed` (idle/explicit/maxLifetime/etc), drop
      // it from the pool so the next acquire opens a fresh one.
      if (evt.to === 'closed') {
        // SSH-only metering; push sessions have no ssh2 duration to record.
        if (session instanceof EnvironmentSession) emitEnvironmentSessionUsage(session);
        this.drop(key, session);
      }
    });

    this.sessions.delete(key);
    this.sessions.set(key, entry);

    entry.opening = session.open()
      .then(() => session)
      .catch((err) => {
        // Failed to open — clean up the stale entry and propagate.
        this.drop(key, session);
        throw err;
      })
      .finally(() => {
        entry.opening = undefined;
      });

    return entry.opening;
  }

  /** Remove `session`, unless another one has taken its place. */
  private drop(key: string, session: IEnvironmentSession): void {
    if (this.sessions.get(key)?.session === session) this.sessions.delete(key);
  }

  /**
   * Mark a session as no longer needed by this caller.
   *
   * Currently a **no-op** — the idle timer handles eventual close, and we
   * have no real refcounting yet (one caller releasing doesn't mean others
   * aren't using the session). Reserved for future refcounting if we ever
   * need it; the public API shape is locked in now so callers don't need
   * a forklift change later.
   */
  release(_environmentId: string): void {
    // No-op. See JSDoc.
  }

  /**
   * Force-close every caller's session of an environment immediately, also
   * those still opening (their `acquire()` rejects). Used by:
   *   - Operator action (Studio "force close" button — Phase F).
   *   - Schema deletion (when the environment doc is removed — Phase B).
   *   - Test cleanup.
   *
   * Idempotent — closing an unknown environmentId resolves silently.
   */
  async forceClose(environmentId: string): Promise<void> {
    const mine = [...this.sessions].filter(([, pooled]) => pooled.environmentId === environmentId);
    const results = await Promise.allSettled(mine.map(async ([key, { session }]) => {
      try {
        await session.close('force-close');
      } finally {
        // The lifecycle listener should have removed it already, but defensive.
        this.drop(key, session);
      }
    }));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /**
   * Public-facing snapshot of an environment's runtime state: that of the most
   * recently acquired session. Returns null for an unknown environmentId. Used
   * by Phase B's `GET /api/v1/environments/:id/status` route and by Phase F's UI.
   */
  status(environmentId: string): EnvironmentStatus | null {
    // SSH-oriented introspection — read the concrete session's runtime fields.
    const session = [...this.sessions.values()].filter((p) => p.environmentId === environmentId).pop()
      ?.session as EnvironmentSession | undefined;
    if (!session) return null;
    // The reconnect buffer belongs to `EnvironmentSession`. A push
    // (DesktopAgentSession) entry has no socket to drop and therefore no buffer
    // at all, so reading `.length` off the missing queue threw `Cannot read
    // properties of undefined (reading 'length')` and took the whole status
    // call with it — every desktop/workspace environment's status was broken.
    // Called from a lifecycle listener, `emitLifecycle` swallowed the throw, so
    // it only ever surfaced as a line in the worker log.
    const pendingCommands = (session as unknown as { pendingCommands?: unknown[] }).pendingCommands;
    const pendingBytes = (session as unknown as { pendingBytes?: number }).pendingBytes;
    return {
      environmentId,
      userId: session.userId,
      state: session.state,
      openedAt: session.openedAt,
      lastUsedAt: session.lastUsedAt,
      reconnectAttempt: session.reconnectAttempt,
      pendingCommandCount: Array.isArray(pendingCommands) ? pendingCommands.length : 0,
      pendingCommandBytes: typeof pendingBytes === 'number' ? pendingBytes : 0,
    };
  }

  /**
   * Snapshot of all currently registered environment IDs. For tests /
   * diagnostics / operational metrics. Cheap — just a map keys clone.
   */
  ids(): string[] {
    return [...new Set(Array.from(this.sessions.values(), (p) => p.environmentId))];
  }

  /**
   * Number of sessions currently in the pool (any state). For tests +
   * metrics. Note: a session in `closed` state would have been removed by
   * the lifecycle listener, so this typically counts only live sessions.
   */
  size(): number {
    return this.sessions.size;
  }

  /**
   * Close every session in the pool. Used by the worker's graceful shutdown
   * path so we don't leak SSH connections when the process exits.
   *
   * Returns when all sessions have finished closing (or an upper bound of
   * each session's individual close latency — they run in parallel).
   */
  async closeAll(): Promise<void> {
    const sessions = Array.from(this.sessions.values(), (p) => p.session);
    await Promise.allSettled(sessions.map((s) => s.close('manager-close-all')));
    this.sessions.clear();
  }

  /**
   * For tests: clear the singleton without going through close(). Use this
   * BETWEEN tests, NOT in production — actual production teardown should
   * call `closeAll()`.
   *
   * This forcibly nukes every session reference WITHOUT awaiting their
   * close() — useful when a test injected a mock client that never resolves
   * its close events. Listeners are removed first so emitted lifecycle
   * events from the leftover sessions don't pollute later tests.
   */
  __reset(): void {
    for (const { session } of this.sessions.values()) {
      try { session.removeAllListeners(); } catch { /* ignore */ }
    }
    this.sessions.clear();
    // Also drop the listener set so leftover lifecycle subscribers from
    // previous tests don't fire on the next run.
    this.listeners.clear();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle event broadcast
  // ---------------------------------------------------------------------------

  private listeners = new Set<(evt: EnvironmentLifecycleEvent) => void>();

  /**
   * Subscribe to lifecycle events for ALL sessions managed by this manager.
   * Returns an unsubscribe function. Phase F (Studio UI) will use this to
   * push live state updates into a dashboard.
   *
   * Listeners are call-protected — a throw inside one listener doesn't
   * interrupt subsequent listeners.
   */
  onLifecycle(listener: (evt: EnvironmentLifecycleEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitLifecycle(evt: EnvironmentLifecycleEvent): void {
    for (const l of this.listeners) {
      try {
        l(evt);
      } catch (err) {
        console.warn(`[EnvironmentManager] lifecycle listener threw:`, err);
      }
    }
  }
}

/**
 * Process singleton. One per worker. Tests should construct their own
 * `new EnvironmentManager()` (or call `__reset()` between tests) to avoid
 * cross-test state bleed.
 */
export const environmentManager = new EnvironmentManager();
