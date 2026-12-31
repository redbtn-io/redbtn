import type { Redis } from 'ioredis';
import { laneFor } from './lane';
import { runControlRegistry } from './RunControlRegistry';
import { publishRunInterrupt } from './run-publisher';
import { RunKeys } from './types';

const ENDED = ['completed', 'error', 'interrupted', 'failed', 'cancelled'];

/** How often a waiting run reads the run it waits for. */
export function childPollMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.RUN_CHILD_POLL_MS);
  return Number.isFinite(value) && value > 0 ? value : 2_000;
}

/** Longer than any pause between two polls. An engine that is gone waits no longer. */
const waitNoteMs = () => Math.max(60_000, 3 * childPollMs());

/** The run's own publisher, for steps and tools that were handed none. */
function runPublisher(runId?: string | null) {
  return runControlRegistry.get(runId ?? undefined)?.runPublisher as ChildWaiter['publisher'] | undefined;
}

/**
 * A wait that is alive (a delay the graph chose, for example while it waits
 * for the user's answer) is not silence: the run stays fresh until it ends.
 */
export async function whileWaiting<T>(runId: string | null | undefined, work: Promise<T>): Promise<T> {
  const lane = laneFor(runId);
  if (lane) return lane.waiting(work);
  const every = Number(process.env.RUN_WAIT_REFRESH_MS) > 0 ? Number(process.env.RUN_WAIT_REFRESH_MS) : 30_000;
  const timer = setInterval(() => void runPublisher(runId)?.refreshProgress?.().catch(() => {}), every);
  timer.unref?.();
  try {
    return await work;
  } finally {
    clearInterval(timer);
  }
}

/** Output of a command counts as progress even where no tool events are published (at most every 15 s). */
export function outputCounts(runId: string | null | undefined): () => void {
  let last = 0;
  return () => {
    if (Date.now() - last < 15_000) return;
    last = Date.now();
    void runPublisher(runId)?.refreshProgress?.().catch(() => {});
  };
}

/**
 * The run that started `runId` and waits for it right now; null when none does.
 * Written by the engine of the waiting run (`followChild`), never read from an input.
 * `asking`: the run of this engine that wants to know.
 */
export async function waitedForBy(runId: string, asking = runId): Promise<string | null> {
  const redis = runPublisher(asking)?.redis as Redis | undefined;
  return (await redis?.get(RunKeys.waitedForBy(runId))) || null;
}

export interface ChildWaiter {
  runId?: string | null;
  publisher?: {
    /** The run it belongs to. `runId` above can come from a graph's state. */
    id?: string;
    redis?: unknown;
    refreshProgress?(at?: Date): Promise<void>;
    noteWait?(childRunId: string, ended?: string): Promise<void>;
  } | null;
  /** The waiting run's cancellation. */
  signal?: AbortSignal | null;
}

/**
 * While a run waits for a run it started, that run's progress is its own.
 * The child's recorded progress time is copied, never a newer one, so waits
 * can never keep each other alive; each level copies the one below, at any
 * depth. `ended` resolves as soon as the child's state says it ended (done,
 * failed, or given up). If the waiting run is cancelled or given up, the
 * child, started only for this wait, is interrupted too. `stop` records how
 * the wait ended; a run no longer waited for goes on on its own. Who waits is
 * written down for the child's engine too (`waitedForBy`).
 */
export function followChild(waiter: ChildWaiter, childRunId: string) {
  // Tool loops pass no publisher; the run's own is in the registry.
  const publisher = waiter.publisher ?? runPublisher(waiter.runId);
  const redis = publisher?.redis as Redis | undefined;
  let seen = 0;
  let settle!: (status: string) => void;
  const ended = new Promise<string>(resolve => { settle = resolve; });
  const noteWaiter = async (waits: boolean) => {
    const key = RunKeys.waitedForBy(childRunId);
    if (waits && publisher?.id) await redis?.set(key, publisher.id, 'PX', waitNoteMs());
    else await redis?.del(key);
  };
  void noteWaiter(true).catch(() => {});
  const poll = async () => {
    void noteWaiter(true).catch(() => {});
    const state = JSON.parse((await redis?.get(RunKeys.state(childRunId))) || '{}');
    const at = Date.parse(state.lastProgressAt);
    if (at > seen) {
      seen = at;
      laneFor(waiter.runId)?.activity(at);
      await publisher?.refreshProgress?.(new Date(at));
    }
    if (ENDED.includes(state.status)) settle(state.status);
  };
  const timer = setInterval(() => void poll().catch(() => {}), childPollMs());
  timer.unref?.();
  const endChild = () => {
    if (redis) void publishRunInterrupt(redis, childRunId, 'The run waiting for it ended');
  };
  if (waiter.signal?.aborted) endChild();
  else waiter.signal?.addEventListener('abort', endChild, { once: true });
  const noted = publisher?.noteWait?.(childRunId).catch(() => {});
  return {
    ended,
    async stop(status: string) {
      clearInterval(timer);
      waiter.signal?.removeEventListener('abort', endChild);
      await noteWaiter(false).catch(() => {});
      await noted;
      await publisher?.noteWait?.(childRunId, status).catch(() => {});
    },
  };
}
