import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decideOrphan,
  readRunLiveness,
  hasOwningLock,
  buildTerminalSet,
  markRunTerminal,
  releaseConversationPointerIfOwner,
  reapOrphanedRuns,
  markInFlightRunsInterrupted,
  getOrphanStaleThresholdMs,
  getOrphanSweepIntervalMs,
  OrphanReaper,
  ORPHAN_REAPED_COLLECTIONS,
  type ReaperDb,
  type ReaperRedis,
  type RunLivenessSnapshot,
} from '../../src/lib/run/orphan-reaper';
import { RunConfig, RunKeys, createInitialRunState } from '../../src/lib/run/types';

// ---------------------------------------------------------------------------
// In-memory fakes
// ---------------------------------------------------------------------------

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

interface FakeRedis extends ReaperRedis {
  store: Map<string, string>;
}

function makeRedis(seed: Record<string, unknown> = {}): FakeRedis {
  const store = new Map<string, string>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    }),
    exists: vi.fn(async (...keys: string[]) => keys.reduce((n, k) => n + (store.has(k) ? 1 : 0), 0)),
    scan: vi.fn(async (_cursor: string, _match: string, pattern: string) => {
      const re = globToRegExp(pattern);
      const matched = [...store.keys()].filter((k) => re.test(k));
      return ['0', matched] as [string, string[]];
    }),
    expire: vi.fn(async (key: string) => (store.has(key) ? 1 : 0)),
    // Minimal Lua interpreter for the reaper's two ownership scripts.
    eval: vi.fn(async (script: string, _numKeys: number, key: string, arg: string) => {
      if (script.includes('cjson.decode')) {
        const current = store.get(key);
        if (current) {
          try {
            const state = JSON.parse(current);
            if (['completed', 'error', 'interrupted'].includes(state.status)) return current;
          } catch { /* corrupt non-terminal state is replaced */ }
        }
        store.set(key, arg);
        return arg;
      }
      if (store.get(key) === arg) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
  } as unknown as FakeRedis;
}

interface FakeCollectionState {
  docs: any[];
  findCalls: Array<{ filter: Record<string, unknown>; options?: Record<string, unknown> }>;
  updateManyCalls: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }>;
  createIndexCalls: Array<Record<string, number>>;
}

interface FakeDb extends ReaperDb {
  state: Record<string, FakeCollectionState>;
}

function matchesFilter(doc: any, filter: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ('$lt' in c && !(value != null && value < (c.$lt as any))) return false;
      if ('$in' in c && !(c.$in as unknown[]).includes(value)) return false;
    } else if (value !== cond) {
      return false;
    }
  }
  return true;
}

function makeDb(collections: Record<string, any[]>): FakeDb {
  const state: Record<string, FakeCollectionState> = {};
  for (const name of ORPHAN_REAPED_COLLECTIONS) {
    state[name] = { docs: collections[name] ?? [], findCalls: [], updateManyCalls: [], createIndexCalls: [] };
  }
  return {
    state,
    collection(name: string) {
      const cs = state[name] ?? (state[name] = { docs: [], findCalls: [], updateManyCalls: [], createIndexCalls: [] });
      return {
        find(filter: Record<string, unknown>, options?: Record<string, unknown>) {
          cs.findCalls.push({ filter, options });
          const rows = cs.docs.filter((d) => matchesFilter(d, filter));
          return { toArray: async () => rows };
        },
        updateMany: vi.fn(async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
          cs.updateManyCalls.push({ filter, update });
          let modified = 0;
          for (const doc of cs.docs) {
            if (matchesFilter(doc, filter)) {
              Object.assign(doc, (update as any).$set);
              modified++;
            }
          }
          return { matchedCount: modified, modifiedCount: modified };
        }),
        createIndex: vi.fn(async (keys: Record<string, number>) => {
          cs.createIndexCalls.push(keys);
          return 'idx';
        }),
      };
    },
  } as unknown as FakeDb;
}

/** MongoDB's answer to an update that would take a document past 16 MB. */
const tooLarge = () =>
  Object.assign(new Error('Resulting document after update is larger than 16777216'), { code: 17419 });

/** Every update of `name` goes through `gate` first, which may refuse it. */
function gateUpdates(db: FakeDb, name: string, gate: (update: any) => void): FakeDb {
  const collection = db.collection.bind(db);
  db.collection = (wanted: string) => {
    const real = collection(wanted);
    if (wanted !== name) return real;
    return {
      ...real,
      updateMany: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        gate(update);
        return real.updateMany(filter, update);
      },
    };
  };
  return db;
}

/** A run that finished, with its verdict in Redis and `running` still in the database. */
function finishedRun(runId: string) {
  const state = createInitialRunState({ runId, userId: 'u', graphId: 'g', graphName: 'G', input: {} });
  state.status = 'completed';
  state.completedAt = NOW.getTime();
  return makeRedis({ [RunKeys.state(runId)]: state });
}

