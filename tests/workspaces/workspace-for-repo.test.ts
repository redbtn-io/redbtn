/**
 * workspace_for_repo: repository and branch matching on existing workspaces,
 * atomic binding of unused repo-less workspaces, refusal when a repo-less
 * workspace has already been used, and concurrent create race handling.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { MongoClient, Db } from 'mongodb';
import forRepo from '../../src/lib/tools/native/workspace-for-repo';
import { WorkspaceRepository } from '../../src/lib/workspaces/WorkspaceRepository';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const URI =
  process.env.MONGODB_TEST_URI ||
  process.env.WORKSPACE_TEST_MONGODB_URI ||
  'mongodb://127.0.0.1:27017';
const DB_NAME = `workspace_for_repo_test_${Date.now()}`;
let client: MongoClient | null = null;
let db: Db | null = null;
let mongoAvailable = false;
try {
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 1500, connectTimeoutMS: 1500 });
  await client.connect();
  await client.db(DB_NAME).command({ ping: 1 });
  db = client.db(DB_NAME);
  mongoAvailable = true;
} catch {
  await client?.close().catch(() => {});
  client = null;
}

afterAll(async () => {
  if (db) await db.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

const parse = (r: Any) => JSON.parse(r.content[0].text);
const ctx = (state: Any): Any => ({
  state,
  publisher: { user: state.userId ?? state.data?.userId, accountTier: state.data?.accountTier },
  runId: 'run-ws-repo-1',
  nodeId: 'n',
  toolId: 't',
  abortSignal: null,
});

describe('workspace_for_repo matching and concurrency', () => {
  it.skipIf(!mongoAvailable)('never returns or binds a multi-repository workspace under the requested name', async () => {
    const repo = new WorkspaceRepository(db!);
    const repos = [
      { url: 'https://github.com/a/app', branch: 'main', path: 'app' },
      { url: 'https://github.com/b/api', branch: 'main', path: 'api' },
    ];
    const ws = await repo.createWorkspace({ userId: 'u', name: 'github.com/a/app@main', config: { repos } });
    const result = await forRepo.handler({ repo: 'a/app' }, ctx({ userId: 'u', workspaceDb: db }));
    expect(parse(result).code).toBe('MISMATCH');
    expect((await repo.getWorkspace(ws.workspaceId))?.config.repos).toEqual(repos);
  });

  it.skipIf(!mongoAvailable)(
    'reuses an existing workspace when repo matches ignoring case and branch matches',
    async () => {
      const repo = new WorkspaceRepository(db as any);
      await repo.ensureIndexes();
      const state = { data: { userId: 'user-match', accountTier: 2 }, workspaceDb: db };

      const existing = await repo.createWorkspace({
        userId: 'user-match',
        name: 'my-tv-ws',
        config: { gitRepoUrl: 'https://github.com/RedBtn-IO/RedTV.git', gitBranch: 'beta' },
      });

      const res = await forRepo.handler(
        { repo: 'redbtn-io/redtv', branch: 'beta', name: 'my-tv-ws' },
        ctx(state),
      );
      expect(res.isError).toBeFalsy();
      expect(parse(res)).toEqual({
        workspaceId: existing.workspaceId,
        name: 'my-tv-ws',
        gitRepoUrl: 'https://github.com/RedBtn-IO/RedTV.git',
        gitBranch: 'beta',
        created: false,
      });

      // SSH URL with different casing also matches.
      const resSsh = await forRepo.handler(
        { repo: 'git@github.com:REDBTN-IO/redtv.git', branch: 'beta', name: 'my-tv-ws' },
        ctx(state),
      );
      expect(resSsh.isError).toBeFalsy();
      expect(parse(resSsh).workspaceId).toBe(existing.workspaceId);
    },
  );

  it.skipIf(!mongoAvailable)(
    'refuses with MISMATCH naming both when existing workspace belongs to another repo or branch',
    async () => {
      const repo = new WorkspaceRepository(db as any);
      await repo.ensureIndexes();
      const state = { data: { userId: 'user-mismatch', accountTier: 2 }, workspaceDb: db };

      await repo.createWorkspace({
        userId: 'user-mismatch',
        name: 'x',
        config: { gitRepoUrl: 'https://github.com/redbtn-io/redtv.git', gitBranch: 'beta' },
      });

      // Different repository (and branch).
      const diffRepo = await forRepo.handler(
        { repo: 'redbtn-io/rednote', branch: 'main', name: 'x' },
        ctx(state),
      );
      expect(diffRepo.isError).toBe(true);
      expect(parse(diffRepo)).toEqual({
        error: "The workspace 'x' belongs to redbtn-io/redtv (beta), not redbtn-io/rednote (main). Choose one of them.",
        code: 'MISMATCH',
      });

      // Same repository, different branch.
      const diffBranch = await forRepo.handler(
        { repo: 'redbtn-io/redtv', branch: 'main', name: 'x' },
        ctx(state),
      );
      expect(diffBranch.isError).toBe(true);
      expect(parse(diffBranch)).toEqual({
        error: "The workspace 'x' belongs to redbtn-io/redtv (beta), not redbtn-io/redtv (main). Choose one of them.",
        code: 'MISMATCH',
      });

      // Non-GitHub git URL is also refused as a mismatch.
      // Seed an old record directly. New writes reject non-GitHub URLs.
      await db!.collection('agentWorkspaces').insertOne({
        workspaceId: 'ws_legacy_gitlab',
        userId: 'user-mismatch',
        name: 'gitlab-ws',
        config: { gitRepoUrl: 'https://gitlab.com/acme/tool.git', gitBranch: 'main' },
      });
      const nonGh = await forRepo.handler(
        { repo: 'redbtn-io/rednote', branch: 'main', name: 'gitlab-ws' },
        ctx(state),
      );
      expect(nonGh.isError).toBe(true);
      expect(parse(nonGh).code).toBe('MISMATCH');
      expect(parse(nonGh).error).toContain('https://gitlab.com/acme/tool.git (main)');
      expect(parse(nonGh).error).toContain('redbtn-io/rednote (main)');
    },
  );

  it.skipIf(!mongoAvailable)(
    'atomically binds repository and branch on an unused repo-less workspace',
    async () => {
      const repo = new WorkspaceRepository(db as any);
      await repo.ensureIndexes();
      const state = { data: { userId: 'user-bind', accountTier: 2 }, workspaceDb: db };

      const name = 'github.com/redbtn-io/redbtn@beta';
      const emptyWs = await repo.createWorkspace({
        userId: 'user-bind',
        name,
        config: {},
      });
      expect(emptyWs.config.gitRepoUrl).toBeUndefined();
      expect(emptyWs.currentSnapshotId).toBeNull();
      expect(emptyWs.activeCheckouts).toEqual([]);

      const res = await forRepo.handler(
        { repo: 'redbtn-io/redbtn', branch: 'beta' },
        ctx(state),
      );
      expect(res.isError).toBeFalsy();
      expect(parse(res)).toEqual({
        workspaceId: emptyWs.workspaceId,
        name,
        gitRepoUrl: 'https://github.com/redbtn-io/redbtn.git',
        gitBranch: 'beta',
        created: false,
      });

      // Persisted in Mongo, and subsequent mismatch is refused.
      const stored = await repo.getWorkspace(emptyWs.workspaceId);
      expect(stored?.config.gitRepoUrl).toBe('https://github.com/redbtn-io/redbtn.git');
      expect(stored?.config.gitBranch).toBe('beta');
      expect(stored?.version).toBe(2);

      const conflict = await forRepo.handler(
        { repo: 'redbtn-io/other', branch: 'main', name },
        ctx(state),
      );
      expect(conflict.isError).toBe(true);
      expect(parse(conflict).code).toBe('MISMATCH');

      // Also works when gitRepoUrl and currentSnapshotId are completely omitted
      // (unset) on the Mongo document, as on older workspaces.
      const unsetName = 'github.com/redbtn-io/redtv@main';
      const unsetWs = await repo.createWorkspace({
        userId: 'user-bind',
        name: unsetName,
        config: {},
      });
      await db!.collection('agentWorkspaces').updateOne(
        { workspaceId: unsetWs.workspaceId },
        { $unset: { 'config.gitRepoUrl': '', currentSnapshotId: '' } },
      );
      const unsetRes = await forRepo.handler(
        { repo: 'redbtn-io/redtv', branch: 'main' },
        ctx(state),
      );
      expect(unsetRes.isError).toBeFalsy();
      expect(parse(unsetRes)).toEqual({
        workspaceId: unsetWs.workspaceId,
        name: unsetName,
        gitRepoUrl: 'https://github.com/redbtn-io/redtv.git',
        gitBranch: 'main',
        created: false,
      });
    },
  );

  it.skipIf(!mongoAvailable)(
    'refuses with MISMATCH when a repo-less workspace already has a snapshot or active checkout',
    async () => {
      const repo = new WorkspaceRepository(db as any);
      await repo.ensureIndexes();
      const state = { data: { userId: 'user-used', accountTier: 2 }, workspaceDb: db };

      // Case 1: has a snapshot.
      const withSnap = await repo.createWorkspace({
        userId: 'user-used',
        name: 'used-snap',
        config: {},
      });
      await db!.collection('agentWorkspaces').updateOne(
        { workspaceId: withSnap.workspaceId },
        { $set: { currentSnapshotId: 'snap_existing_1' } },
      );

      const snapRes = await forRepo.handler(
        { repo: 'redbtn-io/rednote', branch: 'main', name: 'used-snap' },
        ctx(state),
      );
      expect(snapRes.isError).toBe(true);
      expect(parse(snapRes).code).toBe('MISMATCH');
      expect(parse(snapRes).error).toContain("The workspace 'used-snap'");
      expect(parse(snapRes).error).toContain('redbtn-io/rednote (main)');
      expect((await repo.getWorkspace(withSnap.workspaceId))?.config.gitRepoUrl).toBeUndefined();

      // Case 2: has an active checkout.
      const withCheckout = await repo.createWorkspace({
        userId: 'user-used',
        name: 'used-checkout',
        config: {},
      });
      await repo.checkoutWorkspace({
        workspaceId: withCheckout.workspaceId,
        runId: 'run-live-1',
        workerId: 'w1',
      });

      const chkRes = await forRepo.handler(
        { repo: 'redbtn-io/rednote', branch: 'main', name: 'used-checkout' },
        ctx(state),
      );
      expect(chkRes.isError).toBe(true);
      expect(parse(chkRes).code).toBe('MISMATCH');
      expect(parse(chkRes).error).toContain("The workspace 'used-checkout'");
      expect(parse(chkRes).error).toContain('redbtn-io/rednote (main)');
      expect((await repo.getWorkspace(withCheckout.workspaceId))?.config.gitRepoUrl).toBeUndefined();
    },
  );

  it.skipIf(!mongoAvailable)(
    'serializes concurrent binds on an unused repo-less workspace atomically',
    async () => {
      const repo = new WorkspaceRepository(db as any);
      await repo.ensureIndexes();
      const state = { data: { userId: 'user-bind-race', accountTier: 2 }, workspaceDb: db };

      await repo.createWorkspace({
        userId: 'user-bind-race',
        name: 'shared-empty',
        config: {},
      });

      const [a, b] = await Promise.all([
        forRepo.handler({ repo: 'redbtn-io/redtv', branch: 'beta', name: 'shared-empty' }, ctx(state)),
        forRepo.handler({ repo: 'redbtn-io/rednote', branch: 'main', name: 'shared-empty' }, ctx(state)),
      ]);

      const okCount = [a, b].filter((r) => !r.isError).length;
      const mismatchCount = [a, b].filter((r) => r.isError && parse(r).code === 'MISMATCH').length;
      expect(okCount).toBe(1);
      expect(mismatchCount).toBe(1);
    },
  );

  it.skipIf(!mongoAvailable)(
    'handles concurrent creation race on the (userId, name) unique index',
    async () => {
      await new WorkspaceRepository(db as any).ensureIndexes();
      const state = { data: { userId: 'user-race', accountTier: 2 }, workspaceDb: db };
      const repoSlug = `acme/race-repo-${Date.now()}`;

      const results = await Promise.all([
        forRepo.handler({ repo: repoSlug, branch: 'beta' }, ctx(state)),
        forRepo.handler({ repo: repoSlug, branch: 'beta' }, ctx(state)),
        forRepo.handler({ repo: repoSlug, branch: 'beta' }, ctx(state)),
      ]);

      for (const r of results) expect(r.isError).toBeFalsy();
      const bodies = results.map(parse);
      const ids = new Set(bodies.map((b) => b.workspaceId));
      expect(ids.size).toBe(1);
      expect(bodies.filter((b) => b.created === true)).toHaveLength(1);
      expect(bodies.filter((b) => b.created === false)).toHaveLength(2);
    },
  );

  it('recovers deterministically on E11000 duplicate key and still rejects a conflicting winner', async () => {
    const winningDoc = {
      workspaceId: 'ws_win123',
      userId: 'u-race',
      name: 'shared-custom',
      config: { gitRepoUrl: 'https://github.com/redbtn-io/redtv.git', gitBranch: 'beta' },
      currentSnapshotId: null,
      activeCheckouts: [],
    };
    const makeFakeDb = () => {
      let findCalls = 0;
      return {
        collection: () => ({
          findOne: async () => {
            findCalls += 1;
            return findCalls === 1 ? null : winningDoc;
          },
          insertOne: async () => {
            const err: Any = new Error('E11000 duplicate key error collection: agentWorkspaces');
            err.code = 11000;
            throw err;
          },
        }),
      };
    };

    // Matching repo + branch gets the winning workspace.
    const sameRes = await forRepo.handler(
      { repo: 'REDBTN-IO/RedTV', branch: 'beta', name: 'shared-custom' },
      ctx({ data: { userId: 'u-race' }, workspaceDb: makeFakeDb() }),
    );
    expect(sameRes.isError).toBeFalsy();
    expect(parse(sameRes)).toEqual({
      workspaceId: 'ws_win123',
      name: 'shared-custom',
      gitRepoUrl: 'https://github.com/redbtn-io/redtv.git',
      gitBranch: 'beta',
      created: false,
    });

    // Conflicting repo gets MISMATCH rather than silently returning the winner.
    const diffRes = await forRepo.handler(
      { repo: 'redbtn-io/rednote', branch: 'main', name: 'shared-custom' },
      ctx({ data: { userId: 'u-race' }, workspaceDb: makeFakeDb() }),
    );
    expect(diffRes.isError).toBe(true);
    expect(parse(diffRes)).toEqual({
      error: "The workspace 'shared-custom' belongs to redbtn-io/redtv (beta), not redbtn-io/rednote (main). Choose one of them.",
      code: 'MISMATCH',
    });
  });

  it('re-reads and handles a race when bindRepositoryIfUnused returns null', async () => {
    let findCalls = 0;
    const initialEmpty = {
      workspaceId: 'ws_empty1',
      userId: 'u-bind',
      name: 'race-empty',
      config: {},
      currentSnapshotId: null,
      activeCheckouts: [],
    };
    const afterRaceRepo = {
      ...initialEmpty,
      config: { gitRepoUrl: 'https://github.com/redbtn-io/redtv.git', gitBranch: 'beta' },
    };
    const fakeDb = {
      collection: () => ({
        findOne: async () => {
          findCalls += 1;
          return findCalls === 1 ? initialEmpty : afterRaceRepo;
        },
        findOneAndUpdate: async () => null,
      }),
    };

    const res = await forRepo.handler(
      { repo: 'redbtn-io/rednote', branch: 'main', name: 'race-empty' },
      ctx({ data: { userId: 'u-bind' }, workspaceDb: fakeDb }),
    );
    expect(res.isError).toBe(true);
    expect(parse(res)).toEqual({
      error: "The workspace 'race-empty' belongs to redbtn-io/redtv (beta), not redbtn-io/rednote (main). Choose one of them.",
      code: 'MISMATCH',
    });
  });
});

it.skipIf(!mongoAvailable)('binds an unused workspace in shadow mode', async () => {
  const { runControlRegistry } = await import('../../src/lib/run/RunControlRegistry');
  const runId = 'run-shadow-bind';
  const userId = 'shadow';
  const ws = await new WorkspaceRepository(db!).createWorkspace({ userId, name: 'unused' });
  runControlRegistry.register(runId, 'test', { capabilityProfile: { name: 'empty', capabilities: [] } });
  const before = process.env.PERMISSIONS_SHADOW;
  process.env.PERMISSIONS_SHADOW = 'true';
  try {
    const out = await forRepo.handler({ repo: 'acme/app', name: ws.name }, ctx({ runId, userId, workspaceDb: db }));
    expect(parse(out).workspaceId).toBe(ws.workspaceId);
  } finally {
    if (before === undefined) delete process.env.PERMISSIONS_SHADOW;
    else process.env.PERMISSIONS_SHADOW = before;
    runControlRegistry.unregister(runId);
  }
});
