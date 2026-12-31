/** Run-local state, never taken from model input, checkpoint data or a graph id. */
export const LANE_IDLE_MS = 45 * 60_000;
export const CHECK_IN_GRACE_MS = 5 * 60_000;
export const CHECK_IN = 'Are you still working? No activity was seen for 45 minutes. Check the current workspace and report progress or continue from there. Do not repeat completed actions.';

const lanes = new Map<string, Lane>();
export function laneFor(runId?: string | null): Lane | undefined {
  return runId ? lanes.get(runId) : undefined;
}

/** Wait in a queue; for a lane the wait is not idleness. */
export function waitInLane<T>(lane: Lane | undefined, work: Promise<T>): Promise<T> {
  return lane ? lane.waiting(work) : work;
}

export class Lane {
  lastActivity = Date.now();
  private askedAt?: number;
  private ask?: () => void;
  private unwinding = false;
  private waits = 0;
  private cleanups = new Set<() => Promise<void>>();
  readonly reports: string[] = [];
  /** Structured rescue results, recorded on the run once the lane settles. */
  readonly rescue: unknown[] = [];

  constructor(private readonly runId: string) {
    lanes.set(runId, this);
  }

  close(): void {
    if (lanes.get(this.runId) === this) lanes.delete(this.runId);
  }

  /** `at`: when it happened, for activity copied from a run this lane waits for. */
  activity(at = Date.now()): void {
    // A tool error caused by cancelling the silent attempt is not a reply.
    if (this.unwinding || at < this.lastActivity) return;
    this.lastActivity = at;
    this.askedAt = undefined;
  }

  /** A lane queued for a workspace or CLI slot is waiting, not stuck. */
  async waiting<T>(work: Promise<T>): Promise<T> {
    this.waits++;
    try {
      return await work;
    } finally {
      this.waits--;
      this.lastActivity = Date.now();
    }
  }

  /** Whether every registered release has finished (or none was registered). */
  get settled(): boolean {
    return this.cleanups.size === 0;
  }

  /** Infrastructure heartbeats, queue polls and our own check-in never count. */
  expired(now = Date.now()): boolean {
    if (this.waits > 0) {
      this.lastActivity = now;
      this.askedAt = undefined;
      return false;
    }
    if (now - this.lastActivity < LANE_IDLE_MS) return false;
    if (this.askedAt !== undefined) return now - this.askedAt >= CHECK_IN_GRACE_MS;
    this.askedAt = now;
    this.ask?.();
    return false;
  }

  /** A print-mode CLI closes stdin. Give the same agent a follow-up turn on
   * the SAME checkout after unwinding the silent attempt. Never run two
   * writers concurrently. The run-level signal still wins during check-in. */
  async agent<T>(signal: AbortSignal | undefined, turn: (signal: AbortSignal, checkIn: boolean) => Promise<T>): Promise<T> {
    let checkIn = this.askedAt !== undefined;
    for (;;) {
      const attempt = new AbortController();
      const combined = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
      this.ask = () => {
        this.unwinding = true;
        attempt.abort(CHECK_IN);
      };
      try {
        const result = await turn(combined, checkIn);
        if (!attempt.signal.aborted || signal?.aborted) return result;
      } catch (error) {
        if (!attempt.signal.aborted || signal?.aborted) throw error;
      } finally {
        this.ask = undefined;
        this.unwinding = false;
      }
      checkIn = true;
    }
  }

  /** The abort race can win before the step's finally, or the step may
   * never unwind. Both owners join the same release, even on cancellation. */
  onExit(fn: () => Promise<void>): () => Promise<void> {
    let pending: Promise<void> | undefined;
    const finish = () => pending ??= Promise.resolve().then(fn).finally(() => this.cleanups.delete(finish));
    this.cleanups.add(finish);
    return finish;
  }

  async finish(): Promise<void> {
    await Promise.allSettled([...this.cleanups].map(finish => finish()));
  }
}
