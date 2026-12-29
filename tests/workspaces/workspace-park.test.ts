/**
 * The hot tier: the container that survives its checkout.
 *
 * A warm volume still cost every run a container start plus the runner's
 * registration with the hub. With `config.hotIdleSeconds` the release asks the
 * node to PARK the runner instead of destroying it, the workspace remembers
 * where it is, and the next acquire on that node adopts it — inheriting the
 * install id its environment is registered under, so there is nothing to wait
 * for.
 *
 * Real MongoDB (see workspace-repository.test.ts for why), queue and gateway
 * injected, so nothing here needs Redis or a docker socket.
 */
import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { MongoClient, Db } from 'mongodb';
import {
  acquireWorkspace,
  WorkspaceRepository,
  MAX_HOT_IDLE_SECONDS,
  hotIdleSeconds,
  workspaceNodeQueue,
  WorkspaceSpawnError,
  type LifecycleQueue,
} from '../../src/lib/workspaces';

const URI = process.env.WORKSPACE_TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = `workspace_park_test_${Date.now()}`;

let client: MongoClient | null = null;
let db: Db | null = null;
let available = false;
try {
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 1500, connectTimeoutMS: 1500 });
  await client.connect();
  await client.db(DB_NAME).command({ ping: 1 });
  db = client.db(DB_NAME);
  available = true;
} catch {
  available = false;
  await client?.close().catch(() => {});
  client = null;
}

