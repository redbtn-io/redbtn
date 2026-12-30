import { AsyncLocalStorage } from 'node:async_hooks';

export type Database = 'MongoDB' | 'Redis';
interface RunScope {
  runId: string;
  signal: AbortSignal;
  fail: (error: DatabaseUnavailableError) => void;
  waiting: Map<Database, number>;
}

const scope = new AsyncLocalStorage<RunScope>();

export function withRunDatabases<T>(
  context: RunScope, operation: () => T,
): T {
  return scope.run(context, operation);
}

export class DatabaseUnavailableError extends Error {
  constructor(database: Database, ms: number) {
    super(`${database} unavailable after ${ms}ms`);
    this.name = 'DatabaseUnavailableError';
  }
}

export function transientDatabaseError(database: Database, error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof DatabaseUnavailableError) return false;
  const code = (error as NodeJS.ErrnoException).code;
  // Unordered bulk writes may wrap the transport error in errorResponse.
  if (error.name === 'MongoBulkWriteError') {
    return transientDatabaseError(database, (error as { errorResponse?: unknown }).errorResponse);
  }
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(String(code))) return true;
  if (database === 'Redis') {
    return error.name === 'MaxRetriesPerRequestError' ||
      /^(Connection is closed|Command timed out|Stream isn't writeable|READONLY|LOADING|TRYAGAIN|CLUSTERDOWN|MASTERDOWN)/i.test(error.message);
  }
  return /^(?:Mongoose|Mongo)(?:ServerSelection|Network|NetworkTimeout|PoolCleared|OperationTimeout|ServerClosed|TopologyClosed|WaitQueueTimeout)Error$/.test(error.name)
    || /^(?:PoolCleared|PoolClearedOnNetwork|PoolClosed|MongoPoolCleared|MongoPoolClosed)Error$/.test(error.name)
    || /buffering timed out|connection (?:<monitor>|\d+) to .* (?:timed out|closed)/i.test(error.message)
    || [6, 7, 89, 91, 189, 9001, 10107, 11600, 11602, 13435, 13436].includes(Number(code));
}

/** Only pass a single replay-safe database operation. Never retry an executor. */
export async function waitForDatabase<T>(
  database: Database, operation: () => PromiseLike<T>, background = false,
): Promise<T> {
  const run = scope.getStore();
  if (run && !background) run.signal.throwIfAborted();
  const configured = Number(process.env.RUN_DB_WAIT_MS);
  // Terminal cleanup and telemetry may still flush after an abort or a
  // shorter run deadline. Give detached deliveries their own full window.
  const budget = !background && configured > 0 ? Math.min(120_000, configured) : 120_000;
  const started = Date.now();
  // Race the entire budget, including a driver waiting on a silent socket.
  // Only start another attempt once the previous one actually rejected.
  const deadline = new AbortController();
  const signal = run && !background ? AbortSignal.any([run.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DatabaseUnavailableError(database, budget)), budget);
  let waiting = false;
  let delay = 200;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => {
      // The watchdog must settle from cached state even when cancellation
      // beats the first socket timeout (before the slow-operation log).
      if (run && !background && run.signal.aborted) run.waiting.set(database, 1);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const warn = () => {
    if (waiting) return;
    waiting = true;
    if (!run || background) return;
    const count = run.waiting.get(database) ?? 0;
    run.waiting.set(database, count + 1);
    if (!count) console.warn(`[run:${run.runId}] Waiting for ${database}`);
  };
  const slow = setTimeout(warn, Math.min(2000, budget / 2));
  let recovered = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        const value = await Promise.race([operation(), stopped]);
        recovered = true;
        return value;
      } catch (error) {
        if (!transientDatabaseError(database, error)) throw error;
        warn();
        const pause = new Promise<void>(resolve => { retryTimer = setTimeout(resolve, delay); });
        await Promise.race([pause, stopped]);
        delay = Math.min(delay * 2, 2000);
      }
    }
  } catch (error) {
    if (deadline.signal.aborted) {
      if (!background) run?.fail(deadline.signal.reason);
      throw deadline.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(retryTimer);
    clearTimeout(slow);
    signal.removeEventListener('abort', onAbort);
    if (waiting && run && !background && !run.signal.aborted) {
      const remaining = (run.waiting.get(database) ?? 1) - 1;
      run.waiting.set(database, remaining);
      if (!remaining && recovered) {
        console.info(`[run:${run.runId}] ${database} recovered, continuing after ${Date.now() - started}ms`);
      }
    }
  }
}

export const mongo = <T>(operation: () => PromiseLike<T>) => waitForDatabase('MongoDB', operation);
export const redisCall = <T>(operation: () => PromiseLike<T>) => waitForDatabase('Redis', operation);
