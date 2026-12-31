import type { AutomationRunsCollection } from './progress-heartbeat';

/**
 * `updateOne` that outlasts a MongoDB restart. Only for a filter that excludes
 * the update's own earlier success: a standalone server has no retryable writes.
 * The write on the way fails within milliseconds, long before the server is
 * back, so one retry is not enough. A cancelled run is no reason to stop: its
 * verdict stands by now, and `completed` without the answer would be a lie.
 */
export async function guardedUpdate(
  collection: AutomationRunsCollection,
  filter: Record<string, unknown>,
  update: Record<string, unknown>,
  retry: boolean,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await collection.updateOne(filter, update);
      return;
    } catch (error) {
      // By name: mongoose may bring its own copy of the driver. 91 and 11600 are
      // the server's own goodbye when it is restarted in good order.
      const { name, code } = error as { name: string; code?: number };
      const lost = /^Mongo(Network|ServerSelection|PoolCleared)/.test(name) || code === 91 || code === 11600;
      if (!retry || !lost || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
