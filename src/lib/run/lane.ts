/** Run-local state, never taken from model input, checkpoint data or a graph id. */
export const LANE_IDLE_MS = 45 * 60_000;
export const CHECK_IN_GRACE_MS = 5 * 60_000;
export const CHECK_IN = 'Are you still working? No activity was seen for 45 minutes. Check the current workspace and report progress or continue from there. Do not repeat completed actions.';

const lanes = new Map<string, Lane>();
export function laneFor(runId?: string | null): Lane | undefined {
  return runId ? lanes.get(runId) : undefined;
}

export class Lane {
  lastActivity = Date.now();
  private askedAt?: number;
  private ask?: () => void;
  private unwinding = false;
  private cleanups = new Set<() => Promise<void>>();
  readonly reports: string[] = [];

  constructor(private readonly runId: string) {
    lanes.set(runId, this);
  }

  close(): void {
    if (lanes.get(this.runId) === this) lanes.delete(this.runId);
  }

  activity(): void {
    // A tool error caused by cancelling the silent attempt is not a reply.
    if (this.unwinding) return;
    this.lastActivity = Date.now();
    this.askedAt = undefined;
  }

  /** Infrastructure heartbeats, queue polls and our own check-in never count. */
  expired(now = Date.now()): boolean {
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
