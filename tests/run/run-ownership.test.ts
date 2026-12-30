import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { initializeRunState, RunStateConflictError, writeRunState } from '../../src/lib/run/run-state';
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
    expect((await initializeRunState(redis, { ...params, userId: ' owner ', connectionIdentityUserId: '' })).status).toBe('created');
    expect((await initializeRunState(redis, { ...params, input: {} })).status).toBe('retry');
    expect(JSON.parse(values.get(key)!).input).toEqual({});
    for (const prior of [values.get(key)!, '{}', 'invalid', 'null']) {
      values.set(key, prior);
      expect(await initializeRunState(redis, { ...params, userId: 'other' })).toEqual({ status: 'conflict' });
      expect(values.get(key)).toBe(prior);
    }
  });

  it('recovers the saved owner for older workers and publishes both failure events', async () => {
    const values = new Map<string, string>();
    const redis = { get: async (k: string) => values.get(k), eval: runStateEval(values), publish: vi.fn() } as any;
    await initializeRunState(redis, params);
    await publishRunError(redis, 'r', 'oops');
    expect(JSON.parse(values.get(key)!)).toMatchObject({ userId: 'owner', status: 'error', error: 'oops' });
    expect(redis.publish.mock.calls.map(([, event]: string[]) => JSON.parse(event).type)).toEqual(['run_error', 'run_failed']);
  });

  it.runIf(process.env.TEST_REDIS_SOCKET || process.env.TEST_REDIS_URL)('fails a pre-claim run only while the original envelope still exists', async () => {
    const redis = process.env.TEST_REDIS_URL ? new Redis(process.env.TEST_REDIS_URL) : new Redis({ path: process.env.TEST_REDIS_SOCKET });
    const runId = randomUUID();
    const saved = JSON.stringify({ ...params, runId });
    try {
      await redis.set(RunKeys.state(runId), saved);
      await publishRunError(redis, runId, 'legacy');
      const state = JSON.parse((await redis.get(RunKeys.state(runId)))!);
      expect(state).toMatchObject({ userId: 'owner', status: 'error', error: 'legacy' });
      expect(await redis.llen(RunKeys.events(runId))).toBe(2);
      expect(await writeRunState(redis, state, 60, params, 'fail-saved', saved)).toBe('conflict');
    } finally {
      await redis.del(RunKeys.state(runId), RunKeys.owner(runId), RunKeys.events(runId));
      redis.disconnect();
    }
  });

  it.runIf(process.env.TEST_REDIS_SOCKET || process.env.TEST_REDIS_URL)('accepts matching jobs from older producers and ends them for older workers', async () => {
    const redis = process.env.TEST_REDIS_URL ? new Redis(process.env.TEST_REDIS_URL) : new Redis({ path: process.env.TEST_REDIS_SOCKET });
    const runId = randomUUID();
    const conversationId = randomUUID();
    const pointer = RunKeys.conversationRun(conversationId);
    const state = RunKeys.state(runId);
    const owner = RunKeys.owner(runId);
    const events = RunKeys.events(runId);
    const job = { ...params, runId, conversationId, connectionIdentityUserId: 'caller' };
    vi.stubEnv('ARCHIVE_QUEUE_DISABLED', 'true');
    const publisher = new RunPublisher({ ...job, redis });
    try {
      const legacy = JSON.stringify({ ...params, runId, conversationId, status: 'pending' });
      await redis.set(state, legacy);
      expect((await publisher.getState())?.status).toBe('pending');
      expect((await touchRunProgress({ redis, ...job })).redisUpdated).toBe(true);
      await redis.del(owner);
      await publisher.init('g', 'Graph', {}, conversationId);
      await redis.set(pointer, runId);
      await publishRunError(redis, runId, 'stopped', { userId: job.userId });
      expect((await publisher.getState())?.status).toBe('error');
      expect(await redis.exists(pointer)).toBe(0);
      expect((await redis.lrange(events, -2, -1)).map(e => JSON.parse(e).type)).toEqual(['run_error', 'run_failed']);
    } finally {
      vi.unstubAllEnvs();
      await redis.del(pointer, state, owner, events);
      redis.disconnect();
    }
  });

  it('publishes terminal events when there is no saved state or user', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const redis = { get: async () => null, publish: vi.fn() };
    try {
      await publishRunError(redis as any, 'r', 'oops');
      expect(redis.publish.mock.calls.map(([, e]) => JSON.parse(e).type)).toEqual(['run_error', 'run_failed']);
    } finally { log.mockRestore(); }
  });

  it('refuses publisher initialization and fallback events before any side effect on conflict', async () => {
    const original = JSON.stringify(params);
    const values = new Map([[key, original]]);
    const redis = {
      eval: runStateEval(values), get: async () => original, mget: async () => [null, original],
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

  it.runIf(process.env.TEST_REDIS_SOCKET || process.env.TEST_REDIS_URL)('selects one owner atomically on Redis and refreshes the retry TTL', async () => {
    const redis = process.env.TEST_REDIS_URL ? new Redis(process.env.TEST_REDIS_URL) : new Redis({ path: process.env.TEST_REDIS_SOCKET });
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
      await redis.del(RunKeys.owner(runId));
      await redis.set(stateKey, 'unreadable', 'EX', 60);
      expect((await initializeRunState(peer, { ...params, runId })).status).toBe('conflict');
      expect(await redis.get(stateKey)).toBe('unreadable');
    } finally {
      await redis.del(stateKey, RunKeys.owner(runId));
      redis.disconnect();
      peer.disconnect();
    }
  });

  it.runIf(process.env.TEST_REDIS_SOCKET || process.env.TEST_REDIS_URL)('saves opaque Unicode, scopes retries and resets replay only on a verified start', async () => {
    const redis = process.env.TEST_REDIS_URL ? new Redis(process.env.TEST_REDIS_URL) : new Redis({ path: process.env.TEST_REDIS_SOCKET });
    const runId = randomUUID();
    const client = { userId: 'owner', connectionIdentityUserId: 'caller-a', secretsOrgId: 'org-a' };
    const other = { ...client, connectionIdentityUserId: 'caller-b' };
    const state = RunKeys.state(runId);
    const events = RunKeys.events(runId);
    const owner = RunKeys.owner(runId);
    try {
      const input = { tool: 'x'.repeat(1024 * 1024) + '\ud83d', empty: [], exact: 9007199254740991 };
      const initial = await initializeRunState(redis, { ...params, ...client, runId, input }, 30);
      if (initial.status !== 'created') throw new Error('initial claim failed');
      await redis.rpush(events, 'old error');
      expect(await writeRunState(redis, initial.state, 300, client)).toBe('retry');
      expect(await redis.get(state)).toBe(JSON.stringify(initial.state));
      expect(await writeRunState(redis, initial.state, 300, other)).toBe('conflict');
      expect((await redis.get(owner))!.length).toBeLessThan(256);
      expect(await redis.ttl(owner)).toEqual(await redis.ttl(state));
      expect(await redis.ttl(owner)).toBeGreaterThan(290);
      for (const identity of [other, { ...client, secretsOrgId: 'org-b' }]) {
        expect((await initializeRunState(redis, { ...params, ...identity, runId })).status).toBe('conflict');
        await publishRunError(redis, runId, 'wrong job', identity);
        expect((await touchRunProgress({ redis, runId, ...identity })).redisUpdated).toBe(false);
      }
      expect(await redis.lrange(events, 0, -1)).toEqual(['old error']);
      expect(await redis.get(state)).toBe(JSON.stringify(initial.state));
      expect((await initializeRunState(redis, { ...params, ...client, runId })).status).toBe('retry');
      expect(await redis.llen(events)).toBe(0);
      await publishRunError(redis, runId, 'old worker');
      expect(await redis.llen(events)).toBe(2);
      expect(await writeRunState(redis, initial.state, 300, other)).toBe('conflict');
      expect(await writeRunState(redis, initial.state, 300, client)).toBe('retry');
    } finally {
      await redis.del(state, owner, events);
      redis.disconnect();
    }
  });

});
