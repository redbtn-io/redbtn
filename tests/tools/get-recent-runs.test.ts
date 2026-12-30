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
  runEventsCollection: vi.fn(),
}));

vi.mock('mongoose', () => {
  const fake = {
    connection: {
      db: {
        collection(name: string) {
          if (name === 'graphs' || name === 'streams') return mocks.graphsCollection();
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

  test.each(['graphId', 'streamId'])('private and missing %s return identical responses', async field => {
    const read = () => getRecentRunsTool.handler({ [field]: 'private' }, makeMockContext({ publisher: { user: 'other' } }));
    mockState.resource = { [field]: 'private', userId: 'owner' };
    const denied = await read();
    mockState.resource = null;
    expect(denied.isError).toBe(true);
    expect(await read()).toEqual(denied);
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
    expect(body.error).toMatch(/not found/);
  });

  test('refuses state.userId when publisher identity is unavailable', async () => {
    const r = await getRecentRunsTool.handler(
      { graphId: 'graph-secure' },
      makeMockContext({
        state: { userId: 'graph-owner' },
      }),
    );

    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/No userId/);
  });
});

describe('get_recent_runs — whose runs are listed', () => {
  const queryFor = async (resource: Record<string, unknown>, userId: string) => {
    setFixtures({ resource, runEvents: [] });
    const find = vi.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }));
    mocks.runEventsCollection.mockReturnValue({ find });
    await getRecentRunsTool.handler({ graphId: 'g' }, makeMockContext({ publisher: { user: userId } }));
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
