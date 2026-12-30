import { runOwnerKey } from '../../src/lib/run/run-state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPreviousRunSnapshot } from '../../src/functions/run';
import { MongoCheckpointer } from '../../src/lib/graphs/MongoCheckpointer';
import { StepResumeTracker } from '../../src/lib/run/step-resume';
import { withRunPublisher } from '../../src/lib/run/identity';

const prior = (userId?: string) => ({
  get: vi.fn(async () => userId ? runOwnerKey({ userId }) + ":revision" : null),
});
const checkpoint = (userId?: string) => ({
  userId,
  checkpoint: { channel_values: { data: { userId, task: 'continue' } } },
});

afterEach(() => vi.restoreAllMocks());

describe('resume ownership', () => {
  it('ignores a different Redis owner before any checkpoint lookup', async () => {
    const get = vi.spyOn(MongoCheckpointer.prototype, 'getTuple');
    expect(await loadPreviousRunSnapshot('prev', 'owner', prior('another') as any, 'chat', {})).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['another', undefined])('ignores a checkpoint without matching ownership (%s)', async userId => {
    vi.spyOn(MongoCheckpointer.prototype, 'getTuple').mockResolvedValue(checkpoint(userId));
    expect(await loadPreviousRunSnapshot('prev', 'owner', prior() as any, 'chat', {})).toBeNull();
  });

  it('scopes both composite and legacy flat lookups and restores same-user data after Redis expiry', async () => {
    const get = vi.spyOn(MongoCheckpointer.prototype, 'getTuple')
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce(checkpoint('owner'));
    const result = await loadPreviousRunSnapshot('prev', 'owner', prior() as any, 'chat', {});
    expect(result?.state).toMatchObject({ data: { task: 'continue' } });
    expect(get.mock.calls.map(([config]) => config.configurable)).toEqual([
      { conversation_id: 'chat', thread_id: 'prev', user_id: 'owner' },
      { conversation_id: 'prev', thread_id: 'prev', user_id: 'owner' },
    ]);
  });

  it('uses the saver identity even when the graph wrote data.userId and takes only current secrets', async () => {
    const tuple = checkpoint('owner');
    Object.assign(tuple.checkpoint.channel_values.data, {
      userId: 'from-graph', input: { _secrets: { KEY: 'old' }, tokenField: 'old', answer: 7 },
    });
    vi.spyOn(MongoCheckpointer.prototype, 'getTuple').mockResolvedValue(tuple);
    const result = await loadPreviousRunSnapshot('prev', 'owner', prior() as any, 'chat', { _secrets: { KEY: 'fresh' } });
    expect(result?.state).toMatchObject({ data: { task: 'continue', input: { answer: 7 } } });
    expect(JSON.stringify(result)).not.toContain('old');
  });

  it('only enables checkpoint-free continuation for verified runs', async () => {
    vi.spyOn(MongoCheckpointer.prototype, 'getTuple').mockResolvedValue(undefined);
    expect(await loadPreviousRunSnapshot('prev', 'owner', prior() as any, undefined, {})).toBeNull();
    expect(await loadPreviousRunSnapshot('prev', 'owner', prior('owner') as any, undefined, {}))
      .toMatchObject({ runId: 'prev', state: {} });
  });

  it.each(['another', undefined])('keeps an unverified step record private and unconsumed (%s)', async userId => {
    const redis = { hget: vi.fn(async () => JSON.stringify({ v: 1, userId, kind: 'api', status: 'interrupted' })), hdel: vi.fn() };
    const tracker = await withRunPublisher({ user: 'owner', id: 'r', previousRunId: 'prev' }, () =>
      StepResumeTracker.create({ data: {} }, {}, 'api', undefined, { redis: redis as any }));
    expect(redis.hget).toHaveBeenCalled();
    expect(tracker.resumed).toBeNull();
    expect(redis.hdel).not.toHaveBeenCalled();
  });
});