afterAll(async () => {
  if (db) await db.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

type Enqueued = { queueName: string; jobName: string; data: Record<string, unknown> };

function fakeQueue(results: Record<string, any> = {}) {
  const jobs: Enqueued[] = [];
  const queue: LifecycleQueue = {
    async runJob(queueName, jobName, data) {
      jobs.push({ queueName, jobName, data });
      return results[jobName];
    },
    async hasWorkers() {
      return true;
    },
  };
  return { queue, jobs };
}

/** Counts every trip to the gateway, so "skipped the wait" can be asserted. */
function fakeGateway(environmentId = 'env_gateway') {
  const lookups: string[] = [];
  return {
    lookups,
    gateway: {
      async findByInstallId(_userId: string, installId: string) {
        lookups.push(installId);
        return { environmentId };
      },
    },
  };
}

const NODE = '10.100.0.5';
const spawnOk = (over: Record<string, any> = {}) => ({
  ok: true,
  containerName: 'ws_abc_chk_new',
  volumeName: 'ws_abc_data',
  installId: 'ws_abc_chk_new',
  nodeId: NODE,
  ...over,
});

const seconds = (until: Date | null | undefined) =>
  until ? Math.round((new Date(until).getTime() - Date.now()) / 1000) : NaN;

describe('workspace hot tier (parked runners)', () => {
  let repo: WorkspaceRepository;
  const OLD_KEY = process.env.INTERNAL_SERVICE_KEY;

  beforeEach(async () => {
    if (!available) return;
    process.env.INTERNAL_SERVICE_KEY = 'test-internal-service-key';
    await db!.collection('agentWorkspaces').deleteMany({});
    repo = new WorkspaceRepository(db!);
  });

  afterAll(() => {
    if (OLD_KEY === undefined) delete process.env.INTERNAL_SERVICE_KEY;
    else process.env.INTERNAL_SERVICE_KEY = OLD_KEY;
  });

  // The hot window's default AND its cap now come from the owner's storage tier
  // (tiers.ts), so these workspaces have to say who owns them. No tier means the
  // lowest one, which is what "hot off by default" is tested against below.
  const mk = (config?: { hotIdleSeconds?: number }, accountTier?: number) =>
    repo.createWorkspace({
      userId: 'user-1',
      name: `hot-${Math.random().toString(36).slice(2)}`,
      ...(config ? { config } : {}),
      ...(accountTier === undefined ? {} : { accountTier }),
    });

  it('stores a hot window clamped to the hour ceiling, and nothing at all by default', async () => {
    expect(MAX_HOT_IDLE_SECONDS).toBe(3600);
    // A parked runner holds this node's memory for nobody, and it keeps the
    // registration token it was spawned with — an unbounded park buys a
    // container that cannot reconnect.
    expect(hotIdleSeconds({ hotIdleSeconds: 99999 })).toBe(MAX_HOT_IDLE_SECONDS);
    expect(hotIdleSeconds({ hotIdleSeconds: -5 })).toBe(0);
    expect(hotIdleSeconds(null)).toBe(0);

    if (!available) return;
    expect((await mk({ hotIdleSeconds: 300 })).config.hotIdleSeconds).toBe(300);
    // The hour ceiling is the TOP tier's cap; a lower tier is clamped sooner.
    expect((await mk({ hotIdleSeconds: 99999 }, 0)).config.hotIdleSeconds).toBe(MAX_HOT_IDLE_SECONDS);
    expect((await mk({ hotIdleSeconds: 99999 })).config.hotIdleSeconds).toBe(300);
    expect((await mk()).config.hotIdleSeconds).toBe(0);
  });

  it.skipIf(!available)('asks the node to park on release, and remembers the runner it kept', async () => {
    const ws = await mk({ hotIdleSeconds: 120 });
    const { queue, jobs } = fakeQueue({
      spawn: spawnOk(),
      snapshot: { ok: true, snapshotId: 'snap-1', snapshotSizeBytes: 1, fileCount: 1, durationSeconds: 2, volumeRemoved: false, parked: true, parkedUntil: Date.now() + 120_000 },
    });
    const { gateway } = fakeGateway('env_live');

    const session = await acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue, environments: gateway });
    await session.release();

    const snapshot = jobs.find((j) => j.jobName === 'snapshot')!;
    expect(snapshot.data.park).toEqual({ idleSeconds: 120, environmentId: 'env_live' });

    const doc = await repo.getWorkspace(ws.workspaceId);
    expect(doc!.parkedCheckout).toMatchObject({
      checkoutId: session.acquired.checkout.checkoutId,
      installId: session.acquired.checkout.installId,
      environmentId: 'env_live',
      containerName: 'ws_abc_chk_new',
      nodeId: NODE,
    });
    expect(seconds(doc!.parkedCheckout!.parkedUntil)).toBeGreaterThan(110);
    // The pin follows the warm data as before: the volume is still there too.
    expect(doc!.nodeId).toBe(NODE);
  });

  it.skipIf(!available)('sends no park when the tier is off, and forgets a runner the node did not keep', async () => {
    const ws = await mk();
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_stale',
      installId: 'ws_abc_chk_stale',
      environmentId: 'env_stale',
      containerName: 'ws_abc_chk_stale',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 60_000),
    });
    const { queue, jobs } = fakeQueue({
      spawn: spawnOk(),
      snapshot: { ok: true, snapshotId: 'snap-2', volumeRemoved: false, parked: false },
    });
    const { gateway } = fakeGateway();

    const session = await acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue, environments: gateway });
    await session.release();

    expect(jobs.find((j) => j.jobName === 'snapshot')!.data.park).toBeUndefined();
    expect((await repo.getWorkspace(ws.workspaceId))!.parkedCheckout).toBeUndefined();
  });

  it.skipIf(!available)('adopts the parked runner: its install id, its environment, and no wait for a registration', async () => {
    const ws = await mk({ hotIdleSeconds: 300 });
    await repo.setWorkspaceNode(ws.workspaceId, NODE, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_old',
      installId: 'ws_abc_chk_old',
      environmentId: 'env_parked',
      containerName: 'ws_abc_chk_old',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 240_000),
    });
    const { queue, jobs } = fakeQueue({ spawn: spawnOk({ adopted: true, installId: 'ws_abc_chk_old', containerName: 'ws_abc_chk_new' }) });
    const { gateway, lookups } = fakeGateway();

    const session = await acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue, environments: gateway });

    expect(jobs[0].queueName).toBe(workspaceNodeQueue(NODE));
    expect(jobs[0].data.preferParked).toBe(true);
    // The runner never disconnected, so the gateway has nothing new to tell us —
    // and the ~15 s this tier exists to save is exactly that wait.
    expect(lookups).toEqual([]);
    expect(session.environmentId).toBe('env_parked');
    expect(session.acquired.checkout.installId).toBe('ws_abc_chk_old');

    const doc = await repo.getWorkspace(ws.workspaceId);
    // The checkout has to carry the ADOPTED install id: the environment on the
    // hub is registered under it, and the minted one names a container that was
    // never started.
    expect(doc!.activeCheckouts[0].installId).toBe('ws_abc_chk_old');
    expect(doc!.activeCheckouts[0].environmentId).toBe('env_parked');
    // The park is spent — this container belongs to the new checkout now.
    expect(doc!.parkedCheckout).toBeUndefined();
  });

  it.skipIf(!available)('ignores a park that has expired: no hint, no shortcut, and the record goes', async () => {
    const ws = await mk({ hotIdleSeconds: 300 });
    await repo.setWorkspaceNode(ws.workspaceId, NODE, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_old',
      installId: 'ws_abc_chk_old',
      environmentId: 'env_parked',
      containerName: 'ws_abc_chk_old',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() - 60_000),
    });
    const { queue, jobs } = fakeQueue({ spawn: spawnOk() });
    const { gateway, lookups } = fakeGateway('env_fresh');

    const session = await acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue, environments: gateway });

    expect(jobs[0].data.preferParked).toBeUndefined();
    // The node reaps a container the moment its window passes, so the gateway is
    // the only thing that can say what registered — under the id THIS checkout
    // minted, because a cold spawn registers as itself.
    expect(lookups).toEqual([session.acquired.checkout.installId]);
    expect(session.acquired.checkout.installId).toContain(ws.workspaceId);
    expect(session.environmentId).toBe('env_fresh');
    expect((await repo.getWorkspace(ws.workspaceId))!.parkedCheckout).toBeUndefined();
  });

  it.skipIf(!available)('will not chase a runner parked on a node the spawn is not going to', async () => {
    // The pin sends this spawn to OTHER; a container warming on NODE is no use
    // to it, and claiming otherwise would skip a registration wait it needs.
    const ws = await mk({ hotIdleSeconds: 300 });
    const OTHER = '10.100.0.7';
    await repo.setWorkspaceNode(ws.workspaceId, OTHER, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_old',
      installId: 'ws_abc_chk_old',
      environmentId: 'env_parked',
      containerName: 'ws_abc_chk_old',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 240_000),
    });
    const { queue, jobs } = fakeQueue({ spawn: spawnOk({ nodeId: OTHER }) });
    const { gateway, lookups } = fakeGateway('env_fresh');

    const session = await acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue, environments: gateway });

    expect(jobs[0].queueName).toBe(workspaceNodeQueue(OTHER));
    expect(jobs[0].data.preferParked).toBeUndefined();
    expect(lookups).toEqual([session.acquired.checkout.installId]);
    expect(session.environmentId).toBe('env_fresh');
  });

  // ── The record has to retract itself ───────────────────────────────────────
  // The node's park sweep reaps a container the moment its window passes and
  // tells the workspace document so (redrun `workspace-park-sweep.ts`). These
  // cover the other side of that: the two acquires the sweep cannot speak for,
  // because by then the container it would have reported is already gone.

  it.skipIf(!available)('retracts a park the spawn did not hand back, even when the acquire then dies', async () => {
    // The sweep reaped this container minutes ago; the record outlived it. The
    // spawn's adoption probe finds nothing, starts a fresh container — and that
    // one never registers, so the acquire throws. Before, the clear sat below
    // the registration wait and never ran: the workspace kept reading warm and
    // the next acquire aimed its spawn at the same absent park.
    const ws = await mk({ hotIdleSeconds: 300 });
    await repo.setWorkspaceNode(ws.workspaceId, NODE, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_reaped',
      installId: 'ws_abc_chk_reaped',
      environmentId: 'env_reaped',
      containerName: 'ws_abc_chk_reaped',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 240_000),
    });
    // A spawn that did NOT adopt: the node destroyed the park and started fresh.
    const { queue, jobs } = fakeQueue({ spawn: spawnOk() });

    const lookups: string[] = [];
    const never = {
      async findByInstallId(_userId: string, installId: string) {
        lookups.push(installId);
        return null;
      },
    };
    // Walk the registration deadline past in one step rather than waiting three
    // real minutes: the first four reads place the spawn, the rest are the loop.
    const base = Date.now();
    let reads = 0;
    const now = () => (++reads <= 4 ? base : base + 10 * 60_000);

    await expect(
      acquireWorkspace(
        db!,
        { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' },
        { queue, environments: never, now, sleep: async () => {} },
      ),
    ).rejects.toThrow(WorkspaceSpawnError);

    expect(jobs[0].data.preferParked).toBe(true);
    // A cold spawn registers as ITSELF, so the wait is for the id this checkout
    // minted — never the parked one, whose container the node just destroyed.
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).not.toBe('ws_abc_chk_reaped');
    const doc = await repo.getWorkspace(ws.workspaceId);
    expect(doc!.parkedCheckout).toBeUndefined();
    // And the checkout went back, so the workspace is not left locked.
    expect(doc!.activeCheckouts).toEqual([]);
  });

  it.skipIf(!available)('retracts a park when the spawn it aimed at never came back at all', async () => {
    // Nothing on the node will ever report this one: the adoption probe runs
    // inside the spawn and destroys a park it cannot take over, so a spawn that
    // then fails leaves a container the sweep can no longer find — and a record
    // only this side can retract.
    const ws = await mk({ hotIdleSeconds: 300 });
    await repo.setWorkspaceNode(ws.workspaceId, NODE, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_reaped',
      installId: 'ws_abc_chk_reaped',
      environmentId: 'env_reaped',
      containerName: 'ws_abc_chk_reaped',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 240_000),
    });
    const dead: LifecycleQueue = {
      async runJob() {
        throw new WorkspaceSpawnError('spawn on workspace-lifecycle--10.100.0.5 did not complete within 300000ms');
      },
      async hasWorkers() {
        return true;
      },
    };

    await expect(
      acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue: dead, environments: fakeGateway().gateway }),
    ).rejects.toThrow(WorkspaceSpawnError);

    const doc = await repo.getWorkspace(ws.workspaceId);
    expect(doc!.parkedCheckout).toBeUndefined();
    expect(doc!.activeCheckouts).toEqual([]);
  });

  it.skipIf(!available)('leaves a park alone when the failed spawn was never going to it', async () => {
    // The pin sends this spawn to OTHER, so nothing touched the container on
    // NODE. Retracting the record here would cool a workspace that is still
    // warm; that park is the other node's to reap and to report.
    const ws = await mk({ hotIdleSeconds: 300 });
    const OTHER = '10.100.0.7';
    await repo.setWorkspaceNode(ws.workspaceId, OTHER, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_old',
      installId: 'ws_abc_chk_old',
      environmentId: 'env_parked',
      containerName: 'ws_abc_chk_old',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 240_000),
    });
    const dead: LifecycleQueue = {
      async runJob() {
        throw new WorkspaceSpawnError('nope');
      },
      async hasWorkers() {
        return true;
      },
    };

    await expect(
      acquireWorkspace(db!, { workspaceId: ws.workspaceId, runId: 'R1', workerId: 'w1' }, { queue: dead, environments: fakeGateway().gateway }),
    ).rejects.toThrow(WorkspaceSpawnError);

    expect((await repo.getWorkspace(ws.workspaceId))!.parkedCheckout).toMatchObject({ containerName: 'ws_abc_chk_old' });
  });

  it.skipIf(!available)('never parks, adopts a park, or commits a trunk snapshot on a branch checkout', async () => {
    // Admin tier sets a 15-minute hot window by default. A branch checkout
    // (such as Fresh runs) removes its volume on release and must never park,
    // adopt a parked runner, or commit to currentSnapshotId.
    const ws = await mk({ hotIdleSeconds: 900 }, 0);
    await repo.setWorkspaceNode(ws.workspaceId, NODE, new Date(Date.now() + 3600_000));
    await repo.setParkedCheckout(ws.workspaceId, {
      checkoutId: 'chk_trunk_old',
      installId: 'ws_abc_chk_trunk_old',
      environmentId: 'env_trunk_parked',
      containerName: 'ws_abc_chk_trunk_old',
      nodeId: NODE,
      parkedUntil: new Date(Date.now() + 240_000),
    });

    const { queue, jobs } = fakeQueue({
      spawn: spawnOk({ adopted: false }),
      snapshot: {
        ok: true,
        // Even if a worker returned a snapshotId or parked flag, a branch
        // release must ignore both and never commit to trunk.
        snapshotId: 'snap_should_not_commit',
        snapshotSizeBytes: 123,
        fileCount: 4,
        volumeRemoved: true,
        parked: true,
      },
    });
    const { gateway, lookups } = fakeGateway('env_branch_fresh');

    const session = await acquireWorkspace(
      db!,
      { workspaceId: ws.workspaceId, runId: 'R-branch-1', workerId: 'w1', mode: 'branch', checkoutKey: 'run-fresh-1' },
      { queue, environments: gateway },
    );

    expect(jobs[0].data.preferParked).toBeUndefined();
    expect(lookups).toEqual([session.acquired.checkout.installId]);
    expect(session.environmentId).toBe('env_branch_fresh');

    await session.release();

    const snap = jobs.find((j) => j.jobName === 'snapshot')!;
    expect(snap.data.mode).toBe('branch');
    expect(snap.data.skipSnapshot).toBe(true);
    expect(snap.data.removeVolume).toBe(true);
    expect(snap.data.park).toBeUndefined();
    expect(snap.data.snapshotRetention).toBeUndefined();

    const doc = await repo.getWorkspace(ws.workspaceId);
    expect(doc!.currentSnapshotId).toBeNull();
    expect(doc!.stats.lastSnapshotAt).toBeNull();
    expect(doc!.parkedCheckout).toBeUndefined();
    expect(doc!.activeCheckouts).toEqual([]);
  });
});
