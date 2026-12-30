import { setTimeout as delay } from 'node:timers/promises';
import { boundPublisher, currentInvocation, runIdentity } from './identity';
import { RunLock, type RunLockHandle } from './run-lock';

const WAIT_MS = 60_000;
const TTL_SECONDS = 55;

// A disconnected Redis client may queue a command beyond the wait budget.
// A late successful SET owns a real lease and must stop renewing it.
async function beforeDeadline<T>(work: Promise<T>, deadline: number, onLate?: (value: T) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (onLate) void work.then(onLate, () => {});
      reject(new Error('Timed out waiting for the Environment turn service.'));
    }, Math.max(0, deadline - Date.now()));
  });
  try { return await Promise.race([work, timeout]); }
  finally { clearTimeout(timer); }
}

/** Shared across workers. A screen turn lasts until teardown, a command slot for one call. */
export class EnvironmentTurns {
  private readonly held = new Set<RunLockHandle>();
  private readonly screens = new Map<string, Promise<RunLockHandle>>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly cleanup = new Map<string, () => Promise<void>>();
  private closing?: Promise<void>;

  constructor(
    private readonly locks: Pick<RunLock, 'acquire' | 'renew'> & Partial<Pick<RunLock, 'holder'>>,
    private readonly signal: AbortSignal,
    private readonly status: (message: string) => Promise<void>,
    private readonly waitMs = WAIT_MS,
    private readonly kind: 'run' | 'voice' | 'tool' = 'run',
    private readonly warn: (message: string) => Promise<void> = status,
  ) {
    signal.addEventListener('abort', () => { void this.close(); }, { once: true });
  }

  private check() {
    this.signal.throwIfAborted();
    if (this.closing) throw new Error('Environment access ended.');
  }

  private async acquire(id: string, label: string, screen: boolean, deadline: number): Promise<RunLockHandle> {
    const keys = screen ? [`desktop:${id}`] : [0, 1].map(i => `desktop-command:${id}:${i}`);
    let reason = `${label} is busy with another run (${screen ? 'screen and input' : 'both command slots'}).`;
    let waiting = false;
    for (;;) {
      for (const key of keys) {
        this.check();
        const request = this.locks.acquire(key, { ttlSeconds: TTL_SECONDS, renewalIntervalMs: 15_000, holderKind: this.kind });
        const handle = await beforeDeadline(request, deadline, late => {
          if (late) void late.release().catch(() => {});
        });
        if (!handle) continue;
        this.held.add(handle);
        if (this.closing || this.signal.aborted) {
          await this.release(handle);
          this.check();
        }
        return handle;
      }
      const holders = await beforeDeadline(Promise.all(keys.map(key => this.locks.holder?.(key))), deadline);
      const description = holders.filter(Boolean).join(', ');
      if (description) {
        reason = `${label} is busy (${screen ? 'screen and input' : 'both command slots'}). Held by ${description}.`;
      }
      if (!waiting) {
        // Reporting progress must not extend the acquisition deadline.
        void Promise.resolve(this.status(`${reason} Waiting up to ${this.waitMs / 1000} seconds.`)).catch(() => {});
        waiting = true;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting. ${reason}`);
      await delay(Math.min(500, left), undefined, { signal: this.signal });
    }
  }

  async use<T>(id: string, label: string, screen: boolean, action: () => Promise<T>): Promise<T> {
    this.check();
    const deadline = Date.now() + this.waitMs;
    let pending = screen ? this.screens.get(id) : undefined;
    if (!pending) {
      pending = this.acquire(id, label, screen, deadline);
      if (screen) this.screens.set(id, pending);
    }
    let handle: RunLockHandle | undefined;
    try {
      handle = await pending;
      // A suspended worker may have lost its lease. Never dispatch on a stale token.
      if (!await beforeDeadline(this.locks.renew(handle.conversationId, handle.token, TTL_SECONDS), deadline)) {
        throw new Error('Lost the turn on ' + label + '. Try again.');
      }
    } catch (err) {
      if (this.screens.get(id) === pending) this.screens.delete(id);
      if (handle && !this.closing) await this.release(handle);
      throw err;
    }
    this.check();
    const work = Promise.resolve().then(() => {
      this.check();
      return action();
    });
    this.operations.add(work);
    try {
      return await work;
    } finally {
      this.operations.delete(work);
      if (!screen && !this.closing) await this.release(handle);
    }
  }

  onClose(id: string, cleanup: () => Promise<void>) {
    this.check();
    this.cleanup.set(id, cleanup);
  }

  private async release(handle: RunLockHandle) {
    if (!this.held.delete(handle)) return;
    handle.stopRenewal();
    try { await handle.release(); } catch { /* expires after the last renewal */ }
  }

  close(): Promise<void> {
    return this.closing ??= Promise.resolve().then(() => this.finish());
  }

  private async finish() {
    // Cancel remotely immediately. Drain handlers and all acknowledgements in
    // parallel under one budget, keeping renewal running until handoff.
    const pending = new Set(this.cleanup.keys());
    const acknowledgements = [...this.cleanup].map(async ([id, end]) => {
      await end();
      pending.delete(id);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000); });
    await Promise.race([timeout, Promise.allSettled([...this.operations, ...acknowledgements])]);
    clearTimeout(timer);
    if (pending.size || this.operations.size) {
      const ids = [...pending].join(', ');
      const message = 'Environment cleanup unconfirmed' + (ids ? ' for ' + ids : '') +
        '. No completed handoff within the 10 second limit. Check for held input, recordings or scripts.';
      try { await this.warn(message); } catch { console.warn(message); }
    }
    await Promise.all([...this.held].map(handle => this.release(handle)));
  }
}

/** Standalone dispatchers have no run teardown. Hold through the handler. */
export async function withInteractiveTurn<T>(id: string, action: () => Promise<T>, signal?: AbortSignal | null) {
  const active = currentInvocation();
  // The raw browser session cannot validate a loan action or sanitize its reply.
  // Loan calls must go through the native registry and its target checks.
  if (active?.loans) throw new Error('Use a permitted tool on the lent Environment.');
  if (active?.run.environmentTurns) return active.run.environmentTurns.use(id, id, true, action);
  const { default: Redis } = await import('ioredis');
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: 2 });
  const turns = new EnvironmentTurns(new RunLock(redis, 'environment'),
    signal ?? new AbortController().signal, async message => boundPublisher()?.status?.('waiting', message),
    undefined, runIdentity()?.sessionId ? 'voice' : 'tool');
  try { return await turns.use(id, id, true, action); }
  finally { await turns.close(); redis.disconnect(); }
}
