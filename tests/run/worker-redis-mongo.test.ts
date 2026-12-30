import { prepareRunJob, prepareWorkerRun } from '../../src/lib/run/job';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { channelKey } from '../../src/lib/channel';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadPreviousRunSnapshot, run } from '../../src/functions/run';
import { MongoCheckpointer } from '../../src/lib/graphs/MongoCheckpointer';
import { checkpointScope } from '../../src/lib/run/run-state';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { RunKeys } from '../../src/lib/run/types';
import { markRunTerminal } from '../../src/lib/run/orphan-reaper';
import { saveStepResume, loadStepResume } from '../../src/lib/run/step-resume';

const socket = process.env.TEST_REDIS_SOCKET;
const url = process.env.TEST_REDIS_URL;
const uri = process.env.TEST_MONGO_URI ?? process.env.MONGODB_TEST_URI;
const caller = { userId: 'team', connectionIdentityUserId: 'alice' };
const peer = { ...caller, connectionIdentityUserId: 'bob' };

describe.runIf((socket || url) && uri)('worker with Redis and MongoDB', () => {
  const redis = url ? new Redis(url, { lazyConnect: true }) : new Redis({ path: socket, lazyConnect: true });
  const dbName = 'run_test_' + randomUUID();
  const id = randomUUID();
  const conversationId = randomUUID();
  const lock = RunKeys.lock(conversationId);
  const opts = { ...caller, graphId: 'g', runId: id, conversationId, stream: false as const };
  const invoke = vi.fn(async (_state: unknown, _config: any) => ({ data: { response: 'ok' } }));
  const graph = { config: { name: 'G' }, graph: { invoke } };
  const red = { redis, graphRegistry: { getGraph: async () => graph } } as any;

  beforeAll(async () => {
    vi.stubEnv('ARCHIVE_QUEUE_DISABLED', 'true');
    vi.stubEnv('RUN_DISABLE_INTERRUPT_SUBSCRIBER', 'true');
    await mongoose.connect(uri!, { dbName });
    await redis.connect();
  });

  afterAll(async () => {
    await redis.del(RunKeys.state(id), RunKeys.owner(id), RunKeys.events(id), RunKeys.stepResume(id), RunKeys.conversationRun(conversationId), lock);
    redis.disconnect();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    vi.unstubAllEnvs();
  });

  it('keeps the running job alive across a duplicate, malformed request and a stale sweep', async () => {
    await markRunTerminal({ runId: id, db: mongoose.connection.db! as any, redis, reason: 'stale' });
    expect(await redis.exists(RunKeys.state(id), RunKeys.owner(id))).toBe(0);
    await expect(run(red, {}, { ...opts, authorizedAttachmentIds: {} as any })).rejects.toThrow(/authorizedAttachmentIds/);
    expect(await redis.exists(lock)).toBe(0);
    expect(await redis.llen(RunKeys.events(id))).toBeGreaterThan(0);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const entered = new Promise<void>(resolve => {
      invoke.mockImplementationOnce(async () => {
        resolve();
        await gate;
        return { data: { response: 'ok' } };
      });
    });
    const first = run(red, { text: '\ud83d' }, opts);
    try {
      await Promise.race([entered, first.then(() => { throw new Error('did not enter graph'); })]);
      await redis.del(RunKeys.conversationRun(conversationId));
      await expect(run(red, {}, opts)).rejects.toThrow(/active run/);
      const live = JSON.parse((await redis.get(RunKeys.state(id)))!);
      expect(live.status).toBe('running');
      expect(live.input.text).toBe('\ud83d');
      expect(invoke.mock.calls[0][1].configurable).toMatchObject(checkpointScope(caller));
      expect((await redis.lrange(RunKeys.events(id), 0, -1)).map(e => JSON.parse(e).type)).not.toContain('run_error');
      expect(await redis.exists(lock)).toBe(1);
      // Simulate lock expiry while the first delivery is still executing.
      const original = runControlRegistry.get(id);
      expect(original).toBeDefined();
      await redis.del(lock);
      await expect(run(red, {}, opts)).rejects.toThrow(/Run already active/);
      expect(await redis.exists(lock)).toBe(0);
      expect(runControlRegistry.get(id)).toBe(original);
      expect((await redis.lrange(RunKeys.events(id), 0, -1)).map(e => JSON.parse(e).type)).toContain('run_error');
    } finally {
      finish();
    }
    expect((await first).status).toBe('completed');
    await expect(run(red, {}, { ...opts, ...peer })).rejects.toMatchObject({ code: 'RUN_STATE_CONFLICT' });
    expect(await redis.exists(lock)).toBe(0);
    expect((await run(red, {}, opts)).status).toBe('completed');
  });

  it('keeps the server-stamped checkpoint, pending writes and transcripts scoped after cache expiry', async () => {
    const saver = new MongoCheckpointer();
    const cfg = (identity: typeof caller) => ({ configurable: { user_id: identity.userId,
      thread_id: id, ...checkpointScope(identity) } });
    const values = { data: { userId: 'written-by-graph', answer: 9, input: { _secrets: { A: 'previous-value' } } } };
    const saved = await saver.put(cfg(caller), { id: randomUUID(), v: 1, ts: new Date().toISOString(),
      channel_values: values, channel_versions: {}, versions_seen: {}, pending_sends: [] }, { step: 2 }, {});
    await saver.putWrites(saved, [['data', { result: 'ok' }]], 'step');
    expect((await saver.getTuple(cfg(caller)))?.pendingWrites).toHaveLength(1);
    expect(await saver.getTuple(cfg(peer))).toBeUndefined();
    const listing = [];
    for await (const tuple of saver.list(cfg(peer))) listing.push(tuple);
    expect(listing).toEqual([]);
    await saveStepResume(redis, id, { userId: caller.userId, runOwner: checkpointScope(caller).run_owner,
      v: 1, stepKey: 'n', kind: 'api', status: 'interrupted', updatedAt: Date.now() });
    expect(await loadStepResume(redis, id, 'n', peer.userId, checkpointScope(peer).run_owner)).toBeNull();
    expect(await loadStepResume(redis, id, 'n', caller.userId, checkpointScope(caller).run_owner)).toBeTruthy();

    await redis.del(RunKeys.state(id), RunKeys.owner(id));
    const resume = (identity: typeof caller) =>
      loadPreviousRunSnapshot(id, identity.userId, redis, undefined, { _secrets: { A: 'fresh' } }, undefined, identity);
    expect(await resume(peer)).toBeNull();
    const snapshot = await resume(caller);
    expect(snapshot?.state).toMatchObject({ data: { answer: 9, input: { _secrets: { A: 'fresh' } } } });
    expect(JSON.stringify(snapshot)).not.toContain('previous-value');
  });

  it('recovers legacy checkpoints using the live Redis envelope when runEvents is absent', async () => {
    const prior = randomUUID();
    const saver = new MongoCheckpointer();
    await saver.put({ configurable: { user_id: 'owner', thread_id: prior } },
      { id: randomUUID(), v: 1, ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
        channel_values: { data: { userId: 'other', task: 'continue' } }, pending_sends: [] }, { step: 1 }, {});
    await mongoose.connection.db!.collection('graphcheckpoints').updateOne({ threadId: prior }, { $unset: { userId: 1 } });
    const resume = (user: string) => loadPreviousRunSnapshot(prior, user, redis, undefined, {});
    expect(await resume('owner')).toBeNull();
    try {
      await redis.set(RunKeys.state(prior), JSON.stringify({ runId: prior, userId: 'owner' }));
      expect(await resume('other')).toBeNull();
      expect((await resume('owner'))?.state.data).toMatchObject({ userId: 'other', task: 'continue' });
    } finally {
      await redis.del(RunKeys.state(prior));
    }
  });

  it('uses delegated legacy history only with a matching durable run record', async () => {
    const prior = randomUUID();
    const db = mongoose.connection.db!;
    const saver = new MongoCheckpointer();
    const scope = checkpointScope(caller);
    const config = { configurable: { user_id: caller.userId, thread_id: prior } };
    await saver.put(config, { id: randomUUID(), v: 1, ts: new Date().toISOString(), channel_versions: {},
      versions_seen: {}, channel_values: { data: { result: 9 } }, pending_sends: [] }, { step: 1 }, {});
    await db.collection('graphcheckpoints').updateOne({ threadId: prior }, { $unset: { userId: 1 } });
    await redis.hset(RunKeys.stepResume(prior), 'n', JSON.stringify({ v: 1, stepKey: 'n', status: 'interrupted', kind: 'api' }));
    try {
      const read = () => loadStepResume(redis, prior, 'n', caller.userId, scope.run_owner);
      const resume = () => loadPreviousRunSnapshot(prior, caller.userId, redis, undefined, {}, undefined, caller);
      expect(await read()).toBeNull();
      expect(await resume()).toBeNull();
      await db.collection('automationruns').insertOne({ runId: prior, userId: caller.userId });
      expect((await read())?.status).toBe('interrupted');
      expect((await resume())?.state.data.result).toBe(9);
      await db.collection('automationruns').updateOne({ runId: prior }, { $set: { userId: 'someone' } });
      expect(await read()).toBeNull();
      expect(await resume()).toBeNull();
    } finally {
      await redis.del(RunKeys.stepResume(prior));
    }
  });

  it('round trips split jobs and releases a refused legacy chat', async () => {
    const runId = randomUUID();
    const pointer = RunKeys.conversationRun(conversationId);
    const job = await prepareRunJob(redis, { ...opts, runId, trigger: { type: 'chat' },
      storedInput: { _configOverrides: { model: 'chosen' } }, runtimeInput: { message: 'hello' } });
    try {
      const ready = await prepareWorkerRun(redis, JSON.parse(JSON.stringify(job)));
      expect(ready.options).toMatchObject(caller);
      expect(ready.input).toMatchObject({ _configOverrides: { model: 'chosen' }, message: 'hello' });
      await redis.set(pointer, runId);
      await expect(prepareWorkerRun(redis, { ...job, runtimeInput: undefined })).rejects.toThrow(/missing saved settings/);
      expect(await redis.exists(pointer)).toBe(0);
      expect(JSON.parse((await redis.get(RunKeys.state(runId)))!).status).toBe('error');
      expect(await redis.llen(RunKeys.events(runId))).toBe(2);
    } finally {
      await redis.del(pointer, RunKeys.state(runId), RunKeys.owner(runId), RunKeys.events(runId));
    }
  });

  it('releases only the rejected chat when another job owns the same ID', async () => {
    const runId = randomUUID();
    const pointer = RunKeys.conversationRun(conversationId);
    const publisher = new RunPublisher({ redis, runId, ...caller });
    try {
      await publisher.init('g', 'Graph', {});
      const original = await redis.get(RunKeys.state(runId));
      await redis.set(pointer, runId);
      await expect(run(red, {}, { ...opts, ...peer, runId })).rejects.toMatchObject({ code: 'RUN_STATE_CONFLICT' });
      expect(await redis.get(RunKeys.state(runId))).toBe(original);
      expect(await redis.exists(pointer, lock)).toBe(0);
      expect((await redis.lrange(RunKeys.events(runId), 0, -1)).map(e => JSON.parse(e).type)).not.toContain('run_error');
    } finally {
      await redis.del(pointer, RunKeys.state(runId), RunKeys.owner(runId), RunKeys.events(runId));
    }
  });

  it('reaps an unchanged legacy envelope', async () => {
    const runId = randomUUID();
    const key = RunKeys.state(runId);
    await redis.set(key, JSON.stringify({ runId, userId: 'owner', status: 'running' }));
    try {
      await markRunTerminal({ redis, runId, db: mongoose.connection.db! as any, reason: 'stale' });
      expect(JSON.parse((await redis.get(key))!).status).toBe('interrupted');
    } finally {
      await redis.del(key, RunKeys.events(runId), RunKeys.owner(runId));
    }
  });

  it('trims the user log index after appending a run log', async () => {
    const key = channelKey('redlog:logs:userId:' + id);
    const log = { log: async () => redis.rpush(key, 'latest') };
    try {
      await redis.rpush(key, ...Array.from({ length: 10000 }, (_, i) => String(i)));
      const publisher = new RunPublisher({ redis, userId: id, runId: id, log: log as any });
      await publisher.log('info', 'ok');
      expect(await redis.llen(key)).toBe(10000);
      expect(await redis.lindex(key, -1)).toBe('latest');
    } finally {
      await redis.del(key);
    }
  });
});
