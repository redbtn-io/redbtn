import { setTimeout as delay } from 'node:timers/promises';
import type { RunLock, RunLockHandle } from './run-lock';

const WAIT_MS = 60_000;
const TTL_SECONDS = 90;

/** Shared across workers. A screen turn lasts until teardown, a command slot for one call. */
export class EnvironmentTurns {
  private readonly held = new Set<RunLockHandle>();
  private readonly screens = new Map<string, Promise<RunLockHandle>>();
  private closing?: Promise<void>;

  constructor(
    private readonly locks: Pick<RunLock, 'acquire' | 'renew'>,
    private readonly signal: AbortSignal,
    private readonly status: (message: string) => Promise<void>,
    private readonly waitMs = WAIT_MS,
  ) {
    signal.addEventListener('abort', () => { void this.close(); }, { once: true });
  }

  private check() {
    this.signal.throwIfAborted();
    if (this.closing) throw new Error('Environment access ended.');
  }

  private async acquire(id: string, label: string, screen: boolean): Promise<RunLockHandle> {
    const keys = screen ? [`desktop:${id}`] : [0, 1].map(i => `desktop-command:${id}:${i}`);
    const deadline = Date.now() + this.waitMs;
    const reason = `${label} is busy with another run (${screen ? 'screen and input' : 'both command slots'}).`;
    let waiting = false;
    for (;;) {
      for (const key of keys) {
        this.check();
        const handle = await this.locks.acquire(key, { ttlSeconds: TTL_SECONDS, renewalIntervalMs: 20_000 });
        if (!handle) continue;
        this.held.add(handle);
        if (this.closing || this.signal.aborted) {
          await this.release(handle);
          this.check();
        }
        return handle;
      }
      if (!waiting) {
        await this.status(`${reason} Waiting up to ${this.waitMs / 1000} seconds.`);
        waiting = true;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting. ${reason}`);
      await delay(Math.min(500, left), undefined, { signal: this.signal });
    }
  }

  async use<T>(id: string, label: string, screen: boolean, action: () => Promise<T>): Promise<T> {
    this.check();
    let pending = screen && this.screens.get(id);
    if (!pending) {
      pending = this.acquire(id, label, screen);
      if (screen) this.screens.set(id, pending);
    }
    const handle = await pending;
    try {
      // A suspended worker may have lost its lease. Never dispatch on a stale token.
      if (!await this.locks.renew(handle.conversationId, handle.token, TTL_SECONDS)) {
        throw new Error(`Lost the turn on ${label}. Stop using it.`);
      }
      this.check();
      return await action();
    } finally {
      if (!screen) await this.release(handle);
    }
  }

  private async release(handle: RunLockHandle) {
    if (!this.held.delete(handle)) return;
    handle.stopRenewal();
    try { await handle.release(); } catch { /* expires after the last renewal */ }
  }

  close(): Promise<void> {
    return this.closing ??= Promise.all([...this.held].map(handle => this.release(handle))).then(() => undefined);
  }
}
