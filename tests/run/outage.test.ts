/**
 * The parts of an outage that need no server. The incidents themselves run
 * against a real MongoDB and Redis in outage.cjs, next to a build of beta.
 */
import { MongoNetworkError } from 'mongodb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../../src/functions/run';
import { guardedUpdate } from '../../src/lib/run/guarded-update';
import { markInFlightRunsInterrupted } from '../../src/lib/run/orphan-reaper';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { RunKeys } from '../../src/lib/run/types';
import { memoryRedis } from './_real-run';

const never = () => new Promise<never>(() => {});
const later = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => { process.env.ARCHIVE_QUEUE_DISABLED = 'true'; });
afterEach(() => { delete process.env.ARCHIVE_QUEUE_DISABLED; vi.useRealTimers(); });

async function publisher(redis: any, updateOne: any, runId = 'r') {
  const p = new RunPublisher({
    redis, runId, userId: 'u', runEventsCollection: { updateOne }, concurrencySlot: { automationId: 'a' },
  });
  await p.init('g', 'G', {});
  return p;
}
const verdicts = (updateOne: any) => updateOne.mock.calls.map(([, update]: any) => update.$set.status);

it('keeps writing a guarded update while each attempt fails at once', async () => {
  vi.useFakeTimers();
  const back = Date.now() + 45_000;
  const updateOne = vi.fn(async () => {
    if (updateOne.mock.calls.length === 1) throw Object.assign(new Error('interrupted at shutdown'), { code: 11600 });
    if (Date.now() < back) throw new MongoNetworkError('connection refused');
    return {};
  });
  const done = guardedUpdate({ updateOne }, {}, {}, true);
  await vi.advanceTimersByTimeAsync(46_000);
  await done;
  expect(updateOne).toHaveBeenLastCalledWith({}, {});
});

it('gives a guarded update up after a minute, at once without retry, and never repeats a refusal', async () => {
  vi.useFakeTimers();
  const lost = new MongoNetworkError('timeout');
  const slow = vi.fn(async () => { vi.setSystemTime(Date.now() + 60_000); throw lost; });
  await expect(guardedUpdate({ updateOne: slow }, {}, {}, true)).rejects.toBe(lost);
  expect(slow).toHaveBeenCalledTimes(1);

  const once = vi.fn().mockRejectedValue(lost);
  await expect(guardedUpdate({ updateOne: once }, {}, {}, false)).rejects.toBe(lost);
  expect(once).toHaveBeenCalledTimes(1);

  const refused = vi.fn().mockRejectedValue(new Error('unauthorized'));
  await expect(guardedUpdate({ updateOne: refused }, {}, {}, true)).rejects.toThrow('unauthorized');
  expect(refused).toHaveBeenCalledTimes(1);
});

it('interrupt() waits for a verdict that is being published and leaves it alone', async () => {
  const redis = memoryRedis();
  const answered = Promise.withResolvers<object>();
  const updateOne = vi.fn(() => answered.promise);
  const p = await publisher(redis, updateOne);
  const completed = p.complete({ content: 'the answer' });
  let returned = false;
  const interrupted = p.interrupt('shutdown').then(() => { returned = true; });
  await later();
  expect(returned).toBe(false);
  answered.resolve({});
  await Promise.all([completed, interrupted]);
  expect(JSON.parse(redis.kv.get(RunKeys.state('r'))).status).toBe('completed');
  expect(verdicts(updateOne)).toEqual(['completed']);
});

it('interrupt() marks MongoDB while Redis hangs, and frees the slot while MongoDB hangs', async () => {
  const noRedis = memoryRedis();
  const updateOne = vi.fn(async () => ({}));
  const first = await publisher(noRedis, updateOne);
  noRedis.set = never;
  void first.interrupt('stop');
  await later();
  expect(verdicts(updateOne)).toEqual(['interrupted']);

  const redis = memoryRedis();
  redis.zrem = vi.fn(async () => 1);
  const second = await publisher(redis, vi.fn(never), 'r2');
  void second.interrupt('stop');
  await later();
  expect(JSON.parse(redis.kv.get(RunKeys.state('r2'))).status).toBe('interrupted');
  expect(redis.zrem).toHaveBeenCalled();
});

it('one run that cannot be marked does not hold up the others', async () => {
  const other = { interrupt: vi.fn(async () => {}) };
  void markInFlightRunsInterrupted({
    redis: {} as any, db: null, reason: 'stop',
    entries: [{ runId: 'stuck', publisher: { interrupt: never } }, { runId: 'other', publisher: other }],
  });
  await later(0);
  expect(other.interrupt).toHaveBeenCalledWith('stop');
});

it('only a process that executes runs waits longer for Redis', async () => {
  const redis = { ...memoryRedis(), options: { maxRetriesPerRequest: 20 } };
  const red: any = { redis, graphRegistry: { getGraph: async () => { throw new Error('gone'); } } };
  expect(redis.options.maxRetriesPerRequest).toBe(20);
  await expect(run(red, {}, { userId: 'u', runId: 'x', automationRunId: 'x', graphId: 'g' })).rejects.toThrow('gone');
  expect(redis.options.maxRetriesPerRequest).toBe(50);
});
