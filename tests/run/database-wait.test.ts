import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mongo, redisCall, withRunDatabases } from '../../src/lib/run/database-wait';
import { RunLock } from '../../src/lib/run/run-lock';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('RUN_DB_WAIT_MS', '2000');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const disconnected = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });

it('reports one wait and recovery for overlapping reads in one run', async () => {
  const warn = vi.spyOn(console, 'warn');
  const info = vi.spyOn(console, 'info');
  const read = vi.fn().mockRejectedValueOnce(disconnected).mockRejectedValueOnce(
    new Error('connection <monitor> to db:27017 timed out'),
  ).mockResolvedValue('done');
  const calls = withRunDatabases({
    runId: 'one', signal: new AbortController().signal, fail: vi.fn(), waiting: new Map(),
  }, () => Promise.all([mongo(read), mongo(read)]));
  await vi.advanceTimersByTimeAsync(500);
  expect(await calls).toEqual(['done', 'done']);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds silent sockets by elapsed time and never overlaps attempts', async () => {
  vi.stubEnv('RUN_DB_WAIT_MS', '200000');
  const command = vi.fn(() => new Promise<never>(() => {}));
  const failure = expect(redisCall(command)).rejects.toThrow('Redis unavailable after 120000ms');
  await vi.advanceTimersByTimeAsync(120000);
  await failure;
  expect(command).toHaveBeenCalledOnce();
});

it('propagates a duplicate key or an application timeout immediately', async () => {
  for (const error of [Object.assign(new Error('duplicate'), { code: 11000 }), new Error('tool timed out')]) {
    const command = vi.fn().mockRejectedValue(error);
    await expect(mongo(command)).rejects.toBe(error);
    expect(command).toHaveBeenCalledOnce();
  }
});

it('keeps renewing while MongoDB stalls, even after a dropped Redis connection', async () => {
  const redis = {
    set: vi.fn().mockResolvedValue('OK'),
    eval: vi.fn().mockRejectedValueOnce(disconnected).mockResolvedValue(1),
  };
  const lease = await new RunLock(redis as any).acquire('conv_test', { renewalIntervalMs: 500 });
  const read = mongo(vi.fn().mockRejectedValueOnce(disconnected).mockRejectedValueOnce(disconnected)
    .mockRejectedValueOnce(disconnected).mockResolvedValue('done'));
  await vi.advanceTimersByTimeAsync(1500);
  expect(await read).toBe('done');
  expect(redis.eval).toHaveBeenCalledTimes(4);
  await lease!.release();
  expect(vi.getTimerCount()).toBe(0);
});

it('recognizes our token when ioredis replays SET NX before returning a reply', async () => {
  let owner = '';
  const client = {
    set: vi.fn(async (_key, token) => {
      owner ||= token;
      return null;
    }),
    eval: vi.fn(async (_script, _count, _key, token) => Number(token === owner)),
  };
  const lock = new RunLock(client as any);
  const lease = await lock.acquire('conv_replay', { autoRenew: false });
  expect(lease?.token).toBe(owner);
  expect(await lock.acquire('conv_replay', { autoRenew: false })).toBeNull();
  await lease!.release();
});

it('announces one sustained outage in chat and one recovery across concurrent calls', async () => {
  vi.stubEnv('RUN_DB_WAIT_MS', '120000');
  const notify = vi.fn(async (_message: string) => {});
  const context = { runId: 'chat', signal: new AbortController().signal, waiting: new Map(), fail: vi.fn(), notify };
  let resume!: () => void;
  const stalled = new Promise<void>(resolve => { resume = resolve; });
  const calls = withRunDatabases(context, () => Promise.all([mongo(() => stalled), redisCall(() => stalled)]));
  await vi.advanceTimersByTimeAsync(14999);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(notify.mock.calls).toEqual([['Waiting for the database, nothing is lost']]);
  resume();
  await calls;
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls[1][0]).toMatch(/restored|continuing/i);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the original database error after the two-minute deadline without another recovery notice', async () => {
  vi.stubEnv('RUN_DB_WAIT_MS', '120000');
  const notify = vi.fn(async (_message: string) => {});
  const fail = vi.fn();
  const request = vi.fn(() => new Promise<never>(() => {}));
  const run = { runId: 'late', signal: new AbortController().signal, waiting: new Map(), fail, notify };
  const result = withRunDatabases(run, async () => {
    await expect(mongo(request)).rejects.toThrow('MongoDB unavailable after 120000ms');
    await expect(mongo(request)).rejects.toThrow('MongoDB unavailable after 120000ms');
    await expect(redisCall(async () => 'ok')).resolves.toBe('ok');
  });
  await vi.advanceTimersByTimeAsync(120000);
  await result;
  expect(fail).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
