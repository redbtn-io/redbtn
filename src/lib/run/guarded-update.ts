import { MongoNetworkError, MongoServerSelectionError } from 'mongodb';
import { runControlRegistry } from './RunControlRegistry';
import type { AutomationRunsCollection } from './progress-heartbeat';

// Only for a conditional update whose filter excludes its own previous success.
// Standalone MongoDB doesn't support retryable writes. Let the existing pool
// select a server again, using only the time left after its first attempt.
export async function guardedUpdate(
  collection: AutomationRunsCollection,
  filter: Record<string, unknown>,
  update: Record<string, unknown>,
  runId?: string,
): Promise<void> {
  const signal = runId && runControlRegistry.get(runId)?.controller.signal;
  const deadline = Date.now() + 60_000;
  try {
    await collection.updateOne(filter, update);
  } catch (error) {
    const left = deadline - Date.now();
    if (!runId || left <= 0 || (signal && signal.aborted) || runControlRegistry.wasCancelled(runId) ||
        !(error instanceof MongoNetworkError || error instanceof MongoServerSelectionError)) throw error;
    const timeout = AbortSignal.timeout(left);
    await collection.updateOne(filter, update, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }
}