const claims = (redis: FakeRedis) =>
  vi.mocked(redis.eval).mock.calls.filter(([script]) => String(script).includes('cjson.decode')).length;

const NOW = new Date('2026-07-16T04:00:00.000Z');
const STALE_MS = RunConfig.RUN_ORPHAN_STALE_MS; // 150_000

function iso(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}
function date(offsetMs: number): Date {
  return new Date(NOW.getTime() + offsetMs);
}

// ---------------------------------------------------------------------------
// decideOrphan (pure)
// ---------------------------------------------------------------------------

describe('decideOrphan', () => {
  const snap = (o: Partial<RunLivenessSnapshot>): RunLivenessSnapshot => ({
    stateFound: true,
    isStale: false,
    ...o,
  });

  it('reaps when Redis run-state is missing (owning process gone)', () => {
    expect(decideOrphan(snap({ stateFound: false, isStale: true }), false).reap).toBe(true);
    // Lock presence is irrelevant when there is no state at all.
    expect(decideOrphan(snap({ stateFound: false, isStale: true }), true).reap).toBe(true);
  });

  it('never reaps a run whose Redis state is already terminal', () => {
    const d = decideOrphan(
      snap({ stateFound: true, isStale: true, terminalStatus: 'completed' }),
      false,
    );
    expect(d.reap).toBe(false);
    expect(d.reason).toMatch(/terminal/);
  });

  it('keeps a live actively-progressing run (fresh heartbeat)', () => {
    const d = decideOrphan(snap({ stateFound: true, isStale: false }), false);
    expect(d.reap).toBe(false);
    expect(d.reason).toMatch(/fresh/);
  });

  it('keeps a live-but-idle run (stale heartbeat but owning lock present)', () => {
    const d = decideOrphan(snap({ stateFound: true, isStale: true }), true);
    expect(d.reap).toBe(false);
    expect(d.reason).toMatch(/live-but-idle/);
  });

  it('reaps a stale run with no owning process (lock expired)', () => {
    const d = decideOrphan(snap({ stateFound: true, isStale: true }), false);
    expect(d.reap).toBe(true);
    expect(d.reason).toMatch(/no owning process/);
  });
});

// ---------------------------------------------------------------------------
// readRunLiveness
// ---------------------------------------------------------------------------

describe('readRunLiveness', () => {
  it('classifies a fresh heartbeat as alive and extracts conversationId', async () => {
    const state = createInitialRunState({
      runId: 'run-fresh',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-1',
    });
    state.lastProgressAt = iso(-10_000); // 10s ago
    const redis = makeRedis({ [RunKeys.state('run-fresh')]: state });

    const snap = await readRunLiveness(redis, 'run-fresh', { now: NOW, staleAfterMs: STALE_MS });
    expect(snap).toMatchObject({ stateFound: true, isStale: false, conversationId: 'conv-1' });
  });

  it('classifies an old heartbeat as stale', async () => {
    const state = createInitialRunState({ runId: 'run-stale', userId: 'u', graphId: 'g', graphName: 'G', input: {} });
    state.lastProgressAt = iso(-STALE_MS - 1000);
    const redis = makeRedis({ [RunKeys.state('run-stale')]: state });

    const snap = await readRunLiveness(redis, 'run-stale', { now: NOW, staleAfterMs: STALE_MS });
    expect(snap.stateFound).toBe(true);
    expect(snap.isStale).toBe(true);
  });

  it('surfaces a completed cached state for durable reconciliation', async () => {
    const state = createInitialRunState({ runId: 'run-complete', userId: 'u', graphId: 'g', graphName: 'G', input: {} });
    state.status = 'completed';
    state.completedAt = NOW.getTime();
    state.lastProgressAt = iso(-STALE_MS - 1000);
    const redis = makeRedis({ [RunKeys.state('run-complete')]: state });

    const snap = await readRunLiveness(redis, 'run-complete', { now: NOW, staleAfterMs: STALE_MS });
    expect(snap).toMatchObject({
      stateFound: true,
      isStale: true,
      terminalStatus: 'completed',
      completedAt: NOW,
    });
  });

  it('treats missing run-state as stale + not found', async () => {
    const redis = makeRedis();
    const snap = await readRunLiveness(redis, 'ghost', { now: NOW, staleAfterMs: STALE_MS });
    expect(snap).toEqual({ stateFound: false, isStale: true });
  });

  it('treats a corrupt state blob as stale', async () => {
    const redis = makeRedis({ [RunKeys.state('bad')]: '{not json' });
    const snap = await readRunLiveness(redis, 'bad', { now: NOW, staleAfterMs: STALE_MS });
    expect(snap).toEqual({ stateFound: true, isStale: true });
  });
});

