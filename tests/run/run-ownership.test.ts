import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { initializeRunState, RunStateConflictError } from '../../src/lib/run/run-state';
import { publishRunError, RunPublisher } from '../../src/lib/run/run-publisher';
import { touchRunProgress } from '../../src/lib/run/progress-heartbeat';
import { RunKeys } from '../../src/lib/run/types';
import { runStateEval } from '../setup/run-state-redis';

const params = { userId: 'owner', runId: 'r', graphId: 'g', graphName: 'Graph', input: { task: 'first' } };
const key = RunKeys.state(params.runId);

describe('run state ownership', () => {
  it('creates state, permits owner retries and leaves other or unverifiable records unchanged', async () => {
    const values = new Map<string, string>();
    const redis = { eval: runStateEval(values) } as any;
    expect((await initializeRunState(redis, params)).status).toBe('created');
    expect((await initializeRunState(redis, { ...params, input: {} })).status).toBe('retry');
    expect(JSON.parse(values.get(key)!).input).toEqual({});
    for (const prior of [values.get(key)!, '{}', 'invalid', 'null']) {
      values.set(key, prior);
      expect(await initializeRunState(redis, { ...params, userId: 'other' })).toEqual({ status: 'conflict' });
      expect(values.get(key)).toBe(prior);
    }
  });

  it('refuses publisher initialization and fallback events before any side effect on conflict', async () => {
    const original = JSON.stringify(params);
    const values = new Map([[key, original]]);
    const redis = {
      eval: runStateEval(values), get: async () => original,
      set: vi.fn(), publish: vi.fn(), pipeline: vi.fn(),
    } as any;
    const publisher = new RunPublisher({ redis, runId: 'r', userId: 'other' });
    await expect(publisher.init('g', 'Graph', {}, 'conversation')).rejects.toBeInstanceOf(RunStateConflictError);
    await publishRunError(redis, 'r', 'failed', { userId: 'other' });
    expect(await publisher.getState()).toBeNull();
    expect(publisher.getCachedState()).toBeNull();
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.publish).not.toHaveBeenCalled();
    expect(redis.pipeline).not.toHaveBeenCalled();
    expect(values.get(key)).toBe(original);
  });

  it('does not restore stale state from a heartbeat or fallback after the key changes hands', async () => {
    const current = JSON.stringify({ ...params, userId: 'other' });
    const values = new Map([[key, current]]);
    const redis = { get: async () => JSON.stringify(params), eval: runStateEval(values), publish: vi.fn() } as any;
    expect((await touchRunProgress({ redis, runId: 'r', userId: 'owner' })).redisUpdated).toBe(false);
    await publishRunError(redis, 'r', 'failed', { userId: 'owner' });
    expect(values.get(key)).toBe(current);
    expect(redis.publish).not.toHaveBeenCalled();
  });

  it.runIf(process.env.TEST_REDIS_SOCKET)('selects one owner atomically on Redis and refreshes the retry TTL', async () => {
    const redis = new Redis({ path: process.env.TEST_REDIS_SOCKET });
    const peer = redis.duplicate();
    const runId = randomUUID();
    const stateKey = RunKeys.state(runId);
    try {
      const claims = await Promise.all([redis, peer].map((client, i) =>
        initializeRunState(client, { ...params, runId, userId: String(i) }, 60)));
      expect(claims.map(c => c.status).sort()).toEqual(['conflict', 'created']);
      const userId = String(claims.findIndex(c => c.status === 'created'));
      expect(JSON.parse((await redis.get(stateKey))!).userId).toBe(userId);
      expect((await initializeRunState(redis, { ...params, runId, userId }, 600)).status).toBe('retry');
      expect(await redis.ttl(stateKey)).toBeGreaterThan(590);
      expect((await touchRunProgress({ redis, runId, userId })).redisUpdated).toBe(true);
      await redis.set(stateKey, 'unreadable', 'EX', 60);
      expect((await initializeRunState(peer, { ...params, runId })).status).toBe('conflict');
      expect(await redis.get(stateKey)).toBe('unreadable');
    } finally {
      await redis.del(stateKey);
      redis.disconnect();
      peer.disconnect();
    }
  });
});
