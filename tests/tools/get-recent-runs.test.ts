/**
 * Vitest for native tool: get_recent_runs
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';
import getRecentRunsTool from '../../src/lib/tools/native/get-recent-runs';

interface CollectionFixture {
  resource: Record<string, unknown> | null;
  runEvents: Record<string, unknown>[];
}

const mockState: CollectionFixture = {
  resource: null,
  runEvents: [],
};

const mocks = vi.hoisted(() => ({
  graphsCollection: vi.fn(),
  automationsCollection: vi.fn(),
  streamsCollection: vi.fn(),
  runEventsCollection: vi.fn(),
}));

vi.mock('mongoose', () => {
  const fake = {
    connection: {
      db: {
        collection(name: string) {
          if (name === 'automations') return mocks.automationsCollection();
          if (name === 'streams') return mocks.streamsCollection();
          if (name === 'graphs') return mocks.graphsCollection();
          if (name === 'runEvents') return mocks.runEventsCollection();
          return {
            findOne: vi.fn(async () => null),
            find: vi.fn(() => ({
              sort: vi.fn(() => ({
                limit: vi.fn(() => ({
                  toArray: vi.fn(async () => []),
                })),
              })),
            })),
          };
        },
      },
    },
    mongo: { GridFSBucket: class {} },
  };
  return { default: fake, ...fake };
});

function buildCollections() {
  const findOne = vi.fn(async (_query: Record<string, unknown>) => mockState.resource);
  const runEventsFind = vi.fn(() => ({
    sort: vi.fn(() => ({
      limit: vi.fn(() => ({
        toArray: vi.fn(async () => mockState.runEvents),
      })),
    })),
  }));

  mocks.graphsCollection.mockReturnValue({ findOne });
  mocks.runEventsCollection.mockReturnValue({ find: runEventsFind });
}

function setFixtures(opts: Partial<CollectionFixture>) {
  mockState.resource = opts.resource ?? mockState.resource;
  mockState.runEvents = opts.runEvents ?? mockState.runEvents;
  buildCollections();
}

function makeMockContext(overrides?: Partial<NativeToolContext>): NativeToolContext {
  return {
    publisher: null,
    state: {},
    runId: 'test-run-' + Date.now(),
    nodeId: 'test-node',
    toolId: 'test-tool-' + Date.now(),
    abortSignal: null,
    ...overrides,
  };
}

describe('get_recent_runs — user identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFixtures({
      resource: {
        graphId: 'graph-secure',
        userId: 'graph-owner',
        participants: [],
      },
      runEvents: [
        {
          runId: 'run-owner-1',
          status: 'completed',
          startedAt: '2026-07-17T00:00:00.000Z',
          completedAt: '2026-07-17T00:01:00.000Z',
          conversationId: null,
          automationId: null,
          trigger: 'invoke',
          events: [],
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('prefers trusted publisher identity over state.userId', async () => {
    const r = await getRecentRunsTool.handler(
      { graphId: 'graph-secure' },
      makeMockContext({
        publisher: { user: 'attacker' } as NativeToolContext['publisher'],
        state: { userId: 'graph-owner' },
      }),
    );

    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content[0].text);
    expect(body.error).toMatch(/Forbidden/);
  });

  test('falls back to state.userId when publisher identity is unavailable', async () => {
    const r = await getRecentRunsTool.handler(
      { graphId: 'graph-secure' },
      makeMockContext({
        state: { userId: 'graph-owner' },
      }),
    );

    expect(r.isError).toBeFalsy();
    const body = JSON.parse(r.content[0].text);
    expect(body.graphId).toBe('graph-secure');
    expect(body.count).toBe(1);
    expect(body.runs[0].runId).toBe('run-owner-1');
  });
});

describe('get_recent_runs — whose runs are listed', () => {
  const queryFor = async (resource: Record<string, unknown>, userId: string) => {
    setFixtures({ resource, runEvents: [] });
    const find = vi.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }));
    mocks.runEventsCollection.mockReturnValue({ find });
    await getRecentRunsTool.handler({ graphId: 'g' }, makeMockContext({ state: { userId } }));
    return (find.mock.calls as unknown[][])[0]?.[0];
  };

  test('a system or public graph lists only your own runs', async () => {
    expect(await queryFor({ graphId: 'g', userId: 'system', isSystem: true }, 'me')).toEqual({ graphId: 'g', userId: 'me' });
    expect(await queryFor({ graphId: 'g', userId: 'a', isPublic: true }, 'me')).toEqual({ graphId: 'g', userId: 'me' });
  });

  test('people named on a public graph see each other', async () => {
    const graph = { graphId: 'g', userId: 'a', isPublic: true, participants: [{ userId: 'b', role: 'member' }] };
    expect(await queryFor(graph, 'b')).toEqual({ graphId: 'g', userId: { $in: ['a', 'b'] } });
  });

  test('people named on a private graph see every run', async () => {
    const graph = { graphId: 'g', userId: 'a', participants: [{ userId: 'b', role: 'viewer' }] };
    expect(await queryFor(graph, 'b')).toEqual({ graphId: 'g' });
  });

  test('a removed participant is refused', async () => {
    const graph = { graphId: 'g', userId: 'a', participants: [{ userId: 'b', role: 'viewer', deletedAt: new Date() }] };
    expect(await queryFor(graph, 'b')).toBeUndefined();
  });
});

describe('get_recent_runs — recent activity', () => {
  const ctx = makeMockContext({
    publisher: { user: ' me ' } as NativeToolContext['publisher'],
    state: { userId: 'someone-else' },
  });
  const graph = { graphId: 'g', name: 'Daily', userId: 'someone-else', isPublic: true };
  const automation = { automationId: 'a', name: 'Morning' };
  const row = {
    runId: 'r', graphId: 'g', automationId: 'a', trigger: 'schedule', status: 'completed',
    startedAt: new Date('2026-07-17T00:00:00Z'), completedAt: new Date('2026-07-17T00:00:02Z'),
    terminal: { data: { output: { content: 'Sent mail', password: 'hidden' } } },
  };

  function activity(rows: Record<string, unknown>[]) {
    const limit = vi.fn(() => rows);
    const sort = vi.fn(() => ({ limit }));
    const find = vi.fn(() => ({ sort }));
    const graphs = vi.fn(() => ({ toArray: async () => [graph] }));
    const automations = vi.fn(() => ({ toArray: async () => [automation] }));
    mocks.runEventsCollection.mockReturnValue({ find });
    mocks.graphsCollection.mockReturnValue({ find: graphs });
    mocks.automationsCollection.mockReturnValue({ find: automations });
    return { find, sort, limit, graphs, automations };
  }

  test('uses only the publisher, orders and limits in Mongo, and batches missing names', async () => {
    const db = activity([row, { ...row, runId: 'r2' }, { runId: 'turn', streamId: 's', status: 'running' }]);
    const res = await getRecentRunsTool.handler({ userId: 'someone-else', limit: 3 }, ctx);
    expect(res.isError).toBeFalsy();
    expect(db.find).toHaveBeenCalledWith({ userId: 'me' }, expect.objectContaining({
      hint: { userId: 1, startedAt: -1 },
    }));
    expect(db.sort).toHaveBeenCalledWith({ startedAt: -1 });
    expect(db.limit).toHaveBeenCalledWith(3);
    expect(db.graphs).toHaveBeenCalledExactlyOnceWith({ graphId: { $in: ['g'] } }, expect.anything());
    expect(db.automations).toHaveBeenCalledExactlyOnceWith({ automationId: { $in: ['a'] } }, expect.anything());
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ count: 3, includeOutput: false, automationsOnly: false });
    expect(body.runs[0]).toMatchObject({
      runId: 'r', graphName: 'Daily', automationName: 'Morning', trigger: 'schedule',
      startedAt: row.startedAt.toISOString(), durationMs: 2000, status: 'completed', summary: 'Sent mail',
    });
    expect(body.runs[0]).not.toHaveProperty('output');
    expect(body.runs[2]).toMatchObject({ streamId: 's', graphName: null, durationMs: null, summary: null });
  });

  test('includes a reaped lane rescue in the owner activity view even without a terminal event', async () => {
    const rescue = [{ repository: 'ws_1', branch: 'red/rescue-r', status: 'saved' }];
    const db = activity([{ runId: 'r', status: 'interrupted', rescue }]);
    const result = await getRecentRunsTool.handler({}, ctx);
    expect(db.find).toHaveBeenCalledWith({ userId: 'me' }, expect.objectContaining({
      projection: expect.objectContaining({ rescue: 1 }),
    }));
    expect(JSON.parse(result.content[0].text).runs[0]).toMatchObject({
      runId: 'r', rescue, rescueMessage: 'ws_1: Work saved to red/rescue-r.',
    });
  });

  test('reads one run by id with the runs it waited for, for a run that continues it', async () => {
    const waitedFor = [{ runId: 'child', status: 'interrupted' }];
    const db = activity([{ runId: 'r', status: 'interrupted', waitedFor }]);
    const result = await getRecentRunsTool.handler({ runId: 'r' }, ctx);
    expect(db.find).toHaveBeenCalledWith({ userId: 'me', runId: 'r' }, expect.objectContaining({
      projection: expect.objectContaining({ waitedFor: 1 }),
    }));
    expect(JSON.parse(result.content[0].text).runs[0]).toMatchObject({ runId: 'r', waitedFor });
  });

  test('filters before limiting and falls back to state.data.userId', async () => {
    const db = activity([]);
    const since = row.startedAt.toISOString();
    const res = await getRecentRunsTool.handler(
      { automationsOnly: true, status: 'interrupted', since, limit: 999 },
      makeMockContext({ state: { data: { userId: 'nested' } } }),
    );
    expect(db.find).toHaveBeenCalledWith({
      userId: 'nested', automationId: { $type: 'string', $ne: '' },
      status: 'unknown', startedAt: { $gt: row.startedAt },
    }, expect.anything());
    expect(db.limit).toHaveBeenCalledWith(50);
    expect(JSON.parse(res.content[0].text)).toMatchObject({ count: 0, automationsOnly: true, since, runs: [] });
    expect(db.graphs).not.toHaveBeenCalled();
    expect(db.automations).not.toHaveBeenCalled();
  });

  test('redacts before clipping structured results and includes output only on explicit opt-in', async () => {
    const output = { response: { apiKey: 'hidden', 'sk-a': 'x'.repeat(400) } };
    activity([
      { ...row, terminal: { data: { output } } },
      { status: 'error', terminal: { data: { error: 'Denied Bearer secret123' } } },
    ]);
    for (const includeOutput of [false, 'true', true]) {
      const res = await getRecentRunsTool.handler({ includeOutput, maxBytes: 100 }, ctx);
      expect(res.content[0].text).not.toMatch(/hidden|secret123/);
      const [first, second] = JSON.parse(res.content[0].text).runs;
      expect(first.summary).toHaveLength(300);
      expect(first.summary).toContain('"apiKey":"[REDACTED]","[REDACTED]"');
      expect(second.summary).toBe('Denied Bearer [REDACTED]');
      if (includeOutput === true) {
        expect(first.outputTruncated).toBe(true);
        expect(first.output).toContain('[REDACTED]');
      } else {
        expect(first).not.toHaveProperty('output');
      }
    }
  });

  test('refuses absent identity and invalid parameters before reading runs', async () => {
    const db = activity([]);
    for (const args of [{ status: 'bogus' }, { since: 'oops' }, { graphId: 'g', streamId: 's' }]) {
      expect((await getRecentRunsTool.handler(args, ctx)).isError).toBe(true);
    }
    expect((await getRecentRunsTool.handler({}, makeMockContext())).isError).toBe(true);
    expect(db.find).not.toHaveBeenCalled();
  });

  test('a stream still defaults to full output and ignores automationsOnly', async () => {
    setFixtures({ runEvents: [{ runId: 's1', events: [{ type: 'run_complete', data: row.terminal.data }] }] });
    mocks.streamsCollection.mockReturnValue({ findOne: async () => ({ name: 'Meet', userId: 'me' }) });
    const res = await getRecentRunsTool.handler({ streamId: 's', automationsOnly: true }, ctx);
    expect(mocks.runEventsCollection().find).toHaveBeenCalledWith({ streamId: 's' }, expect.anything());
    const body = JSON.parse(res.content[0].text);
    expect(body).toMatchObject({ streamId: 's', streamName: 'Meet', includeOutput: true });
    expect(body.runs[0].output).toEqual({ content: 'Sent mail', password: '[REDACTED]' });
    expect(body.runs[0]).not.toHaveProperty('summary');
    expect(body).not.toHaveProperty('automationsOnly');
  });
});