// ---------------------------------------------------------------------------
// hasOwningLock
// ---------------------------------------------------------------------------

describe('hasOwningLock', () => {
  it('detects a base conversation lock', async () => {
    const redis = makeRedis({ [RunKeys.lock('conv-1')]: 'token' });
    expect(await hasOwningLock(redis, 'conv-1')).toBe(true);
  });

  it('detects an agent-scoped lock', async () => {
    const redis = makeRedis({ [RunKeys.lock('conv-1', 'agent-9')]: 'token' });
    expect(await hasOwningLock(redis, 'conv-1')).toBe(true);
  });

  it('returns false when no lock exists', async () => {
    const redis = makeRedis({ [RunKeys.lock('other-conv')]: 'token' });
    expect(await hasOwningLock(redis, 'conv-1')).toBe(false);
  });

  it('does not over-match a different conversation with a shared prefix', async () => {
    // conv-1 must NOT be considered locked just because conv-12 is locked.
    const redis = makeRedis({ [RunKeys.lock('conv-12')]: 'token' });
    expect(await hasOwningLock(redis, 'conv-1')).toBe(false);
  });

  it('fails SAFE (reports present) when Redis errors', async () => {
    const redis = makeRedis();
    (redis.exists as any) = vi.fn(async () => {
      throw new Error('redis down');
    });
    expect(await hasOwningLock(redis, 'conv-1')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildTerminalSet
// ---------------------------------------------------------------------------

describe('buildTerminalSet', () => {
  it('omits the error field for runEvents (schema has none) and stamps updatedAt', () => {
    const set = buildTerminalSet('runEvents', 'interrupted', 'reason', NOW);
    expect(set).toEqual({ status: 'interrupted', completedAt: NOW, updatedAt: NOW });
  });

  it('records the reason on automationruns/generations', () => {
    expect(buildTerminalSet('automationruns', 'interrupted', 'reason', NOW)).toEqual({
      status: 'interrupted',
      completedAt: NOW,
      error: 'reason',
    });
  });
});

// ---------------------------------------------------------------------------
// markRunTerminal
// ---------------------------------------------------------------------------

describe('markRunTerminal', () => {
  it('flips durable stores with a status guard and cleans Redis run keys (CAS pointer, lock preserved)', async () => {
    const state = createInitialRunState({
      runId: 'run-x',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-x',
    });
    const redis = makeRedis({
      [RunKeys.state('run-x')]: state,
      [RunKeys.shared('run-x')]: '{}',
      [RunKeys.autoState('run-x')]: '{}',
      [RunKeys.conversationRun('conv-x')]: 'run-x',
      [RunKeys.lock('conv-x')]: 'token',
    });
    const db = makeDb({
      runEvents: [{ runId: 'run-x', status: 'running' }],
      automationruns: [{ runId: 'run-x', status: 'running' }],
    });

    const res = await markRunTerminal({ redis, db, runId: 'run-x', reason: 'orphan', now: NOW });

    expect(res.durableModified).toBe(2);
    expect(res.redisCleaned).toBe(true);
    // durable docs flipped
    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
    expect(db.state.automationruns.docs[0].status).toBe('interrupted');
    // status guard present on the update filter
    expect(db.state.runEvents.updateManyCalls[0].filter).toEqual({
      runId: 'run-x',
      status: { $in: ['pending', 'queued', 'running'] },
    });
    // Redis: run-state rewritten terminal, runId-keyed scratch deleted.
    const terminal = JSON.parse(redis.store.get(RunKeys.state('run-x'))!);
    expect(terminal.status).toBe('interrupted');
    expect(redis.store.has(RunKeys.shared('run-x'))).toBe(false);
    expect(redis.store.has(RunKeys.autoState('run-x'))).toBe(false);
    // conversationRun pointer still names this run → compare-and-deleted.
    expect(redis.store.has(RunKeys.conversationRun('conv-x'))).toBe(false);
    // The execution lock carries a per-acquisition token, not a runId, so the
    // reaper NEVER blind-deletes it (ownership-safe — see the TOCTOU regression
    // test below). It is left to its token-owner / TTL.
    expect(redis.store.get(RunKeys.lock('conv-x'))).toBe('token');
  });

  it('reads conversationId from run-state when not supplied (CAS-clears the pointer)', async () => {
    const state = createInitialRunState({
      runId: 'run-y',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-y',
    });
    const redis = makeRedis({
      [RunKeys.state('run-y')]: state,
      [RunKeys.conversationRun('conv-y')]: 'run-y',
    });
    const db = makeDb({ runEvents: [{ runId: 'run-y', status: 'running' }] });

    // No conversationId passed — it must be derived from the run-state to build
    // the pointer key, then compare-and-deleted because it still names run-y.
    await markRunTerminal({ redis, db, runId: 'run-y', reason: 'orphan', now: NOW });
    expect(redis.store.has(RunKeys.conversationRun('conv-y'))).toBe(false);
  });

  it('leaves a conversation pointer that a fresh run already re-owns (CAS mismatch)', async () => {
    const state = createInitialRunState({
      runId: 'orphan-z',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-z',
    });
    const redis = makeRedis({
      [RunKeys.state('orphan-z')]: state,
      // The pointer has ALREADY been taken over by a fresh run (fresh-z).
      [RunKeys.conversationRun('conv-z')]: 'fresh-z',
      [RunKeys.lock('conv-z')]: 'fresh-token',
    });
    const db = makeDb({ runEvents: [{ runId: 'orphan-z', status: 'running' }] });

    await markRunTerminal({ redis, db, runId: 'orphan-z', reason: 'orphan', now: NOW });

    // Reaping the orphan must NOT touch the fresh run's pointer or lock.
    expect(redis.store.get(RunKeys.conversationRun('conv-z'))).toBe('fresh-z');
    expect(redis.store.get(RunKeys.lock('conv-z'))).toBe('fresh-token');
  });

  it('never overwrites an already-completed cached state while a stale reap races finalization', async () => {
    const state = createInitialRunState({
      runId: 'run-finished',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
    });
    state.status = 'completed';
    state.completedAt = NOW.getTime();
    const redis = makeRedis({ [RunKeys.state('run-finished')]: state });
    const db = makeDb({ runEvents: [{ runId: 'run-finished', status: 'completed' }] });

    await markRunTerminal({ redis, db, runId: 'run-finished', reason: 'stale reap', now: NOW });

    expect(db.state.runEvents.docs[0].status).toBe('completed');
    const cached = JSON.parse(redis.store.get(RunKeys.state('run-finished'))!);
    expect(cached.status).toBe('completed');
    expect(cached.error).toBeUndefined();
  });

  it('atomically spares completion that lands between the reaper read and terminal write', async () => {
    const running = createInitialRunState({
      runId: 'run-finish-race',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
    });
    const completed = { ...running, status: 'completed' as const, completedAt: NOW.getTime() };
    const stateKey = RunKeys.state('run-finish-race');
    const redis = makeRedis({ [stateKey]: running });
    const db = makeDb({ runEvents: [{ runId: 'run-finish-race', status: 'running' }] });

    // Simulate the publisher committing completion after markRunTerminal's GET
    // but before its Lua compare-and-set executes.
    vi.mocked(redis.eval).mockImplementationOnce(async () => {
      redis.store.set(stateKey, JSON.stringify(completed));
      return JSON.stringify(completed);
    });

    await markRunTerminal({ redis, db, runId: 'run-finish-race', reason: 'stale reap', now: NOW });

    expect(db.state.runEvents.docs[0].status).toBe('completed');
    const cached = JSON.parse(redis.store.get(stateKey)!);
    expect(cached.status).toBe('completed');
    expect(cached.error).toBeUndefined();
  });

  it('does not make Redis decode the state again once the run has its verdict', async () => {
    const redis = finishedRun('run-decided');
    const db = makeDb({ runEvents: [{ runId: 'run-decided', status: 'running' }] });

    await markRunTerminal({ redis, db, runId: 'run-decided', reason: 'reconcile', now: NOW });

    expect(claims(redis)).toBe(0);
    expect(db.state.runEvents.docs[0].status).toBe('completed');
    // The verdict stays available until every durable store has it.
    expect(redis.expire).toHaveBeenCalledWith(RunKeys.state('run-decided'), RunConfig.STATE_TTL_SECONDS);
  });

  it('gives up the last stored event when the record is too full for the verdict', async () => {
    const redis = finishedRun('run-full');
    const db = gateUpdates(
      makeDb({ runEvents: [{ runId: 'run-full', status: 'running' }] }),
      'runEvents',
      (update) => { if (!update.$pop) throw tooLarge(); },
    );

    const res = await markRunTerminal({ redis, db, runId: 'run-full', reason: 'reconcile', now: NOW });

    expect(res).toMatchObject({ durableModified: 1, durableFailed: false });
    expect(db.state.runEvents.docs[0].status).toBe('completed');
    expect(db.state.runEvents.updateManyCalls.at(-1)!.update).toMatchObject({
      $pop: { events: 1 },
      $inc: { droppedEvents: 1 },
    });
  });

  it('keeps every stored event when the write fails for any other reason', async () => {
    const redis = finishedRun('run-other');
    const updates: any[] = [];
    const db = gateUpdates(
      makeDb({ runEvents: [{ runId: 'run-other', status: 'running' }] }),
      'runEvents',
      (update) => { updates.push(update); throw new Error('not primary'); },
    );

    const res = await markRunTerminal({ redis, db, runId: 'run-other', reason: 'reconcile', now: NOW });

    expect(res).toMatchObject({ durableModified: 0, durableFailed: true });
    expect(updates).toHaveLength(1);
    expect(updates[0].$pop).toBeUndefined();
  });

  it('fails safe without durable writes when the atomic terminal claim fails', async () => {
    const state = createInitialRunState({
      runId: 'run-claim-failed',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
    });
    state.status = 'running';
    const stateKey = RunKeys.state('run-claim-failed');
    const redis = makeRedis({ [stateKey]: state });
    vi.mocked(redis.eval).mockRejectedValueOnce(new Error('redis unavailable'));
    const db = makeDb({ runEvents: [{ runId: 'run-claim-failed', status: 'running' }] });

    const result = await markRunTerminal({
      redis,
      db,
      runId: 'run-claim-failed',
      reason: 'stale reap',
      now: NOW,
    });

    expect(result).toMatchObject({ durableModified: 0, redisCleaned: false });
    expect(db.state.runEvents.docs[0].status).toBe('running');
    expect(JSON.parse(redis.store.get(stateKey)!).status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// releaseConversationPointerIfOwner (atomic compare-and-delete)
// ---------------------------------------------------------------------------

describe('releaseConversationPointerIfOwner', () => {
  it('deletes the pointer only while it still names the run', async () => {
    const redis = makeRedis({ [RunKeys.conversationRun('c')]: 'run-a' });
    expect(await releaseConversationPointerIfOwner(redis, 'c', 'run-a')).toBe(true);
    expect(redis.store.has(RunKeys.conversationRun('c'))).toBe(false);
  });

  it('no-ops (does not delete) when a different run owns the pointer', async () => {
    const redis = makeRedis({ [RunKeys.conversationRun('c')]: 'run-b' });
    expect(await releaseConversationPointerIfOwner(redis, 'c', 'run-a')).toBe(false);
    expect(redis.store.get(RunKeys.conversationRun('c'))).toBe('run-b');
  });

  it('fails SAFE (reports false, deletes nothing) when Redis eval errors', async () => {
    const redis = makeRedis({ [RunKeys.conversationRun('c')]: 'run-a' });
    (redis.eval as any) = vi.fn(async () => {
      throw new Error('redis down');
    });
    expect(await releaseConversationPointerIfOwner(redis, 'c', 'run-a')).toBe(false);
    expect(redis.store.get(RunKeys.conversationRun('c'))).toBe('run-a');
  });
});

// ---------------------------------------------------------------------------
// reapOrphanedRuns — the sweep
// ---------------------------------------------------------------------------

describe('reapOrphanedRuns', () => {
  it('reconciles a cached completed state instead of reaping it after archive delivery lag', async () => {
    const state = createInitialRunState({
      runId: 'complete-lag',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
    });
    state.status = 'completed';
    state.completedAt = NOW.getTime();
    state.lastProgressAt = iso(-STALE_MS - 5000);
    const redis = makeRedis({ [RunKeys.state('complete-lag')]: state });
    const db = makeDb({
      runEvents: [{ runId: 'complete-lag', status: 'running', startedAt: date(-3_600_000) }],
      automationruns: [{ runId: 'complete-lag', status: 'running', startedAt: date(-3_600_000) }],
      generations: [{ runId: 'complete-lag', status: 'running', startedAt: date(-3_600_000) }],
    });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });

    expect(res.reaped).toBe(0);
    expect(res.reconciled).toBe(1);
    expect(db.state.runEvents.docs[0].status).toBe('completed');
    expect(db.state.automationruns.docs[0].status).toBe('completed');
    expect(db.state.generations.docs[0].status).toBe('completed');
    expect(JSON.parse(redis.store.get(RunKeys.state('complete-lag'))!).status).toBe('completed');
  });

  it('reaps a backlog orphan whose Redis state has TTL-expired (missing)', async () => {
    const redis = makeRedis(); // no run-state at all
    const db = makeDb({ runEvents: [{ runId: 'old-1', status: 'running', startedAt: date(-3_600_000) }] });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });
    expect(res.reaped).toBe(1);
    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
  });

  it('reaps a recently-dead orphan (stale heartbeat, no lock)', async () => {
    const state = createInitialRunState({
      runId: 'dead-1',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-dead',
    });
    state.lastProgressAt = iso(-STALE_MS - 5000);
    const redis = makeRedis({ [RunKeys.state('dead-1')]: state }); // NO lock key
    const db = makeDb({ runEvents: [{ runId: 'dead-1', status: 'running', startedAt: date(-600_000) }] });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });
    expect(res.reaped).toBe(1);
    expect(res.details[0]).toMatchObject({ runId: 'dead-1' });
  });

  it('keeps an orphan for retry when its atomic terminal claim fails', async () => {
    const redis = makeRedis(); // missing state makes this an orphan candidate
    vi.mocked(redis.eval).mockRejectedValueOnce(new Error('redis unavailable'));
    const db = makeDb({
      runEvents: [{ runId: 'retry-claim', status: 'running', startedAt: date(-3_600_000) }],
    });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });

    expect(res).toMatchObject({ reaped: 0, kept: 1, details: [] });
    expect(db.state.runEvents.docs[0].status).toBe('running');
    expect(redis.store.has(RunKeys.state('retry-claim'))).toBe(false);
  });

  it('NEVER reaps a live actively-progressing run (fresh heartbeat)', async () => {
    const state = createInitialRunState({
      runId: 'live-1',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-live',
    });
    state.lastProgressAt = iso(-5000); // 5s ago — actively progressing
    const redis = makeRedis({ [RunKeys.state('live-1')]: state });
    // startedAt is old (long-running), so it passes the age gate and is a candidate.
    const db = makeDb({ runEvents: [{ runId: 'live-1', status: 'running', startedAt: date(-7_200_000) }] });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });
    expect(res.reaped).toBe(0);
    expect(res.kept).toBe(1);
    expect(db.state.runEvents.docs[0].status).toBe('running');
  });

  it('NEVER reaps a live-but-idle run whose owning process still holds the lock', async () => {
    const state = createInitialRunState({
      runId: 'idle-1',
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: 'conv-idle',
    });
    state.lastProgressAt = iso(-STALE_MS - 5000); // stale heartbeat...
    const redis = makeRedis({
      [RunKeys.state('idle-1')]: state,
      [RunKeys.lock('conv-idle')]: 'token', // ...but owning process alive (lock held)
    });
    const db = makeDb({ runEvents: [{ runId: 'idle-1', status: 'running', startedAt: date(-1_800_000) }] });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });
    expect(res.reaped).toBe(0);
    expect(res.kept).toBe(1);
    expect(db.state.runEvents.docs[0].status).toBe('running');
  });

  it('applies the age gate: young runs are never candidates', async () => {
    const redis = makeRedis();
    const db = makeDb({ runEvents: [{ runId: 'young-1', status: 'running', startedAt: date(-1000) }] });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });
    // The find filter must gate on startedAt < (now - staleMs); the young doc
    // does not match, so nothing is scanned or reaped.
    expect(res.scanned).toBe(0);
    expect(res.reaped).toBe(0);
    const findFilter = db.state.runEvents.findCalls[0].filter as any;
    expect(findFilter.status).toBe('running');
    expect(findFilter.startedAt.$lt.getTime()).toBe(NOW.getTime() - STALE_MS);
  });

  it('dedupes a runId that appears in multiple collections', async () => {
    const redis = makeRedis(); // missing state → orphan
    const db = makeDb({
      runEvents: [{ runId: 'dup-1', status: 'running', startedAt: date(-3_600_000) }],
      automationruns: [{ runId: 'dup-1', status: 'running', startedAt: date(-3_600_000) }],
    });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });
    expect(res.scanned).toBe(1); // deduped
    expect(res.reaped).toBe(1);
    // both collections still flipped by markRunTerminal
    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
    expect(db.state.automationruns.docs[0].status).toBe('interrupted');
  });

  // ------------------------------------------------------------------------
  // TOCTOU regression: a fresh run wins the SAME conversation in the window
  // between the reaper deciding to reap and the reaper cleaning up. The stale
  // reaper pass must NOT wipe the live run's lock/pointer (which would free the
  // conversation mutex and let a third run execute concurrently). Reproduces the
  // PR #276 review block; fails against the pre-fix blind-delete cleanup.
  // ------------------------------------------------------------------------
  it('does not clobber a fresh acquirer that wins the conversation between the check and the cleanup', async () => {
    const conv = 'conv-race';
    const orphanId = 'orphan-old';
    const freshId = 'fresh-new';
    const freshToken = '1752-fresh-token';

    // Orphan: durable running with an old startedAt (passes the age gate), a
    // Redis run-state whose heartbeat is stale, NO lock (its lock expired), and
    // a lingering conversation pointer still naming itself (the engine crashed
    // before clearing it) — a genuine, reapable engine-restart orphan.
    const orphanState = createInitialRunState({
      runId: orphanId,
      userId: 'u',
      graphId: 'g',
      graphName: 'G',
      input: {},
      conversationId: conv,
    });
    orphanState.lastProgressAt = iso(-STALE_MS - 10_000);
    const redis = makeRedis({
      [RunKeys.state(orphanId)]: orphanState,
      [RunKeys.conversationRun(conv)]: orphanId,
      // NO lock key → the orphan holds no live lock and is reapable.
    });
    const db = makeDb({
      runEvents: [{ runId: orphanId, status: 'running', startedAt: date(-3_600_000), conversationId: conv }],
    });

    // Interleave the race deterministically: right AFTER the reaper decides to
    // reap (liveness read via get + hasOwningLock) and atomically claims the
    // orphan's terminal run-state, a fresh run acquires the same conversation —
    // it holds a live lock and repoints the conversation at itself. The reaper's
    // shared-key cleanup runs immediately after, modeling "fresh acquirer wins
    // between the check and the delete."
    const realEval = redis.eval as any;
    let acquired = false;
    (redis.eval as any) = vi.fn(async (...args: any[]) => {
      const out = await realEval(...args);
      if (!acquired && String(args[0]).includes('cjson.decode')) {
        acquired = true;
        redis.store.set(RunKeys.lock(conv), freshToken); // fresh run's live lock
        redis.store.set(RunKeys.conversationRun(conv), freshId); // fresh run repoints
      }
      return out;
    });

    const res = await reapOrphanedRuns({ redis, db, now: NOW, staleAfterMs: STALE_MS });

    // The orphan's own durable record is still correctly reaped...
    expect(res.reaped).toBe(1);
    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
    // ...but the FRESH acquirer's live lock and pointer MUST survive the stale
    // reaper pass. Pre-fix (blind del of pointer + lock) both were wiped here.
    expect(redis.store.get(RunKeys.lock(conv))).toBe(freshToken);
    expect(redis.store.get(RunKeys.conversationRun(conv))).toBe(freshId);
  });
});

