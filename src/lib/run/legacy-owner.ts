import { RunKeys } from './types';
import { runOwnerKey } from './identity';

interface OwnerCache {
  get?(key: string): Promise<string | null>;
  mget?(...keys: string[]): Promise<(string | null)[]>;
}

/** Only server-written run records can attest legacy rows. A present mismatch
 * always wins over the fallback supplied by a verified worker retry. */
export async function ownsLegacyRun(runId: string, userId: string, runOwner?: string,
  redis?: OwnerCache, verified = false): Promise<boolean> {
  if (!runId || !userId) return false;
  const scope = runOwner ?? runOwnerKey({ userId });
  if (JSON.parse(scope)[0] !== userId) return false;
  if (redis?.mget || redis?.get) {
    const keys = [RunKeys.owner(runId), RunKeys.state(runId)];
    const [owner, raw] = redis.mget ? await redis.mget(...keys) : await Promise.all(keys.map(k => redis.get!(k)));
    if (owner && !owner.startsWith(scope + ':')) return false;
    if (raw) {
      const state = JSON.parse(raw);
      if (state?.runId !== runId || state.userId !== userId) return false;
      verified = true;
    }
    if (owner) verified = true;
  }
  const { default: { connection } } = await import('mongoose');
  const db = connection?.db;
  if (db) {
    for (const name of ['runEvents', 'automationruns', 'generations']) {
      const record = await db.collection(name).findOne({ runId }, { projection: { userId: 1, runOwner: 1 } });
      if (record) {
        if (record.userId == null || String(record.userId) !== userId ||
            (record.runOwner != null && record.runOwner !== scope)) return false;
        verified = true;
      }
    }
  }
  return verified;
}
