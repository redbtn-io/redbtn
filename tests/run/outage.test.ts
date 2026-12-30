import { MongoNetworkError } from 'mongodb';
import { expect, it, vi } from 'vitest';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { guardedUpdate } from '../../src/lib/run/guarded-update';
import { RunLock } from '../../src/lib/run/run-lock';

it('cleans up an unacknowledged lock SET with the original token and propagates the error', async () => {
  const error = new Error('Command timed out');
  const redis = { set: vi.fn().mockRejectedValue(error), eval: vi.fn().mockResolvedValue(0) };
  await expect(new RunLock(redis as any).acquire('conv', { agentId: 'a' })).rejects.toBe(error);
  expect(redis.set).toHaveBeenCalledTimes(1);
  const [key, token] = redis.set.mock.calls[0];
  expect(redis.eval).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('== ARGV[1]'), 1, key, token);
});

it('stops the Mongo retry when its run is cancelled', async () => {
  const id = 'cancel-mongo-retry';
  const ctx = runControlRegistry.register(id, 'worker');
  try {
    const updateOne = vi.fn().mockRejectedValueOnce(new MongoNetworkError('connection lost'))
      .mockImplementationOnce(async (_filter, _update, { signal }) => {
        expect(signal.aborted).toBe(false);
        ctx.controller.abort(new Error('cancel'));
        signal.throwIfAborted();
      });
    await expect(guardedUpdate({ updateOne }, { runId: id }, {}, id)).rejects.toThrow('cancel');
    expect(updateOne).toHaveBeenCalledTimes(2);
  } finally {
    runControlRegistry.unregister(id);
  }
});

it('does not grant another minute after an exhausted selection timeout', async () => {
  vi.useFakeTimers();
  try {
    const error = new MongoNetworkError('timeout');
    const updateOne = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      throw error;
    });
    await expect(guardedUpdate({ updateOne }, {}, {}, 'late')).rejects.toBe(error);
    expect(updateOne).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
