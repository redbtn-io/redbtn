import { AsyncLocalStorage } from 'node:async_hooks';

export type Database = 'MongoDB' | 'Redis';
interface RunScope {
  runId: string;
  signal: AbortSignal;
  fail: (error: DatabaseUnavailableError) => void;
  waiting: Map<Database, number>;
  notify?: (message: string) => Promise<void>;
  pending?: number;
  noticeTimer?: ReturnType<typeof setTimeout>;
  announced?: boolean;
  exhausted?: Map<Database, DatabaseUnavailableError>;
  settled?: () => boolean;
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
    const wrapped = (error as { errorResponse?: unknown }).errorResponse;
    // Some driver versions only copy the message/code onto the outer
    // error. Fall through to those checks when the inner value is a POJO.
    if (wrapped instanceof Error && wrapped !== error && transientDatabaseError(database, wrapped)) return true;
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

// Status delivery itself uses Redis. Keep it out of the watched operations
// so a frozen status channel cannot recursively create another notice.
function notify(run: RunScope, message: string): void {
  const deliver = run.notify;
  if (!deliver || run.signal.aborted || run.settled?.()) return;
  scope.exit(() => {
    void deliver(message).catch(error => console.warn('[run] Database status delivery failed:', error));
  });
}

function startNotice(run: RunScope): void {
  if (!run.notify || run.noticeTimer || run.announced) return;
  run.noticeTimer = setTimeout(() => {
    run.noticeTimer = undefined;
    run.announced = true;
    notify(run, 'Waiting for the database, nothing is lost');
  }, 15_000);
}

function finishNotice(run: RunScope, recovered: boolean): void {
  clearTimeout(run.noticeTimer);
  run.noticeTimer = undefined;
  if (run.announced && recovered) notify(run, 'Database connection restored, continuing');
  run.announced = false;
}

/** Only pass a single replay-safe database operation. Never retry an executor. */
export async function waitForDatabase<T>(
  database: Database, operation: () => PromiseLike<T>, background = false,
): Promise<T> {
  // Interrupt handlers save step checkpoints after cancellation. Cancel an
  // in-flight wait, but let new cleanup operations reach the database.
  const context = scope.getStore();
  const run = context?.signal.aborted ? undefined : context;
  const exhausted = run?.exhausted?.get(database);
  if (exhausted && !background) throw exhausted;
  const configured = Number(process.env.RUN_DB_WAIT_MS);
  // Terminal cleanup and telemetry may still flush after an abort or a
  // shorter run deadline. Give detached deliveries their own full window.
  const budget = !background && configured > 0 ? Math.min(120_000, configured) : 120_000;
  const started = Date.now();
  if (run?.notify && !background) {
    run.pending = (run.pending ?? 0) + 1;
    startNotice(run);
  }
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
      if (run && !background) {
        run.exhausted ??= new Map();
        run.exhausted.set(database, deadline.signal.reason);
        run.fail(deadline.signal.reason);
      }
      throw deadline.signal.reason;
    }
    throw error;
  } finally {
    if (run?.notify && !background) {
      run.pending = (run.pending ?? 1) - 1;
      if (!run.pending) finishNotice(run, recovered && !run.exhausted?.size);
    }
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

/**
 * Preserve terminal write order while a database is responsive. After a
 * silent socket, let the independent store proceed. The caller still joins
 * the original promise, so its retry budget and errors stay in force.
 */
export async function waitForTerminalWrite(write: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([write, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
  } finally {
    clearTimeout(timer);
  }
}
