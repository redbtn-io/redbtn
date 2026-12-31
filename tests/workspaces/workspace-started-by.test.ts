/**
 * The spawn job of a run that another run started and waits for names that run's
 * checkout (`startedBy`), so redRun can give it a place although the waiting
 * lane keeps its own. Real tool, step and repository against a real MongoDB
 * (MONGODB_TEST_URI; skipped without one); the web app is a small local server
 * and redRun a queue that writes down its jobs.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { MongoClient, type Db } from 'mongodb';

const h = vi.hoisted(() => ({ spawns: [] as Array<Record<string, any>> }));
vi.mock('../../src/lib/workspaces/WorkspaceLifecycle', async (orig) => {
  const m: any = await orig();
  return { ...m, acquireWorkspace: (db: unknown, options: unknown) => m.acquireWorkspace(db, options, {
    queue: { runJob: async (_queue: string, name: string, data: any) => {
      if (name === 'spawn') h.spawns.push(data);
      return { ok: true, nodeId: 'n1', containerName: 'c', volumeName: 'v' };
    } },
    environments: { findByInstallId: async () => ({ environmentId: 'env_child' }) },
  }) };
});
vi.mock('../../src/lib/workspaces/github-installations', async (orig) => ({
  ...((await orig()) as object), resolveGithubInstallation: async () => ({ installationId: null }),
}));

import { acquireWorkspaceForStep } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import triggerAutomationTool from '../../src/lib/tools/native/trigger-automation';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { RunKeys } from '../../src/lib/run/types';
import { WorkspaceRepository } from '../../src/lib/workspaces/WorkspaceRepository';

const URI = process.env.WORKSPACE_TEST_MONGODB_URI || process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017';
let client: MongoClient | null = null;
let db: Db | null = null;
try {
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 1500, connectTimeoutMS: 1500 });
  await client.connect();
  db = client.db(`started_by_${Date.now()}`);
  await db.command({ ping: 1 });
} catch {
  db = null;
}
afterAll(async () => {
  await db?.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

describe.skipIf(!db)('startedBy in the spawn job', () => {
  const PARENT = 'run_parent', CHILD = 'run_child';
  const kept = new Map<string, { value: string; options: unknown[] }>();
  const redis = {
    get: async (key: string) => kept.get(key)?.value ?? null,
    set: async (key: string, value: string, ...options: unknown[]) => { kept.set(key, { value, options }); return 'OK'; },
    del: async (key: string) => Number(kept.delete(key)),
  };
  let repo: WorkspaceRepository;
  let server: Server;
  let childStatus: string;
  let parentCheckout: string;
  let triggered: Promise<unknown> | undefined;

  const workspace = (name: string) => repo.createWorkspace({ userId: 'user-1', accountTier: 0, name } as any);
  const checkout = async (runId: string, leaseDurationMs?: number) => {
    const { workspaceId } = await workspace(`parent-${kept.size}-${Math.random()}`);
    const taken = await repo.checkoutWorkspace({ workspaceId, runId, workerId: 'w', mode: 'branch', checkoutKey: runId, leaseDurationMs });
    return `${workspaceId}/${taken.checkout.checkoutId}`;
  };
  /** The parent's agent starts the child. */
  const trigger = (args: Record<string, unknown>, context: Record<string, unknown> = {}) => (triggered = triggerAutomationTool.handler({ automationId: 'a', pollIntervalMs: 250, ...args }, {
    runId: PARENT, publisher: null, state: { runId: PARENT, userId: 'user-1' }, ...context,
  } as any));
  /** The child's agent step takes its workspace. Returns what redRun is told. */
  const spawnOfChild = async (data: Record<string, unknown> = {}) => {
    const { workspaceId } = await workspace(`child-${Math.random()}`);
    const session = await acquireWorkspaceForStep({
      runId: CHILD, userId: 'user-1', parameters: {}, workspaceDb: db,
      data: { workspaceId, workspaceMode: 'branch', checkoutKey: 'card', ...data },
    });
    session!.stopRenewing();
    return h.spawns.at(-1)!;
  };
  const waiting = () => vi.waitFor(() => expect(kept.size).toBe(1));

  beforeEach(async () => {
    vi.stubEnv('JWT_SECRET', 'test-secret');
    vi.stubEnv('RUN_CHILD_POLL_MS', '20');
    kept.clear();
    h.spawns.length = 0;
    childStatus = 'running';
    await db!.collection('agentWorkspaces').deleteMany({});
    repo = new WorkspaceRepository(db!);
    parentCheckout = await checkout(PARENT);
    for (const runId of [PARENT, CHILD]) runControlRegistry.register(runId, 'engine', { runPublisher: { id: runId, redis } });
    server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(req.url!.endsWith('/trigger') ? { runId: CHILD } : { run: { status: childStatus } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('WEBAPP_URL', `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  });
  afterEach(async () => {
    childStatus = 'completed';
    await triggered;
    vi.unstubAllEnvs();
    for (const runId of [PARENT, CHILD]) runControlRegistry.unregister(runId);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  it('names the checkout of the run that waits, for as long as it waits', async () => {
    void trigger({ wait: true });
    await waiting();
    // An engine that is gone does not wait: what it wrote runs out by itself.
    expect([...kept.values()][0].options).toEqual(['PX', 60_000]);
    expect((await spawnOfChild()).startedBy).toBe(parentCheckout);
    childStatus = 'completed';
    await triggered;
    expect(await spawnOfChild()).not.toHaveProperty('startedBy');
  });

  it('is not there without a wait, whatever the input says', async () => {
    await trigger({ input: { startedBy: parentCheckout, parentRunId: PARENT } });
    const claims = { startedBy: parentCheckout, parentRunId: PARENT, waitedForBy: PARENT };
    expect(await spawnOfChild({ ...claims, input: { ...claims, _trigger: { metadata: claims } } })).not.toHaveProperty('startedBy');
  });

  it('names the run itself, not a run its graph wrote into data.runId', async () => {
    await checkout('run_of_somebody');
    // As a tool step of a graph calls it: the id comes from the state, the publisher is the run's.
    void trigger({ wait: true }, { runId: 'run_of_somebody', publisher: { id: PARENT, redis } });
    await waiting();
    expect((await spawnOfChild()).startedBy).toBe(parentCheckout);
  });

  /** `run` is waited for by `by`. */
  const waits = (by: string, run: string) => kept.set(RunKeys.waitedForBy(run), { value: by, options: [] });

  it('names the checkout above a run that has none of its own', async () => {
    waits('run_middle', CHILD);
    waits('run_middle_2', 'run_middle');
    waits(PARENT, 'run_middle_2');
    expect((await spawnOfChild()).startedBy).toBe(parentCheckout);
    // The nearest one counts.
    const nearer = await checkout('run_middle');
    expect((await spawnOfChild()).startedBy).toBe(nearer);
  });

  it('gives up on runs that wait in a circle', async () => {
    waits('run_middle', CHILD);
    waits(CHILD, 'run_middle');
    expect(await spawnOfChild()).not.toHaveProperty('startedBy');
    waits('run_middle_2', 'run_middle');
    waits('run_middle', 'run_middle_2');
    expect(await spawnOfChild()).not.toHaveProperty('startedBy');
  });

  it('does not hold up the start when Redis does not answer', async () => {
    waits(PARENT, CHILD);
    const get = vi.spyOn(redis, 'get').mockImplementation(() => new Promise(() => {}));
    const at = Date.now();
    expect(await spawnOfChild()).not.toHaveProperty('startedBy');
    expect(Date.now() - at).toBeLessThan(3_000);
    expect(get).toHaveBeenCalled();
    get.mockRestore();
  }, 10_000);

  it('is not there when the waiting run holds no checkout (any more)', async () => {
    await db!.collection('agentWorkspaces').deleteMany({});
    await checkout(PARENT, -1);
    void trigger({ wait: true });
    await waiting();
    expect(await spawnOfChild()).not.toHaveProperty('startedBy');
  });
});