// ---------------------------------------------------------------------------
// markInFlightRunsInterrupted (SIGTERM path)
// ---------------------------------------------------------------------------

describe('markInFlightRunsInterrupted', () => {
  it('publishes run_interrupted then marks durable stores for each entry', async () => {
    const redis = makeRedis();
    const db = makeDb({ runEvents: [{ runId: 'a', status: 'running' }, { runId: 'b', status: 'running' }] });
    const interruptA = vi.fn(async () => {});
    const interruptB = vi.fn(async () => {});

    const marked = await markInFlightRunsInterrupted({
      redis,
      db,
      reason: 'engine shutdown',
      now: NOW,
      entries: [
        { runId: 'a', publisher: { interrupt: interruptA } },
        { runId: 'b', publisher: { interrupt: interruptB } },
      ],
    });

    expect(marked).toBe(2);
    expect(interruptA).toHaveBeenCalledWith('engine shutdown');
    expect(interruptB).toHaveBeenCalledWith('engine shutdown');
    expect(db.state.runEvents.docs.every((d) => d.status === 'interrupted')).toBe(true);
  });

  it('continues past an entry whose publisher.interrupt throws', async () => {
    const redis = makeRedis();
    const db = makeDb({ runEvents: [{ runId: 'a', status: 'running' }, { runId: 'b', status: 'running' }] });
    const marked = await markInFlightRunsInterrupted({
      redis,
      db,
      reason: 'r',
      now: NOW,
      entries: [
        { runId: 'a', publisher: { interrupt: vi.fn(async () => { throw new Error('boom'); }) } },
        { runId: 'b' },
      ],
    });
    // Both still marked terminal in the durable store despite the throw.
    expect(marked).toBe(2);
    expect(db.state.runEvents.docs.every((d) => d.status === 'interrupted')).toBe(true);
  });

  it('still succeeds when the db handle is null (durable marking skipped)', async () => {
    const redis = makeRedis();
    const interrupt = vi.fn(async () => {});
    const marked = await markInFlightRunsInterrupted({
      redis,
      db: null,
      reason: 'r',
      now: NOW,
      entries: [{ runId: 'a', publisher: { interrupt } }],
    });
    expect(marked).toBe(1);
    expect(interrupt).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// env thresholds
// ---------------------------------------------------------------------------

describe('threshold env parsing', () => {
  const saved = { stale: process.env.RUN_ORPHAN_STALE_MS, interval: process.env.RUN_ORPHAN_SWEEP_INTERVAL_MS };
  afterEach(() => {
    process.env.RUN_ORPHAN_STALE_MS = saved.stale;
    process.env.RUN_ORPHAN_SWEEP_INTERVAL_MS = saved.interval;
  });

  it('defaults to RunConfig values', () => {
    delete process.env.RUN_ORPHAN_STALE_MS;
    delete process.env.RUN_ORPHAN_SWEEP_INTERVAL_MS;
    expect(getOrphanStaleThresholdMs()).toBe(RunConfig.RUN_ORPHAN_STALE_MS);
    expect(getOrphanSweepIntervalMs()).toBe(RunConfig.RUN_ORPHAN_SWEEP_INTERVAL_MS);
  });

  it('honours positive env overrides and ignores invalid ones', () => {
    process.env.RUN_ORPHAN_STALE_MS = '90000';
    expect(getOrphanStaleThresholdMs()).toBe(90000);
    process.env.RUN_ORPHAN_STALE_MS = 'not-a-number';
    expect(getOrphanStaleThresholdMs()).toBe(RunConfig.RUN_ORPHAN_STALE_MS);
    process.env.RUN_ORPHAN_STALE_MS = '-5';
    expect(getOrphanStaleThresholdMs()).toBe(RunConfig.RUN_ORPHAN_STALE_MS);
  });
});

// ---------------------------------------------------------------------------
// OrphanReaper lifecycle
// ---------------------------------------------------------------------------

describe('OrphanReaper', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('startupReconcile ensures indexes and runs one sweep', async () => {
    const redis = makeRedis();
    const db = makeDb({ runEvents: [{ runId: 'o1', status: 'running', startedAt: date(-3_600_000) }] });
    const reaper = new OrphanReaper({
      redis,
      getDb: async () => db,
      staleAfterMs: STALE_MS,
      intervalMs: 60_000,
      now: () => NOW,
    });

    await reaper.startupReconcile();
    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
    expect(db.state.runEvents.createIndexCalls[0]).toEqual({ status: 1, startedAt: 1 });
  });

  it('start() schedules a periodic sweep; stop() clears it', async () => {
    const redis = makeRedis();
    let sweeps = 0;
    const db = makeDb({});
    const reaper = new OrphanReaper({
      redis,
      getDb: async () => {
        sweeps++;
        return db;
      },
      intervalMs: 1000,
      staleAfterMs: STALE_MS,
      now: () => NOW,
    });

    reaper.start();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweeps).toBeGreaterThanOrEqual(2);
    reaper.stop();
    const at = sweeps;
    await vi.advanceTimersByTimeAsync(3000);
    expect(sweeps).toBe(at); // no more sweeps after stop
  });

  it('waits longer each time a run cannot be marked, instead of reading its state every minute', async () => {
    const redis = finishedRun('refused');
    let refuse = true;
    const db = gateUpdates(
      makeDb({ runEvents: [{ runId: 'refused', status: 'running', startedAt: date(-3_600_000) }] }),
      'runEvents',
      () => { if (refuse) throw new Error('refused'); },
    );
    let minute = 0;
    const reaper = new OrphanReaper({
      redis,
      getDb: async () => db,
      staleAfterMs: STALE_MS,
      intervalMs: 60_000,
      now: () => date(minute * 60_000),
    });
    const triedAt: number[] = [];
    const sweepUntil = async (end: number) => {
      for (; minute <= end; minute++) {
        const before = vi.mocked(redis.get).mock.calls.length;
        await reaper.sweep('periodic');
        if (vi.mocked(redis.get).mock.calls.length > before) triedAt.push(minute);
      }
    };

    await sweepUntil(100);
    expect(triedAt).toEqual([0, 2, 6, 14, 30, 60, 90]);

    refuse = false;
    await sweepUntil(130);
    expect(triedAt.at(-1)).toBe(120);
    expect(db.state.runEvents.docs[0].status).toBe('completed');
  });

  it('still marks other runs on time while one is being put off', async () => {
    const redis = finishedRun('refused');
    const db = gateUpdates(
      makeDb({ automationruns: [{ runId: 'refused', status: 'running', startedAt: date(-3_600_000) }], runEvents: [] }),
      'automationruns',
      () => { throw new Error('refused'); },
    );
    let minute = 0;
    const reaper = new OrphanReaper({
      redis, getDb: async () => db, staleAfterMs: STALE_MS, intervalMs: 60_000, now: () => date(minute * 60_000),
    });

    await reaper.sweep('periodic');
    db.state.runEvents.docs.push({ runId: 'other', status: 'running', startedAt: date(-3_600_000) });
    minute = 1;
    await reaper.sweep('periodic');

    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
  });

  it('markShutdownInFlight resolves the db and marks the supplied runs', async () => {
    const redis = makeRedis();
    const db = makeDb({ runEvents: [{ runId: 'x', status: 'running' }] });
    const reaper = new OrphanReaper({ redis, getDb: async () => db, now: () => NOW });
    const interrupt = vi.fn(async () => {});
    const marked = await reaper.markShutdownInFlight([{ runId: 'x', publisher: { interrupt } }], 'shutdown');
    expect(marked).toBe(1);
    expect(interrupt).toHaveBeenCalledWith('shutdown');
    expect(db.state.runEvents.docs[0].status).toBe('interrupted');
  });
});
