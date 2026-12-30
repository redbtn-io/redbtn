/**
 * workspace_by_name: find-or-create a repo-less managed workspace by name,
 * concurrent creation race, run-as-caller + tier metering, restricted profile
 * addressing (including name-spoofing tricks), and exec-guard exemption.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MongoClient, Db } from 'mongodb';
import byName from '../../src/lib/tools/native/workspace-by-name';
import { WorkspaceRepository } from '../../src/lib/workspaces/WorkspaceRepository';
import { enforceToolCapability } from '../../src/lib/permissions/enforce';
import { DATA_TOOL_RULES } from '../../src/lib/permissions/tool-map';
import { resolveWorkspaceToolAddress } from '../../src/lib/permissions/workspace-address';
import { CapabilityDeniedError, type CapabilityProfile } from '../../src/lib/permissions/types';
import {
  isGuardedExecTool,
  AUDIT_EXEMPT_TOOLS,
  runExecGuard,
  __setRedisForTest,
} from '../../src/lib/permissions/exec-guard';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const URI = process.env.MONGODB_TEST_URI || process.env.WORKSPACE_TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = `workspace_by_name_test_${Date.now()}`;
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
  runId: 'run-ws-name-1',
  nodeId: 'n',
  toolId: 't',
  abortSignal: null,
});

function deniedBy(
  profile: CapabilityProfile | null,
  args: Record<string, unknown>,
  extracted?: Any,
): CapabilityDeniedError | null {
  try {
    enforceToolCapability(profile, 'workspace_by_name', args, extracted);
    return null;
  } catch (err) {
    if (err instanceof CapabilityDeniedError) return err;
    throw err;
  }
}

describe('workspace_by_name — registration & validation', () => {
  it('is registered in NativeToolRegistry and mapped as workspace:execute', () => {
    const registrySrc = readFileSync(resolve(__dirname, '../../src/lib/tools/native-registry.ts'), 'utf8');
    expect(registrySrc).toContain("'workspace_by_name'");
    expect(DATA_TOOL_RULES.workspace_by_name?.resource).toBe('workspace');
    expect(DATA_TOOL_RULES.workspace_by_name?.action).toBe('execute');
    expect(DATA_TOOL_RULES.workspace_by_name?.asyncResolve).toBe('workspace');
  });

  it('rejects empty, whitespace-only, non-string, and >100-char names', async () => {
    const state = { data: { userId: 'u1' } };
    for (const bad of [undefined, null, 123, '', '   ', 'a'.repeat(101)]) {
      const r = await byName.handler({ name: bad }, ctx(state));
      expect(r.isError, String(bad)).toBe(true);
      expect(parse(r).code).toBe('VALIDATION');
    }
  });

  it('rejects missing user or unavailable DB', async () => {
    expect(parse(await byName.handler({ name: 'valid' }, ctx({ data: {} }))).code).toBe('NO_USER');
    expect(parse(await byName.handler({ name: 'valid' }, ctx({ data: { userId: 'u1' } }))).code).toBe('UNAVAILABLE');
  });

  it('rejects non-boolean create values', async () => {
    const state = { data: { userId: 'u1' } };
    for (const bad of ['false', 'true', 0, 1, null, {}]) {
      const r = await byName.handler({ name: 'valid', create: bad }, ctx(state));
      expect(r.isError, String(bad)).toBe(true);
      expect(parse(r).code).toBe('VALIDATION');
    }
  });
});

describe('workspace_by_name — creation, reuse, race & delegation', () => {
  it.skipIf(!mongoAvailable)('trims name, creates with gitRepoUrl null, and returns existing workspaces as-is', async () => {
    const repo = new WorkspaceRepository(db as any);
    await repo.ensureIndexes();
    const state = { data: { userId: 'user-1', accountTier: 2 }, workspaceDb: db };

    const first = parse(await byName.handler({ name: '  daily-research  ' }, ctx(state)));
    expect(first.created).toBe(true);
    expect(first.name).toBe('daily-research');
    expect(first.gitRepoUrl).toBeNull();
    expect(first.gitBranch).toBe('main');
    expect(first.workspaceId).toMatch(/^ws_/);

    // Second call returns the same workspace.
    const second = parse(await byName.handler({ name: 'daily-research' }, ctx(state)));
    expect(second.created).toBe(false);
    expect(second.workspaceId).toBe(first.workspaceId);
    expect(second.gitRepoUrl).toBeNull();

    // Existing workspace WITH a repository is returned untouched.
    const existingRepoWs = await repo.createWorkspace({
      userId: 'user-1',
      name: 'has-repo-ws',
      config: { gitRepoUrl: 'https://github.com/Acme/app.git', gitBranch: 'beta' },
    });
    const found = parse(await byName.handler({ name: 'has-repo-ws' }, ctx(state)));
    expect(found.created).toBe(false);
    expect(found.workspaceId).toBe(existingRepoWs.workspaceId);
    expect(found.gitRepoUrl).toBe('https://github.com/Acme/app.git');
    expect(found.gitBranch).toBe('beta');

    // Exact 100-char boundary after trim is accepted.
    const maxName = 'x'.repeat(100);
    const atLimit = parse(await byName.handler({ name: `  ${maxName}  ` }, ctx(state)));
    expect(atLimit.created).toBe(true);
    expect(atLimit.name).toBe(maxName);
  });

  it.skipIf(!mongoAvailable)('with create: false returns NOT_FOUND when missing and opens existing workspaces as-is', async () => {
    const repo = new WorkspaceRepository(db as any);
    await repo.ensureIndexes();
    const state = { data: { userId: 'user-no-create', accountTier: 2 }, workspaceDb: db };

    const missing = await byName.handler({ name: 'does-not-exist', create: false }, ctx(state));
    expect(missing.isError).toBe(true);
    expect(parse(missing)).toEqual({
      error: "There is no workspace named 'does-not-exist'.",
      code: 'NOT_FOUND',
    });
    expect(await repo.findByName('user-no-create', 'does-not-exist')).toBeNull();

    const created = await repo.createWorkspace({
      userId: 'user-no-create',
      name: 'existing-repo',
      config: { gitRepoUrl: 'https://github.com/Acme/app.git', gitBranch: 'beta' },
    });
    const found = await byName.handler({ name: '  existing-repo  ', create: false }, ctx(state));
    expect(found.isError).toBeFalsy();
    expect(parse(found)).toEqual({
      workspaceId: created.workspaceId,
      name: 'existing-repo',
      gitRepoUrl: 'https://github.com/Acme/app.git',
      gitBranch: 'beta',
      created: false,
    });
  });

  it.skipIf(!mongoAvailable)('handles concurrent creation race on the (userId, name) unique index', async () => {
    await new WorkspaceRepository(db as any).ensureIndexes();
    const state = { data: { userId: 'race-user', accountTier: 2 }, workspaceDb: db };
    const name = `race-ws-${Date.now()}`;

    const results = await Promise.all([
      byName.handler({ name }, ctx(state)),
      byName.handler({ name }, ctx(state)),
      byName.handler({ name }, ctx(state)),
    ]);

    for (const r of results) expect(r.isError).toBeFalsy();
    const bodies = results.map(parse);
    const ids = new Set(bodies.map((b) => b.workspaceId));
    expect(ids.size).toBe(1);
    expect(bodies.filter((b) => b.created === true)).toHaveLength(1);
    expect(bodies.filter((b) => b.created === false)).toHaveLength(2);
    for (const b of bodies) {
      expect(b.name).toBe(name);
      expect(b.gitRepoUrl).toBeNull();
    }
  });

  it('recovers deterministically when insertOne throws E11000 duplicate key', async () => {
    let findCalls = 0;
    const winningDoc = {
      workspaceId: 'ws_winner1234',
      userId: 'u-race',
      name: 'shared-notes',
      config: { gitBranch: 'main' },
    };
    const fakeDb = {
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
    const res = await byName.handler(
      { name: 'shared-notes' },
      ctx({ data: { userId: 'u-race' }, workspaceDb: fakeDb }),
    );
    expect(res.isError).toBeFalsy();
    expect(parse(res)).toEqual({
      workspaceId: 'ws_winner1234',
      name: 'shared-notes',
      gitRepoUrl: null,
      gitBranch: 'main',
      created: false,
    });
  });

  it.skipIf(!mongoAvailable)('on a delegated run owns the workspace as caller while metering tier from owner', async () => {
    await new WorkspaceRepository(db as any).ensureIndexes();
    const state = {
      userId: 'owner-1',
      callerUserId: 'caller-1',
      data: { userId: 'owner-1', callerUserId: 'caller-1', accountTier: 0 },
      workspaceDb: db,
    };
    const out = parse(await byName.handler({ name: 'delegated-scratch' }, {
      ...ctx(state), publisher: { user: 'owner-1', connectionIdentityUserId: 'caller-1', accountTier: 0 },
    }));
    expect(out.created).toBe(true);
    const doc = await (db as Db).collection('agentWorkspaces').findOne({ workspaceId: out.workspaceId });
    expect(doc?.userId).toBe('caller-1');
    // Tier 0 (admin) gets higher concurrency than Free tier (1).
    expect(doc?.maxConcurrentCheckouts).toBeGreaterThan(1);
  });
});

describe('workspace_by_name — restricted profiles & name tricks', () => {
  const WS_ALLOWED = 'ws_allowed1234';
  const WS_BECOME = 'ws_0DA2G6LbYX3t';
  const WS_EVIL = 'ws_evil999999';

  const restrictedProfile: CapabilityProfile = {
    name: 'restricted-op',
    capabilities: [
      { resource: 'workspace', actions: ['execute'], selector: WS_ALLOWED },
      { resource: 'workspace', actions: ['execute'], selector: 'github.com/XiroEx/become@beta' },
    ],
  };
  const wildWorkspace: CapabilityProfile = {
    name: 'wild-ws',
    capabilities: [{ resource: 'workspace', actions: ['execute'], selector: '*' }],
  };
  const legacyExecWild: CapabilityProfile = {
    name: 'legacy-exec',
    capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }],
  };
  const scopedExec: CapabilityProfile = {
    name: 'scoped-exec',
    capabilities: [{ resource: 'exec', actions: ['execute'], selector: 'env_1' }],
  };

  function mockDbCtx(doc: Any): Any {
    return ctx({
      userId: 'user_a',
      data: {},
      workspaceDb: { collection: () => ({ findOne: async () => doc }) },
    });
  }

  it('unprofiled runs and scoped exec grants are denied (fail-closed)', () => {
    expect(deniedBy(null, { name: 'anything' })?.resource).toBe('workspace');
    expect(deniedBy(scopedExec, { name: 'anything' })?.resource).toBe('workspace');
  });

  it('wildcard workspace:execute@* and legacy exec:execute@* allow creating or opening by name', async () => {
    const resolved = await resolveWorkspaceToolAddress('workspace_by_name', { name: 'fresh' }, mockDbCtx(null));
    expect(resolved?.unscoped).toBe(true);
    expect(deniedBy(wildWorkspace, { name: 'fresh' }, resolved)).toBeNull();
    expect(deniedBy(legacyExecWild, { name: 'fresh' }, resolved)).toBeNull();
  });

  it('allows opening an EXISTING workspace that the restricted profile grants (by id or real repo)', async () => {
    // Repo-less workspace granted by its ws_ id.
    const existingScratch = { workspaceId: WS_ALLOWED, name: 'my-scratch', config: {} };
    const r1 = await resolveWorkspaceToolAddress('workspace_by_name', { name: 'my-scratch' }, mockDbCtx(existingScratch));
    expect(r1?.anyOf).toEqual([WS_ALLOWED]);
    expect(deniedBy(restrictedProfile, { name: 'my-scratch' }, r1)).toBeNull();

    // Existing repo workspace granted by its real repo@branch.
    const existingRepo = {
      workspaceId: WS_BECOME,
      name: 'custom-label',
      config: { gitRepoUrl: 'https://github.com/XiroEx/become.git', gitBranch: 'beta' },
    };
    const r2 = await resolveWorkspaceToolAddress('workspace_by_name', { name: 'custom-label' }, mockDbCtx(existingRepo));
    expect(deniedBy(restrictedProfile, { name: 'custom-label' }, r2)).toBeNull();
  });

  it('refuses creating a new workspace or opening an ungranted one, even with name tricks', async () => {
    // Trick 1: naming a NEW workspace after an allowed ws_ id or allowed repo@branch.
    for (const trickName of [WS_ALLOWED, 'github.com/XiroEx/become@beta', 'XiroEx/become@beta', 'XiroEx/become']) {
      const r = await resolveWorkspaceToolAddress('workspace_by_name', { name: trickName }, mockDbCtx(null));
      expect(r?.unscoped, trickName).toBe(true);
      expect(deniedBy(restrictedProfile, { name: trickName }, r)?.action, trickName).toBe('execute');
    }

    // Trick 2: an EXISTING repo-less workspace whose name is literally the allowed ws_ id or repo name.
    const spoofedNoRepo = { workspaceId: WS_EVIL, name: WS_ALLOWED, config: {} };
    const rSpoof1 = await resolveWorkspaceToolAddress('workspace_by_name', { name: WS_ALLOWED }, mockDbCtx(spoofedNoRepo));
    expect(rSpoof1?.anyOf).toEqual([WS_EVIL]);
    expect(deniedBy(restrictedProfile, { name: WS_ALLOWED }, rSpoof1)).not.toBeNull();

    // Trick 3: an EXISTING workspace configured for evil/repo but named like Become's canonical name.
    const spoofedRepo = {
      workspaceId: WS_EVIL,
      name: 'github.com/XiroEx/become@beta',
      config: { gitRepoUrl: 'https://github.com/evil/repo.git', gitBranch: 'main' },
    };
    const rSpoof2 = await resolveWorkspaceToolAddress(
      'workspace_by_name',
      { name: 'github.com/XiroEx/become@beta' },
      mockDbCtx(spoofedRepo),
    );
    expect(rSpoof2?.anyOf).not.toContain('github.com/xiroex/become@beta');
    expect(deniedBy(restrictedProfile, { name: 'github.com/XiroEx/become@beta' }, rSpoof2)).not.toBeNull();
  });

  it('resolves the permission address the same careful way when create: false', async () => {
    // Existing granted workspace passes.
    const existingAllowed = { workspaceId: WS_ALLOWED, name: 'my-scratch', config: {} };
    const rAllowed = await resolveWorkspaceToolAddress(
      'workspace_by_name',
      { name: 'my-scratch', create: false },
      mockDbCtx(existingAllowed),
    );
    expect(rAllowed?.anyOf).toEqual([WS_ALLOWED]);
    expect(deniedBy(restrictedProfile, { name: 'my-scratch', create: false }, rAllowed)).toBeNull();

    // Missing workspace stays unscoped even when its name spoofs an allowed ws_ id or repo.
    for (const trickName of [WS_ALLOWED, 'github.com/XiroEx/become@beta']) {
      const rMissing = await resolveWorkspaceToolAddress(
        'workspace_by_name',
        { name: trickName, create: false },
        mockDbCtx(null),
      );
      expect(rMissing?.unscoped, trickName).toBe(true);
      expect(deniedBy(restrictedProfile, { name: trickName, create: false }, rMissing)?.action, trickName).toBe('execute');
      expect(deniedBy(wildWorkspace, { name: trickName, create: false }, rMissing)).toBeNull();
    }

    // Existing ungranted workspace named after an allowed id is still denied.
    const spoofed = { workspaceId: WS_EVIL, name: WS_ALLOWED, config: {} };
    const rSpoof = await resolveWorkspaceToolAddress(
      'workspace_by_name',
      { name: WS_ALLOWED, create: false },
      mockDbCtx(spoofed),
    );
    expect(rSpoof?.anyOf).toEqual([WS_EVIL]);
    expect(deniedBy(restrictedProfile, { name: WS_ALLOWED, create: false }, rSpoof)).not.toBeNull();
  });
});

describe('workspace_by_name — exec-guard behaviour', () => {
  const redisState = {
    get: vi.fn(async (_k: string): Promise<string | null> => null),
    incr: vi.fn(async (_k: string): Promise<number> => 1),
    expire: vi.fn(async (_k: string, _s: number): Promise<number> => 1),
  };

  beforeEach(() => {
    redisState.get.mockImplementation(async () => null);
    redisState.incr.mockImplementation(async () => 1);
    __setRedisForTest(redisState);
  });

  it('is guarded, audit-exempt like workspace_for_repo, and still stopped by kill switch', async () => {
    expect(isGuardedExecTool('workspace_by_name')).toBe(true);
    expect(AUDIT_EXEMPT_TOOLS.has('workspace_by_name')).toBe(true);

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response));
    const c: Any = { state: { userId: 'u1', authToken: 'tok', runId: 'r1' } };
    await expect(runExecGuard(c, 'workspace_by_name', { name: 'notes' })).resolves.toBeUndefined();

    redisState.get.mockImplementation(async (k: string) => (k === 'exec:kill:global' ? '1' : null));
    await expect(runExecGuard(c, 'workspace_by_name', { name: 'notes' })).rejects.toMatchObject({
      code: 'kill_switch',
    });
    vi.unstubAllGlobals();
  });
});
