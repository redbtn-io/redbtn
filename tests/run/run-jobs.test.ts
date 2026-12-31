/**
 * Which run takes over the background jobs of an earlier one: the real `run()`
 * twice, on one Redis in memory. Needs `npm run build`.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { DIST, graph, loadEngine, memoryRedis, set, tool } from './_real-run';

describe.skipIf(!existsSync(DIST) && !process.env.CI)('the jobs of a run that another one follows', () => {
  let engine: ReturnType<typeof loadEngine>;
  let key: (runId: string) => string;
  let during: (runId: string) => unknown;
  beforeAll(() => {
    engine = loadEngine();
    key = engine.load('lib/tools/native/_job-store.js').runJobsKey;
    engine.probe('start_job', ({ runId }) => during(runId));
  });

  const cases: Array<[string, string, boolean, (runId: string) => void]> = [
    ['ended normally: they were left on purpose', 'completed', false, () => {}],
    ['was cut off by a steer or a restart', 'interrupted', true, (id) => engine.runControlRegistry.cancel(id, 'steer grace expired', { keepJobs: true })],
    ['was steered', 'interrupted', true, (id) => engine.runControlRegistry.requestGracefulStop(id)],
    ['failed', 'error', true, () => { throw new Error('broken'); }],
  ];
  for (const stream of [false, true]) {
    it.each(cases)(`one that %s (stream: ${stream})`, async (what, status, taken, act) => {
      const redis = memoryRedis();
      const g = [graph('g', [[tool('start_job')]])];
      const [first, next] = ['first', 'next'].map((name) => `${name}-${stream}-${what.slice(0, 12)}`);
      during = async (runId) => { await redis.hset(key(runId), 'job_server01', 'env_1'); await act(runId); };
      const { status: ended } = await engine.run(g, { runId: first, stream, conversationId: 'c' }, {}, { redis });
      expect(ended).toBe(status);
      during = () => {};
      await engine.run(g, { runId: next, stream, conversationId: 'c', resumeFromRunId: first }, {}, { redis });
      // `next` has ended by now, so look at what it was given, not at what it kept.
      expect(redis.given.has(key(next))).toBe(taken);
    });
  }

  it('one that was steered in the moment it ended', async () => {
    const redis = memoryRedis();
    const { publish } = redis;
    redis.publish = async (channel: string, raw: string) => {
      if (JSON.parse(raw).type === 'chunk') engine.runControlRegistry.requestGracefulStop('steered-late');
      return publish(channel, raw);
    };
    during = (runId) => redis.hset(key(runId), 'job_server01', 'env_1');
    const g = [graph('g', [[tool('start_job'), set('data.response', 'done')]])];
    expect((await engine.run(g, { runId: 'steered-late', stream: true }, {}, { redis })).status).toBe('completed');
    expect(redis.hashes.has(key('steered-late'))).toBe(true);
  });

  it('one whose worker died: the run that rescues it, under a new id, has them', async () => {
    const redis = memoryRedis();
    await redis.hset(key('dead'), 'job_server01', 'env_1');
    await engine.run([graph('g', [[tool('start_job')]])], { runId: 'rescuer', resumeFromRunId: 'dead' }, {}, { redis });
    expect(redis.given.has(key('rescuer'))).toBe(true);
  });
});
