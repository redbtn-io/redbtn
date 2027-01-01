import { SHIPPED_PROMPTS, checkInText, type Prompts } from '../config/prompts';

// Compatibility exports. Each run uses its own resolved settings.
export const LANE_IDLE_MS = SHIPPED_PROMPTS.lane.idleMs;
export const CHECK_IN_GRACE_MS = SHIPPED_PROMPTS.lane.graceMs;
export const CHECK_IN = checkInText(SHIPPED_PROMPTS.lane);

/** A command of a lane that is alive, as far as the lane knows (`LaneCommand` in `lane-command.ts`). */
export interface AliveCommand {
  readonly command: string;
  readonly startedAt: number;
  /** When it last used the processor or wrote output. */
  lastSign: number;
  /** When its machine last said that it is alive. */
  lastSeen: number;
  /** A tool call waits for it. That call asks the agent, and looks at it. */
  waited: boolean;
  /** Look at it once. When it is over it leaves the lane's `commands`. */
  look(): Promise<unknown>;
  /** Ends it. Only while it is no background job: those end with `endLaneJobs`. */
  end?(): Promise<unknown>;
}

const lanes = new Map<string, Lane>();
export function laneFor(runId?: string | null): Lane | undefined {
  return runId ? lanes.get(runId) : undefined;
}

/** The run is a lane, and the environment is the container of the workspace it has checked out: nobody else is there. */
export function inOwnContainer(runId: string | null | undefined, environmentId: string): boolean {
  return !!laneFor(runId)?.containers.has(environmentId);
}

/** Wait in a queue; for a lane the wait is not idleness. */
export function waitInLane<T>(lane: Lane | undefined, work: Promise<T>): Promise<T> {
  return lane ? lane.waiting(work) : work;
}

export class Lane {
  lastActivity = Date.now();
  private askedAt?: number;
  private attempts = 0;
  private activePolicy?: Prompts['lane'];
  get policy() { return this.activePolicy ?? this.defaults; }
  private ask?: () => void;
  private unwinding = false;
  private waits = 0;
  private agents = 0;
  private cleanups = new Set<() => Promise<void>>();
  readonly reports: string[] = [];
  /** Structured rescue results, recorded on the run once the lane settles. */
  readonly rescue: unknown[] = [];
  /** Environments of its own: the containers of its checkouts, until they are released. */
  readonly containers = new Set<string>();
  /** By job id: commands a tool call waits for, and those it has handed back to the agent alive. */
  readonly commands = new Map<string, AliveCommand>();

  constructor(private readonly runId: string, private readonly defaults = SHIPPED_PROMPTS.lane) {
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
    this.attempts = 0;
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

  /** An agent is at work, so there is somebody to ask. A graph's own tool step has nobody. */
  get hasAgent(): boolean {
    return this.agents > 0;
  }

  /**
   * A tool call waits for a command. That call asks the agent. With nobody to ask, a machine that is gone holds nothing up.
   * One that was handed back holds nothing up either: the agent has its answer, and its silence counts from there.
   */
  private waitsForCommand(now: number): boolean {
    let waits = false;
    for (const command of this.commands.values()) {
      if (command.waited) waits ||= this.hasAgent || now - command.lastSeen < this.policy.idleMs;
      else void command.look().catch(() => {}); // it leaves the list when it is over
    }
    return waits;
  }

  /** The agent has finished. A command line agent can have given up a call that still waits. */
  async endCommands(): Promise<void> {
    await Promise.allSettled([...this.commands.values()].map(command => command.end?.()));
    this.commands.clear();
  }

  /** Infrastructure heartbeats, queue polls and our own check-in never count. */
  expired(now = Date.now()): boolean {
    // The agent is asked about a quiet command by the call that waits for it, never by ending its turn.
    if (this.waitsForCommand(now)) {
      this.askedAt = undefined;
      this.attempts = 0;
      return false;
    }
    if (this.waits > 0) {
      this.lastActivity = now;
      this.askedAt = undefined;
      this.attempts = 0;
      return false;
    }
    const { idleMs, graceMs, enabled, retries } = this.policy;
    if (now - this.lastActivity < idleMs) return false;
    if (this.askedAt !== undefined && now - this.askedAt < graceMs) return false;
    if (!enabled || this.attempts >= retries) return true;
    this.attempts++;
    this.askedAt = now;
    this.ask?.();
    return false;
  }

  /** A print-mode CLI closes stdin. Give the same agent a follow-up turn on
   * the SAME checkout after unwinding the silent attempt. Never run two
   * writers concurrently. The run-level signal still wins during check-in. */
  async agent<T>(signal: AbortSignal | undefined, turn: (signal: AbortSignal, checkIn: boolean) => Promise<T>, policy = this.defaults): Promise<T> {
    let checkIn = this.askedAt !== undefined;
    for (;;) {
      const attempt = new AbortController();
      const combined = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
      this.activePolicy = policy;
      this.ask = () => {
        this.unwinding = true;
        attempt.abort(checkInText(policy));
      };
      this.agents++;
      try {
        const result = await turn(combined, checkIn);
        if (!attempt.signal.aborted || signal?.aborted) return result;
      } catch (error) {
        if (!attempt.signal.aborted || signal?.aborted) throw error;
      } finally {
        this.agents--;
        this.activePolicy = undefined;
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
