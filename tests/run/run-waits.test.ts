/**
 * A run waiting for a run it started, against a real Redis and MongoDB
 * (REDIS_TEST_URL, MONGODB_TEST_URI; skipped without them). Time is simulated
 * by faking only Date. The webapp's trigger and run routes are a small local
 * server over the same MongoDB; each run's engine is a publisher plus a
 * subscriber that stops the run on an interrupt, as the engine does.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import IORedis from 'ioredis';
import { MongoClient, type Db } from 'mongodb';
import triggerAutomationTool from '../../src/lib/tools/native/trigger-automation';
import { createRunPublisher } from '../../src/lib/run/run-publisher';
import { readRunProgress } from '../../src/lib/run/progress-heartbeat';
import { reapOrphanedRuns } from '../../src/lib/run/orphan-reaper';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { Lane } from '../../src/lib/run/lane';
import { outputCounts, whileWaiting } from '../../src/lib/run/waiting';
import { RunKeys } from '../../src/lib/run/types';

const REDIS_URL = process.env.REDIS_TEST_URL || 'redis://127.0.0.1:6379';
// The run archive's queue reads REDIS_URL.
process.env.REDIS_URL = REDIS_URL;
const MONGO_URL = process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017';
let redis: IORedis | null = null;
let client: MongoClient | null = null;
let db: Db | null = null;
try {
  redis = new IORedis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  await redis.connect();
  client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 1500 });
  await client.connect();
  db = client.db(`run_waits_${Date.now()}`);
  await db.command({ ping: 1 });
} catch {
  db = null;
}
const available = !!db && redis?.status === 'ready';
afterAll(async () => {
  await db?.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
  redis?.disconnect();
});

const MIN = 60_000;
process.env.RUN_CHILD_POLL_MS = '20';
process.env.RUN_WAIT_REFRESH_MS = '20';

describe.skipIf(!available)('a run waiting for a run it started', () => {
  type Run = Awaited<ReturnType<typeof startRun>>;
  const runs = new Map<string, Run>();
  const subscribers: IORedis[] = [];
  const interrupted = new Set<string>();
  let server: Server;
  let triggered = 0;
  let now = Date.parse('2026-12-31T06:00:00Z');

  /** A run as an engine keeps it: state in Redis, archive and automation run in MongoDB. */
  async function startRun(runId: string) {
    await db!.collection('runEvents').insertOne({ runId, userId: 'user-1', status: 'running', startedAt: new Date() });
    await db!.collection('automationruns').insertOne({ runId, status: 'running', startedAt: new Date(), lastProgressAt: new Date() });
    const publisher = createRunPublisher({
      redis: redis!, runId, userId: 'user-1', automationRunId: runId,
      automationRunsCollection: db!.collection('automationruns'), runEventsCollection: db!.collection('runEvents'),
    });
    await publisher.init('graph', 'Graph', {});
    const context = runControlRegistry.register(runId, 'engine-1', { runPublisher: publisher });
    const subscriber = new IORedis(REDIS_URL);
    subscribers.push(subscriber);
    await subscriber.subscribe(RunKeys.interrupt(runId));
    subscriber.on('message', () => { interrupted.add(runId); context.controller.abort('interrupted'); });
    const run = { runId, publisher, signal: context.controller.signal, work: () => publisher.refreshProgress() };
    runs.set(runId, run);
    return run;
  }

  /** As a tool loop calls it: no publisher of its own. */
  const triggerAndWait = (waiter: Run, automationId: string, args: Record<string, unknown> = {}) =>
    triggerAutomationTool.handler({ automationId, wait: true, pollIntervalMs: 250, ...args }, {
      runId: waiter.runId, publisher: null, state: { runId: waiter.runId, userId: 'user-1' }, abortSignal: waiter.signal,
    } as any).then(reply => JSON.parse(reply.content[0].text as string));
  const triggerOnly = (waiter: Run, automationId: string) =>
    triggerAutomationTool.handler({ automationId }, { runId: waiter.runId, publisher: null, state: { runId: waiter.runId }, abortSignal: waiter.signal } as any);

  const lastProgress = async (run: Run) => (await run.publisher.getState())!.lastProgressAt;
  /** Either judge gives a run up after 30 minutes without progress: the engine's watchdog or redworker's reaper. */
  async function givenUp(run: Run): Promise<boolean> {
    const engine = (await readRunProgress({ redis: redis!, runId: run.runId, staleAfterMs: 30 * MIN })).isStale;
    const reaper = await db!.collection('automationruns').countDocuments({
      runId: run.runId, status: 'running', lastProgressAt: { $lt: new Date(Date.now() - 30 * MIN) },
    });
    return engine || reaper > 0;
  }
  const at = (minutes: number) => vi.setSystemTime(now + minutes * MIN);
  const waitedFor = async (run: Run) => (await db!.collection('runEvents').findOne({ runId: run.runId }))!.waitedFor;
  const nextChild = async (count: number) => {
    await vi.waitFor(() => expect(triggered).toBe(count));
    return [...runs.values()].at(-1)!;
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    now += 24 * 60 * MIN;
    vi.setSystemTime(now);
    server = createServer(async (req, res) => {
      const send = (code: number, body: unknown) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      const trigger = /^\/api\/v1\/automations\/([^/]+)\/trigger$/.exec(req.url ?? '');
      const detail = /^\/api\/v1\/automations\/[^/]+\/runs\/([^/]+)$/.exec(req.url ?? '');
      if (trigger) {
        const run = await startRun(`run_${trigger[1]}_${now}_${++triggered}`);
        return send(200, { runId: run.runId, run: { status: 'running' } });
      }
      const doc = detail && await db!.collection('automationruns').findOne({ runId: detail[1] });
      return doc ? send(200, { run: { status: doc.status, output: doc.output ?? null } }) : send(404, {});
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.WEBAPP_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const run of runs.values()) runControlRegistry.unregister(run.runId);
    runs.clear();
    interrupted.clear();
    triggered = 0;
    await Promise.all(subscribers.splice(0).map(s => s.quit().catch(() => {})));
    await new Promise(resolve => server.close(resolve));
  });

  it('waits 40 minutes for a child that works, and is told at once when it ends', async () => {
    const parent = await startRun('run_parent');
    const waiting = triggerAndWait(parent, 'child', { timeoutMs: 2 * 60 * MIN });
    const child = await nextChild(1);
    for (let minute = 5; minute <= 40; minute += 5) {
      at(minute);
      await child.work();
      const childAt = await lastProgress(child);
      // Copied, not invented: the parent's progress is the child's.
      await vi.waitFor(async () => expect(await lastProgress(parent)).toBe(childAt));
      expect(await givenUp(parent)).toBe(false);
    }
    const ending = performance.now();
    await child.publisher.complete({ content: 'done' });
    expect(await waiting).toMatchObject({ runId: child.runId, status: 'completed' });
    expect(performance.now() - ending).toBeLessThan(2_000);
    expect(await waitedFor(parent)).toEqual([{ runId: child.runId, status: 'completed' }]);
    expect((await parent.publisher.getState()) as any).toMatchObject({ waitingFor: [] });
  });

  it('a child that hangs: both silent for 30 minutes, the parent is given up and ends the child', async () => {
    const parent = await startRun('run_parent_of_hung');
    const waiting = triggerAndWait(parent, 'hung', { timeoutMs: 2 * 60 * MIN });
    const child = await nextChild(1);
    at(29);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await givenUp(parent)).toBe(false);
    at(31);
    expect(await givenUp(parent)).toBe(true);
    expect(await givenUp(child)).toBe(true);
    // The engine's watchdog stops the parent; its child had only it to answer to.
    runControlRegistry.cancel(parent.runId, 'Run made no progress for 30 minutes');
    expect(await waiting).toMatchObject({ error: expect.stringContaining('interrupted too') });
    await vi.waitFor(() => expect(interrupted.has(child.runId)).toBe(true));
    expect(await waitedFor(parent)).toEqual([{ runId: child.runId, status: 'interrupted' }]);
  });

  it('a child given up on its own tells the waiting parent at once', async () => {
    const parent = await startRun('run_parent_of_failed');
    const waiting = triggerAndWait(parent, 'fails', { timeoutMs: 2 * 60 * MIN });
    const child = await nextChild(1);
    at(31);
    await child.publisher.fail('Run reaped, stale progress heartbeat for more than 30 minutes');
    expect(await waiting).toMatchObject({ runId: child.runId, status: 'failed' });
    expect(await waitedFor(parent)).toEqual([{ runId: child.runId, status: 'failed' }]);
  });

  it('a cancelled parent ends the child it waits for, not one started to run on its own', async () => {
    const parent = await startRun('run_cancelled');
    await triggerOnly(parent, 'own');
    const own = await nextChild(1);
    const waiting = triggerAndWait(parent, 'waited', { timeoutMs: 2 * 60 * MIN });
    const child = await nextChild(2);
    at(10);
    await child.work();
    runControlRegistry.cancel(parent.runId, 'user cancelled');
    expect(await waiting).toMatchObject({ error: expect.stringContaining('interrupted too') });
    await vi.waitFor(() => expect(interrupted.has(child.runId)).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(interrupted.has(own.runId)).toBe(false);
  });

  it('a child of a child keeps a waiting lane alive, and cancelling the lane ends both', async () => {
    const top = await startRun('run_top');
    const lane = new Lane(top.runId);
    // A lane waits without a time limit.
    const waiting = triggerAndWait(top, 'middle');
    const middle = await nextChild(1);
    const middleWaiting = triggerAndWait(middle, 'bottom', { timeoutMs: 2 * 60 * MIN });
    const bottom = await nextChild(2);
    for (let minute = 10; minute <= 60; minute += 10) {
      at(minute);
      await bottom.work();
      const bottomAt = await lastProgress(bottom);
      await vi.waitFor(async () => expect(await lastProgress(top)).toBe(bottomAt));
      expect(await givenUp(middle)).toBe(false);
      expect(lane.expired()).toBe(false);
    }
    runControlRegistry.cancel(top.runId, 'user cancelled');
    await vi.waitFor(() => expect([...interrupted].sort()).toEqual([bottom.runId, middle.runId].sort()));
    expect(await waiting).toMatchObject({ error: expect.stringContaining('interrupted too') });
    expect(await middleWaiting).toMatchObject({ error: expect.stringContaining('interrupted too') });
    lane.close();
  });

  it('other live waits count too: a delay the graph chose and output of a command in a tool loop', async () => {
    const run = await startRun('run_delay');
    let done!: () => void;
    const delay = whileWaiting(run.runId, new Promise<void>(resolve => { done = resolve; }));
    // vi.waitFor moves the fake clock on, so compare with the time set here.
    const progressed = (time: number) => vi.waitFor(async () => expect(Date.parse(await lastProgress(run))).toBeGreaterThanOrEqual(time));
    for (let minute = 10; minute <= 40; minute += 10) {
      at(minute);
      await progressed(Date.now());
      expect(await givenUp(run)).toBe(false);
    }
    done();
    await delay;
    const output = outputCounts(run.runId);
    at(80);
    const first = Date.now();
    output();
    await progressed(first);
    vi.setSystemTime(first + 5_000);
    output();
    // At most one write every 15 seconds.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(Date.parse(await lastProgress(run))).toBeLessThan(first + 5_000);
    vi.setSystemTime(first + 20_000);
    output();
    await progressed(first + 20_000);
  });

  it('a parent whose engine died is given up by the orphan sweep, which ends the child it waited for', async () => {
    const parent = await startRun('run_dead');
    await triggerOnly(parent, 'left');
    const child = await nextChild(1);
    // The wait was recorded, then the engine was gone: nothing renews the parent.
    await parent.publisher.noteWait(child.runId);
    at(10);
    await child.work();
    const result = await reapOrphanedRuns({ redis: redis!, db: db! as any, now: new Date(), staleAfterMs: 5 * MIN });
    expect(result.details.map(d => d.runId)).toContain(parent.runId);
    await vi.waitFor(() => expect(interrupted.has(child.runId)).toBe(true));
  });
});
