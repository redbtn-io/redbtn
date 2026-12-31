import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunKeys } from '../../src/lib/run/types';

vi.mock('../../src/lib/workspaces/github-installations', () => ({
  resolveGithubInstallation: async () => ({ installationId: 7 }),
  isMissingInstallation: () => false,
}));

vi.mock('mongoose', () => ({
  default: { connection: {} },
  models: {},
  Schema: class Schema {},
  model: () => ({
    findById: () => ({
      lean: async () => null,
    }),
  }),
}));

vi.mock('../../src/lib/graphs/MongoCheckpointer', () => ({
  createMongoCheckpointer: () => ({
    getTuple: vi.fn(async () => null),
  }),
}));

class FakeIORedis {
  subscribe = vi.fn(async () => 1);
  unsubscribe = vi.fn(async () => 1);
  quit = vi.fn(async () => undefined);
  publish = vi.fn(async () => 1);
  on = vi.fn(() => this);
}

vi.mock('ioredis', () => ({
  default: FakeIORedis,
}));

function makeRedis() {
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const published: Array<{ channel: string; message: string }> = [];

  const redis = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && values.has(key)) return null;
      values.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const key of keys) {
        if (values.delete(key)) deleted += 1;
        if (lists.delete(key)) deleted += 1;
      }
      return deleted;
    }),
    eval: vi.fn(async (_script: string, _keyCount: number, key: string, token: string) => {
      if (values.get(key) === token) {
        values.delete(key);
        return 1;
      }
      return 0;
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(values.get(key) ?? '0') + 1;
      values.set(key, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    rpush: vi.fn(async (key: string, value: string) => {
      const list = lists.get(key) ?? [];
      list.push(value);
      lists.set(key, list);
      return list.length;
    }),
    publish: vi.fn(async (channel: string, message: string) => {
      published.push({ channel, message });
      return 1;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => void> = [];
      const pipeline = {
        rpush: vi.fn((key: string, value: string) => {
          ops.push(() => {
            const list = lists.get(key) ?? [];
            list.push(value);
            lists.set(key, list);
          });
          return pipeline;
        }),
        expire: vi.fn(() => pipeline),
        publish: vi.fn((channel: string, message: string) => {
          ops.push(() => published.push({ channel, message }));
          return pipeline;
        }),
        exec: vi.fn(async () => {
          ops.forEach((op) => op());
          return [];
        }),
      };
      return pipeline;
    }),
  };

  return { redis, values, lists, published };
}

function makeRed(compiledGraph: any, redis: any) {
  return {
    redis,
    redlog: null,
    memory: null,
    neuronRegistry: null,
    graphRegistry: {
      getGraph: vi.fn(async () => compiledGraph),
    },
    callMcpTool: vi.fn(),
  };
}

function readState(values: Map<string, string>, runId: string) {
  return JSON.parse(values.get(RunKeys.state(runId))!);
}

function eventTypes(lists: Map<string, string[]>, runId: string) {
  return (lists.get(RunKeys.events(runId)) ?? []).map((raw) => JSON.parse(raw).type);
}

describe('run progress watchdog', () => {
  const originalArchiveDisabled = process.env.ARCHIVE_QUEUE_DISABLED;
  const originalIdle = process.env.RUN_PROGRESS_IDLE_TIMEOUT_MS;
  const originalInterval = process.env.RUN_PROGRESS_WATCHDOG_INTERVAL_MS;
  const originalConfigTimeout = process.env.RUN_CONFIG_TIMEOUT_MS;
  const originalDisableInterrupt = process.env.RUN_DISABLE_INTERRUPT_SUBSCRIBER;

  beforeEach(() => {
    process.env.ARCHIVE_QUEUE_DISABLED = 'true';
    process.env.RUN_PROGRESS_IDLE_TIMEOUT_MS = '100';
    process.env.RUN_PROGRESS_WATCHDOG_INTERVAL_MS = '25';
    process.env.RUN_DISABLE_INTERRUPT_SUBSCRIBER = 'true';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T18:00:00.000Z'));
  });

  afterEach(() => {
    if (originalArchiveDisabled === undefined) delete process.env.ARCHIVE_QUEUE_DISABLED;
    else process.env.ARCHIVE_QUEUE_DISABLED = originalArchiveDisabled;
    if (originalIdle === undefined) delete process.env.RUN_PROGRESS_IDLE_TIMEOUT_MS;
    else process.env.RUN_PROGRESS_IDLE_TIMEOUT_MS = originalIdle;
    if (originalInterval === undefined) delete process.env.RUN_PROGRESS_WATCHDOG_INTERVAL_MS;
    else process.env.RUN_PROGRESS_WATCHDOG_INTERVAL_MS = originalInterval;
    if (originalConfigTimeout === undefined) delete process.env.RUN_CONFIG_TIMEOUT_MS;
    else process.env.RUN_CONFIG_TIMEOUT_MS = originalConfigTimeout;
    if (originalDisableInterrupt === undefined) delete process.env.RUN_DISABLE_INTERRUPT_SUBSCRIBER;
    else process.env.RUN_DISABLE_INTERRUPT_SUBSCRIBER = originalDisableInterrupt;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps an opted-in graph alive across wall limits and checks once after genuine silence', async () => {
    const { run, getRunConfigTimeoutMs } = await import('../../src/functions/run');
    const { laneFor } = await import('../../src/lib/run/lane');
    const { redis, values } = makeRedis();
    const runId = 'run-long';
    const turns: boolean[] = [];
    const graph = {
      config: { name: 'Any graph', config: { lane: true, timeout: 1 }, nodes: [{ id: 'start' }] },
      graph: {
        async *streamEvents(state: any) {
          await laneFor(runId)!.agent(state._abortController.signal, (signal, checkIn) => {
            turns.push(checkIn);
            return new Promise<void>(resolve => signal.addEventListener('abort', () => {
              laneFor(runId)?.activity(); // cancellation noise
              resolve();
            }, { once: true }));
          });
        },
      },
    };
    expect(getRunConfigTimeoutMs(graph)).toBe(0);
    expect(getRunConfigTimeoutMs({ config: { config: { timeout: 1 } } })).toBe(1000);
    const result = await run(makeRed(graph, redis) as any, { message: 'go' }, {
      userId: 'user-1', graphId: 'arbitrary', runId, conversationId: 'conv-long', stream: true,
    });
    if (!('completion' in result)) throw new Error('expected streaming');
    const advance = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * 60_000);
    await advance(20);
    expect(turns).toEqual([false]);
    for (const event of [
      { type: 'chunk', content: 'working' }, { type: 'tool_start' },
      { type: 'tool_output', data: { chunk: 'bytes' } }, { type: 'tool_complete' },
    ]) {
      await result.publisher.publish(event as any);
      await advance(40);
      expect(turns).toEqual([false]);
    }
    await result.publisher.refreshProgress();
    await advance(5);
    expect(turns).toEqual([false, true]);
    await advance(5);
    expect((await result.completion).error).toContain('made no progress');
    expect(turns).toEqual([false, true]);
    expect(laneFor(runId)).toBeUndefined();
    expect(values.has(RunKeys.lock('conv-long'))).toBe(false);
  });

  it.each(['stuck', 'cancelled', 'failed', 'limit reached', 'secret', 'offline', 'done'])(
    'rescues only a lane that did not end normally: %s', async reason => {
      const { run } = await import('../../src/functions/run');
      const { laneFor } = await import('../../src/lib/run/lane');
      const { describeRescue } = await import('../../src/lib/workspaces/rescue');
      const { runControlRegistry } = await import('../../src/lib/run/RunControlRegistry');
      const { redis, values } = makeRedis();
      const runId = 'run_' + reason.replace(/ /g, '_');
      const branch = 'red/rescue-' + runId;
      // The real release and rescue are covered with MongoDB and Git in rescue-reopen.test.ts.
      const releases: boolean[] = [];
      // A cancel or a stuck lane answers before its rescue ends; the test lets it end.
      let finishRescue!: () => void;
      const rescued = new Promise<void>(resolve => { finishRescue = resolve; });
      if (reason !== 'cancelled' && reason !== 'stuck') finishRescue();
      const session = {
        rescue: [] as any[],
        async release({ rescue }: { rescue?: boolean }) {
          releases.push(!!rescue);
          if (!rescue) return;
          await rescued;
          const status = reason === 'secret' ? 'secret' : reason === 'offline' ? 'waiting' : 'saved';
          session.rescue = [{ repository: '', branch, status, node: 'n1' }];
        },
      };
      const normal = reason === 'done';
      const graph = {
        config: { name: 'Lane', config: { lane: true }, nodes: [{ id: 'agent' }] },
        graph: {
          async *streamEvents(state: any) {
            const lane = laneFor(runId)!;
            let completed = false;
            // As in neuronExecutor: the release rescues only after an abnormal end.
            const release = lane.onExit(async () => {
              await session.release({ rescue: !completed });
              lane.rescue.push(...session.rescue);
              lane.reports.push(...session.rescue.map(describeRescue).filter(Boolean));
            });
            try {
              if (reason === 'cancelled' || reason === 'stuck') {
                await lane.agent(state._abortController.signal, signal =>
                  new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })));
              }
              if (['failed', 'secret', 'offline'].includes(reason)) throw new Error('model failed');
              if (reason === 'limit reached') throw Object.assign(new Error('Recursion limit reached'), { name: 'GraphRecursionError' });
              completed = !state._abortController.signal.aborted;
            } finally {
              await release();
            }
          },
        },
      };
      try {
        const result = await run(makeRed(graph, redis) as any, { message: 'go' }, {
          userId: 'user-1', graphId: 'arbitrary', runId, conversationId: 'conv-rescue', stream: true,
        });
        if (!('completion' in result)) throw new Error('expected streaming');
        if (reason === 'cancelled') runControlRegistry.cancel(runId, 'user cancelled');
        if (reason === 'stuck') await vi.advanceTimersByTimeAsync(50 * 60_000);
        const final = await result.completion;
        const message = final.interruptedReason || final.error || final.content;
        expect(final.status).toBe(reason === 'cancelled' ? 'interrupted' : normal ? 'completed' : 'error');
        expect(values.has(RunKeys.lock('conv-rescue'))).toBe(false);
        if (normal) {
          // A lane that ended normally never pushes anything by itself.
          expect(releases).toEqual([false]);
          expect(message).not.toMatch(/saved|Waiting|being checked/);
          return;
        }
        if (reason === 'cancelled' || reason === 'stuck') {
          // The run answered before the rescue finished; the result follows on the run.
          expect(message).toContain('being checked');
          expect(readState(values, runId).rescue).toBeUndefined();
          finishRescue();
        }
        await vi.waitFor(() => expect(readState(values, runId).rescue).toBeDefined(), { timeout: 30_000, interval: 50 });
        const recorded = readState(values, runId);
        expect(releases).toEqual([true]);
        expect(recorded.rescue[0].status).toBe(reason === 'secret' ? 'secret' : reason === 'offline' ? 'waiting' : 'saved');
        expect(recorded.rescueMessage).toBe(reason === 'secret'
          ? 'Not saved: it looks like it contains a secret; it stays on the kept volume.'
          : reason === 'offline' ? 'Waiting: n1 is away, next try when it is back.' : 'Work saved to ' + branch + '.');
        if (reason === 'failed' || reason === 'limit reached') expect(message).toContain('Work saved to ' + branch);
        expect(readState(values, runId).status).toBe(final.status);
      } finally {
        runControlRegistry.unregister(runId);
      }
    });

  it('fails a wedged streaming iterator, emits terminal events, and releases the lock', async () => {
    const { run } = await import('../../src/functions/run');
    const { redis, values, lists } = makeRedis();
    let observedRunSignal: AbortSignal | null = null;
    const compiledGraph = {
      config: {
        name: 'Wedged Graph',
        progressIdleTimeoutMs: 100,
        nodes: [{ id: 'start' }],
      },
      graph: {
        streamEvents: vi.fn((initialState: any) => {
          observedRunSignal = initialState._abortController.signal;
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise(() => {}),
              };
            },
          };
        }),
      },
    };

    const result = await run(makeRed(compiledGraph, redis) as any, { message: 'go' }, {
      userId: 'user-1',
      graphId: 'graph-wedged',
      runId: 'run-wedged',
      conversationId: 'conv-wedged',
      stream: true,
    });
    const completion = 'completion' in result ? result.completion : Promise.reject(new Error('not streaming'));

    await vi.advanceTimersByTimeAsync(100);
    const completed = await completion;

    expect(completed.status).toBe('error');
    expect(completed.error).toContain('made no progress');
    expect(readState(values, 'run-wedged').status).toBe('error');
    expect(eventTypes(lists, 'run-wedged')).toContain('run_error');
    expect(eventTypes(lists, 'run-wedged')).toContain('run_failed');
    expect(observedRunSignal?.aborted).toBe(true);
    expect(String((observedRunSignal as AbortSignal).reason?.reason)).toContain('made no progress');
    expect(values.has(RunKeys.lock('conv-wedged'))).toBe(false);
  });

  it('does not kill a streaming run whose output keeps heartbeating', async () => {
    const { run } = await import('../../src/functions/run');
    const { redis, values } = makeRedis();
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const compiledGraph = {
      config: {
        name: 'Healthy Graph',
        progressIdleTimeoutMs: 100,
        nodes: [{ id: 'respond' }],
      },
      graph: {
        streamEvents: vi.fn(async function* () {
          await wait(40);
          yield {
            event: 'on_llm_stream',
            metadata: { langgraph_node: 'respond' },
            data: { chunk: { content: 'h' } },
          };
          await wait(40);
          yield {
            event: 'on_llm_stream',
            metadata: { langgraph_node: 'respond' },
            data: { chunk: { content: 'i' } },
          };
          yield {
            event: 'on_chain_end',
            name: 'LangGraph',
            data: { output: { data: { response: 'hi' } } },
          };
        }),
      },
    };

    const result = await run(makeRed(compiledGraph, redis) as any, { message: 'go' }, {
      userId: 'user-1',
      graphId: 'graph-healthy',
      runId: 'run-healthy',
      stream: true,
    });
    const completion = 'completion' in result ? result.completion : Promise.reject(new Error('not streaming'));

    await vi.advanceTimersByTimeAsync(250);
    const completed = await completion;

    expect(completed.status).toBe('completed');
    expect(completed.content).toContain('hi');
    expect(readState(values, 'run-healthy').status).toBe('completed');
    expect(values.has(RunKeys.lock('run-healthy'))).toBe(false);
  });

  it('enforces graph config.timeout as an absolute backstop and releases the lock', async () => {
    const { run } = await import('../../src/functions/run');
    const { redis, values, lists } = makeRedis();
    let observedRunSignal: AbortSignal | null = null;
    const compiledGraph = {
      config: {
        name: 'Timed Graph',
        timeout: 0.1,
        progressIdleTimeoutMs: 10_000,
        nodes: [{ id: 'start' }],
      },
      graph: {
        streamEvents: vi.fn((initialState: any) => {
          observedRunSignal = initialState._abortController.signal;
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise(() => {}),
              };
            },
          };
        }),
      },
    };

    const result = await run(makeRed(compiledGraph, redis) as any, { message: 'go' }, {
      userId: 'user-1',
      graphId: 'graph-timeout',
      runId: 'run-timeout',
      conversationId: 'conv-timeout',
      stream: true,
    });
    const completion = 'completion' in result ? result.completion : Promise.reject(new Error('not streaming'));

    await vi.advanceTimersByTimeAsync(100);
    const completed = await completion;

    expect(completed.status).toBe('error');
    expect(completed.error).toContain('exceeded configured timeout of 100ms');
    expect(readState(values, 'run-timeout').status).toBe('error');
    expect(eventTypes(lists, 'run-timeout')).toContain('run_error');
    expect(eventTypes(lists, 'run-timeout')).toContain('run_failed');
    expect(observedRunSignal?.aborted).toBe(true);
    expect(String((observedRunSignal as AbortSignal).reason?.reason)).toContain('exceeded configured timeout');
    expect(values.has(RunKeys.lock('conv-timeout'))).toBe(false);
  });

  it('uses the default graph timeout when config.timeout is missing', async () => {
    const { run } = await import('../../src/functions/run');
    const { redis, values } = makeRedis();
    process.env.RUN_PROGRESS_WATCHDOG_INTERVAL_MS = '100000';
    process.env.RUN_CONFIG_TIMEOUT_MS = '300000';
    const compiledGraph = {
      config: {
        name: 'Default Timeout Graph',
        progressIdleTimeoutMs: 1_000_000,
        nodes: [{ id: 'start' }],
      },
      graph: {
        streamEvents: vi.fn(() => ({
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise(() => {}),
            };
          },
        })),
      },
    };

    const result = await run(makeRed(compiledGraph, redis) as any, { message: 'go' }, {
      userId: 'user-1',
      graphId: 'graph-default-timeout',
      runId: 'run-default-timeout',
      conversationId: 'conv-default-timeout',
      stream: true,
    });
    const completion = 'completion' in result ? result.completion : Promise.reject(new Error('not streaming'));

    await vi.advanceTimersByTimeAsync(300_000);
    const completed = await completion;

    expect(completed.status).toBe('error');
    expect(completed.error).toContain('exceeded configured timeout of 300000ms');
    expect(readState(values, 'run-default-timeout').status).toBe('error');
    expect(values.has(RunKeys.lock('conv-default-timeout'))).toBe(false);
  });

  it('unsubscribes the interrupt listener after terminal interrupt so late interrupts are ignored', async () => {
    const { run, RunInterruptedError } = await import('../../src/functions/run');
    const { runControlRegistry } = await import('../../src/lib/run/RunControlRegistry');

    const { redis, values } = makeRedis();
    const runId = 'run-interrupt-cleanup';
    const conversationId = 'conv-interrupt-cleanup';
    const hgetall = vi.fn(async () => ({}));
    Object.assign(redis, { hgetall });
    const compiledGraph = {
      config: {
        name: 'Cleanup Graph',
        progressIdleTimeoutMs: 10_000,
        nodes: [{ id: 'respond' }],
      },
      graph: {
        streamEvents: vi.fn((initialState: any) => {
          const signal = initialState._abortController?.signal;
          let callCount = 0;
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => {
                  callCount += 1;
                  if (callCount === 1) {
                    return Promise.resolve({
                      done: false,
                      value: {
                        event: 'on_llm_stream',
                        metadata: { langgraph_node: 'respond' },
                        data: { chunk: { content: 'x' } },
                      },
                    });
                  }
                  return new Promise((resolve, reject) => {
                    const onAbort = () => {
                      signal?.removeEventListener('abort', onAbort);
                      reject(new RunInterruptedError('tests:timeout'));
                    };
                    signal?.addEventListener('abort', onAbort, { once: true });
                    setTimeout(() => {
                      signal?.removeEventListener('abort', onAbort);
                      resolve({ done: true, value: undefined });
                    }, 5_000);
                  });
                },
              };
            },
          };
        }),
      },
    };

    const result = await run(makeRed(compiledGraph, redis) as any, { message: 'go' }, {
      userId: 'user-1',
      graphId: 'graph-cleanup',
      runId,
      conversationId,
      stream: true,
    });
    const completion = 'completion' in result ? result.completion : Promise.reject(new Error('not streaming'));

    await Promise.resolve();
    runControlRegistry.cancel(runId, 'tests:timeout');
    const completed = await completion;

    expect(completed.status).toBe('interrupted');
    expect(completed.interruptedReason).toBe('tests:timeout');
    // The cancel looked for background jobs of the run (tests/tools/background-jobs.test.ts).
    expect(hgetall).toHaveBeenCalledWith(`run:${runId}:jobs`);
    expect(values.has(RunKeys.lock(conversationId))).toBe(false);
    expect(runControlRegistry.runIds()).not.toContain(runId);
    expect(runControlRegistry.get(runId)).toBeUndefined();
  });
});
