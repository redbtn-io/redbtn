/**
 * A lane that did not end normally: its work is saved from the SAME kept
 * volume, opened again as an ordinary workspace on the same machine once the
 * lane's runner is gone. Real engine, real Git with bare remotes, a real
 * MongoDB (WORKSPACE_TEST_MONGODB_URI); redRun's jobs are played by
 * rescue-fleet.ts. Skipped without a database. With a Redis
 * (WORKSPACE_TEST_REDIS_URL) the repeated tries run through the engine's own
 * BullMQ queue; without one the same tests call the fleet directly.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'bullmq';
import Redis from 'ioredis';
import { MongoClient, type Db } from 'mongodb';
import { WorkspaceRepository } from '../../src/lib/workspaces/WorkspaceRepository';
import { acquireWorkspace, bullLifecycleQueue, workspaceNodeQueue, type AcquireOptions, type LifecycleQueue } from '../../src/lib/workspaces/WorkspaceLifecycle';
import { describeRescue, recoverLanes, retryRescue } from '../../src/lib/workspaces/rescue';
import { Lane } from '../../src/lib/run/lane';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { git, rescueFleet } from './rescue-fleet';

vi.mock('../../src/lib/workspaces/github-installations', () => ({
  resolveGithubInstallation: async () => ({ installationId: 7 }),
  isMissingInstallation: () => false,
}));

const URI = process.env.WORKSPACE_TEST_MONGODB_URI || process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017';
let client: MongoClient | null = null;
let db: Db | null = null;
try {
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 1500, connectTimeoutMS: 1500 });
  await client.connect();
  db = client.db(`rescue_reopen_${Date.now()}`);
  await db.command({ ping: 1 });
} catch {
  await client?.close().catch(() => {});
  db = null;
}
const available = !!db;
const REDIS_URL = process.env.WORKSPACE_TEST_REDIS_URL || 'redis://127.0.0.1:6379';
const PREFIX = `rescue-test-${Date.now()}`;
const redis = await (async () => {
  const connection = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: null, retryStrategy: () => null });
  connection.on('error', () => {});
  return connection.connect().then(() => connection, () => null);
})();
afterAll(async () => {
  const keys = await redis?.keys(PREFIX + ':*') ?? [];
  if (keys.length) await redis!.del(...keys);
  redis?.disconnect();
});
afterAll(async () => {
  await db?.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(!available)('lane rescue by reopening the kept volume', () => {
  let fleet: ReturnType<typeof rescueFleet>;
  let repo: WorkspaceRepository;
  let url: string;
  let workspaceId: string;

  const oldKey = process.env.INTERNAL_SERVICE_KEY;
  afterAll(() => {
    if (oldKey === undefined) delete process.env.INTERNAL_SERVICE_KEY;
    else process.env.INTERNAL_SERVICE_KEY = oldKey;
  });

  beforeEach(async () => {
    process.env.INTERNAL_SERVICE_KEY = 'test-internal-service-key';
    fleet = rescueFleet(db!);
    repo = new WorkspaceRepository(db!);
    url = `https://github.com/org/app-${Math.random().toString(36).slice(2, 8)}`;
    fleet.remote(url);
    const ws = await repo.createWorkspace({
      userId: 'user-1', accountTier: 0, name: 'ws-' + Math.random().toString(36).slice(2),
      config: { repos: [{ url, branch: 'main', path: '' }] },
    } as any);
    workspaceId = ws.workspaceId;
  });
  afterEach(() => fleet.cleanup());

  const deps = () => ({ queue: fleet.queue, connect: fleet.connect });
  async function lane(runId: string, options: Partial<AcquireOptions> = {}) {
    await db!.collection('runEvents').insertOne({ runId, userId: 'user-1', status: 'running' });
    const session = await acquireWorkspace(db!, {
      workspaceId, runId, workerId: 'engine-1', userId: 'user-1',
      mode: 'branch', checkoutKey: 'card-' + runId, rescueOnRelease: true, ...options,
    }, { ...deps(), sleep: () => pause(5) });
    const runner = await fleet.connect(session.environmentId);
    const sh = async (command: string) => {
      const reply = await runner.exec(command, { cwd: '/workspace' });
      if (reply.exitCode !== 0) throw new Error(reply.stderr);
      return reply.stdout.trim();
    };
    // The agent's work: committed, staged and working versions.
    await sh("printf 'committed\\n' > a.txt && git add a.txt && git commit -qm 'agent commit'");
    await sh("printf 'staged\\n' > b.txt && git add b.txt && printf 'working\\n' > b.txt && printf 'new\\n' > c.txt");
    const folder = fleet.folder(session.acquired.nodeId, { workspaceId, ...session.acquired.checkout });
    return { session, runner, sh, folder, branch: 'red/rescue-' + runId };
  }
  const names = () => fleet.jobs.map(j => j.name);
  const history = async (runId: string) => (await repo.getWorkspace(workspaceId))!.checkoutHistory!.find(h => h.runId === runId)!;
  const archived = async (runId: string) => (await db!.collection('runEvents').findOne({ runId }))!.rescue;

  it('saves committed, staged and working work after the runner was killed in the middle of a command', async () => {
    const { session, runner, folder, branch } = await lane('run_killed');
    const status = git(folder, 'status', '--porcelain');
    const running = runner.exec('while :; do date >> log.txt; sleep 0.05; done', { cwd: '/workspace' });
    await pause(300);
    fleet.kill(session.environmentId);
    await expect(running).rejects.toThrow('gone');
    fleet.jobs.length = 0;

    await session.release({ rescue: true });

    expect(session.rescue).toEqual([{ repository: '', branch, status: 'saved', node: 'n1' }]);
    expect(describeRescue(session.rescue[0])).toBe(`Work saved to ${branch}.`);
    expect(fleet.show(url, branch, 'a.txt')).toBe('committed');
    expect(fleet.show(url, branch, 'b.txt')).toBe('working');
    expect(fleet.show(url, branch + '~1', 'b.txt')).toBe('staged');
    expect(fleet.show(url, branch, 'c.txt')).toBe('new');
    expect(fleet.show(url, branch, 'log.txt')).toMatch(/\d/);
    // The order: stop the lane's runner keeping the volume, open the same volume
    // with nothing fetched or checked out, push the lane's way, close it again.
    expect(names()).toEqual(['snapshot', 'spawn', 'push', 'snapshot']);
    const [stop, reopen, push, close] = fleet.jobs;
    expect(stop.data).toMatchObject({ checkoutId: session.acquired.checkout.checkoutId, removeVolume: false, skipSnapshot: true });
    expect(reopen.node).toBe('n1');
    expect(reopen.data).toMatchObject({ repos: [], checkoutKey: 'card-run_killed', mode: 'branch', ownerUserId: 'user-1' });
    expect(reopen.data).not.toHaveProperty('branch');
    expect(reopen.data).not.toHaveProperty('gitRepoUrl');
    expect(push.data).toMatchObject({ branch, pullRequest: false, checkoutKey: 'card-run_killed', githubInstallationId: 7 });
    expect(close.data.checkoutId).not.toBe(session.acquired.checkout.checkoutId);
    expect(fleet.pulls).toEqual([]);
    // The folder is as the agent left it; the volume is still there.
    expect(git(folder, 'status', '--porcelain')).toBe(status + '\n?? log.txt');
    expect(git(folder, 'show', ':b.txt')).toBe('staged');
    expect(git(folder, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    const entry = await history('run_killed');
    expect(entry).toMatchObject({ outcome: 'error', rescue: session.rescue, nodeId: 'n1', volumeName: folder.split('/').pop() });
    expect(await archived('run_killed')).toEqual(session.rescue);
    expect((await repo.getWorkspace(workspaceId))!.activeCheckouts).toHaveLength(0);
  });

  it('never removes the volume of a run given up from outside before its work is saved', async () => {
    // redworker's reaper marks the run failed; its cancel watcher then cancels
    // the run in the engine. The lane step ends and its release rescues.
    const { session, branch } = await lane('run_reaped');
    const runLane = new Lane('run_reaped');
    const run = runControlRegistry.register('run_reaped', 'engine-1');
    let completed = false;
    const step = (async () => {
      try {
        await runLane.agent(run.controller.signal, signal => new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })));
        completed = true;
      } catch { /* as the neuron step: an abort is not completion */ } finally {
        await session.release({ rescue: !completed });
      }
    })();
    fleet.jobs.length = 0;
    runControlRegistry.cancel('run_reaped', 'automationrun-status:failed');
    await step;
    runLane.close();
    runControlRegistry.unregister('run_reaped');
    expect(session.rescue[0].status).toBe('saved');
    expect(fleet.branch(url, branch)).toMatch(/^[0-9a-f]{40}$/);
    const pushedAt = names().indexOf('push');
    expect(fleet.jobs.slice(0, pushedAt).every(j => j.name !== 'snapshot' || j.data.removeVolume === false)).toBe(true);
  });

  it.each([['ended normally', true], ['may not push', 'retain']] as const)('a lane that %s pushes nothing', async (_, rescueOnRelease) => {
    const runId = rescueOnRelease === true ? 'run_done' : 'run_retain';
    const { session, folder, branch } = await lane(runId, { rescueOnRelease });
    fleet.jobs.length = 0;
    await session.release({ rescue: rescueOnRelease === 'retain' });
    await recoverLanes(db!, deps());
    expect(names()).toEqual(['snapshot']);
    expect(fleet.branch(url, branch)).toBe('');
    // A volume with unpushed work stays: redRun keeps it on a normal end, the engine asks for it otherwise.
    expect(git(folder, 'show', 'HEAD:a.txt')).toBe('committed');
    if (rescueOnRelease === true) return expect((await history(runId)).rescue).toBeUndefined();
    expect(fleet.jobs[0].data.removeVolume).toBe(false);
    expect(describeRescue(session.rescue[0])).toBe('Not saved: this lane may not push; it stays on the kept volume.');
  });

  it('rescues after the engine restarted, whether it stopped during the lane or between ending and rescue', async () => {
    // Stopped between ending and rescue: the record was written, the attempt never ran.
    const first = await lane('run_between');
    let asked = 0;
    const dying = { ...fleet.queue, hasWorkers: async (q: string) => {
      if (++asked > 1) throw new Error('engine stopped');
      return fleet.queue.hasWorkers!(q);
    } };
    (first.session as any).queue = dying;
    await expect(first.session.release({ rescue: true })).rejects.toThrow('engine stopped');
    expect((await history('run_between')).rescue![0].status).toBe('waiting');

    // Stopped during the lane: nothing renewed the lease and nothing released it.
    const second = await lane('run_during', { leaseDurationMs: 1 });
    await pause(20);

    // A new engine: two sweeps at once claim the dead lane once.
    fleet.jobs.length = 0;
    await Promise.all([recoverLanes(db!, deps()), recoverLanes(db!, deps())]);
    expect((await history('run_between')).rescue![0].status).toBe('saved');
    expect((await history('run_during')).rescue![0].status).toBe('saved');
    expect(fleet.show(url, first.branch, 'b.txt')).toBe('working');
    expect(fleet.show(url, second.branch, 'b.txt')).toBe('working');
    // Claimed once: one history entry carries its rescue.
    const ws = (await repo.getWorkspace(workspaceId))!;
    expect(ws.checkoutHistory!.filter(h => h.runId === 'run_during' && h.rescue)).toHaveLength(1);
    expect(await archived('run_during')).toMatchObject([{ status: 'saved', branch: second.branch }]);
    expect((await repo.getWorkspace(workspaceId))!.activeCheckouts).toHaveLength(0);
  });

  it('waits for a machine that is away, keeps the volume and saves when it is back', async () => {
    const { session, folder, branch } = await lane('run_away');
    fleet.online.delete('n1');
    await session.release({ rescue: true });
    expect(session.rescue).toEqual([{ repository: '', branch, status: 'waiting', node: 'n1' }]);
    expect(describeRescue(session.rescue[0])).toBe('Waiting: n1 is away, next try when it is back.');
    expect(await archived('run_away')).toEqual(session.rescue);
    expect(existsSync(folder)).toBe(true);
    // The workspace is free meanwhile.
    expect((await repo.getWorkspace(workspaceId))!.activeCheckouts).toHaveLength(0);

    fleet.jobs.length = 0;
    await recoverLanes(db!, deps());
    expect(fleet.jobs).toEqual([]);
    expect((await history('run_away')).rescue![0].status).toBe('waiting');

    fleet.online.add('n1');
    await recoverLanes(db!, deps());
    expect(names()).toEqual(['snapshot', 'spawn', 'push', 'snapshot']);
    expect(fleet.jobs.every(j => j.node === 'n1')).toBe(true);
    expect(fleet.show(url, branch, 'b.txt')).toBe('working');
    expect(await archived('run_away')).toEqual([{ repository: '', branch, status: 'saved', node: 'n1' }]);
  });

  it('gives up after 7 days away and says the work was not saved', async () => {
    const { session, branch } = await lane('run_gone');
    fleet.online.delete('n1');
    await session.release({ rescue: true });
    await recoverLanes(db!, { ...deps(), now: () => Date.now() + 7 * 24 * 60 * 60_000 + 60_000 });
    const [report] = (await history('run_gone')).rescue!;
    expect(report.status).toBe('expired');
    expect(describeRescue(report)).toBe('Not saved: n1 did not come back within 7 days.');
    fleet.online.add('n1');
    fleet.jobs.length = 0;
    await recoverLanes(db!, deps());
    expect(fleet.jobs).toEqual([]);
    expect(fleet.branch(url, branch)).toBe('');
  });

  it('says the work is gone when its volume was deleted meanwhile', async () => {
    const { session, folder, branch } = await lane('run_deleted', { mode: 'exclusive', checkoutKey: 'trunk' });
    fleet.online.delete('n1');
    await session.release({ rescue: true });
    rmSync(folder, { recursive: true, force: true });
    fleet.online.add('n1');
    await recoverLanes(db!, deps());
    expect(describeRescue((await history('run_deleted')).rescue![0])).toBe('Not saved: the folder is gone.');
    expect(fleet.branch(url, branch)).toBe('');
  });

  it('does not rescue a volume that a newer run used since the lane ended', async () => {
    const { session, folder, branch } = await lane('run_old', { mode: 'exclusive', checkoutKey: 'trunk' });
    fleet.online.delete('n1');
    await session.release({ rescue: true });
    fleet.online.add('n1');
    // A newer run takes the same checkout before the sweep gets to it.
    const newer = await acquireWorkspace(db!, {
      workspaceId, runId: 'run_new', workerId: 'engine-1', userId: 'user-1', mode: 'exclusive', checkoutKey: 'trunk', nodeId: 'n1',
    }, { ...deps(), sleep: () => pause(5) });
    await newer.release({ skipSnapshot: true });
    fleet.jobs.length = 0;
    await recoverLanes(db!, deps());
    const [report] = (await history('run_old')).rescue!;
    expect(report.status).toBe('reused');
    expect(describeRescue(report)).toBe('Not saved: a newer run used the folder after this lane ended.');
    expect(fleet.jobs).toEqual([]);
    expect(fleet.branch(url, branch)).toBe('');
    expect(existsSync(folder)).toBe(true);
  });

  it('runs one rescue at a time for a volume, and a second one finds the branch and ends well', async () => {
    const { session, branch } = await lane('run_twice');
    await session.release({ rescue: true });
    const pushed = fleet.branch(url, branch);
    expect(pushed).toMatch(/^[0-9a-f]{40}$/);
    // As if the result had not been recorded before a crash.
    await db!.collection('agentWorkspaces').updateOne(
      { workspaceId, 'checkoutHistory.runId': 'run_twice' },
      { $set: { 'checkoutHistory.$.rescue.0.status': 'waiting' } },
    );
    const entry = await history('run_twice');
    const tries = await Promise.all([1, 2].map(() => retryRescue(repo, deps(), workspaceId, entry.checkoutId)));
    // The second finds the volume held by the first and leaves it to the next sweep.
    expect(tries.map(t => t[0].status).sort()).toEqual(['saved', 'waiting']);
    expect(fleet.branch(url, branch)).toBe(pushed);
    expect(await retryRescue(repo, deps(), workspaceId, entry.checkoutId)).toMatchObject([{ status: 'saved' }]);
    expect(fleet.jobs.filter(j => j.name === 'push')).toHaveLength(2);
  });

  it('never leaves the workspace held when the reopened runner does not answer', async () => {
    const { session } = await lane('run_silent');
    (session as any).connect = async () => { throw new Error('no answer'); };
    await session.release({ rescue: true });
    const [report] = session.rescue;
    expect(report).toMatchObject({ status: 'waiting', reason: 'the workspace did not answer', attempts: 1 });
    expect((await repo.getWorkspace(workspaceId))!.activeCheckouts).toHaveLength(0);
    // The volume was kept for the next try.
    expect(fleet.jobs.at(-1)!.data.removeVolume).toBe(false);
  });

  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const said = (reason: string, at: number) => `Waiting: ${reason}, next try ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC.`;
  const pushes = () => fleet.jobs.filter(j => j.name === 'push').length;

  describe(`a rescue that failed for a passing reason, through ${redis ? 'BullMQ on Redis' : 'a direct queue (no Redis)'}`, () => {
    const before = { url: process.env.REDIS_URL, prefix: process.env.REDRUN_BULLMQ_PREFIX };
    let worker: Worker | undefined;
    let queue: LifecycleQueue;
    beforeEach(async () => {
      queue = fleet.queue;
      if (!redis) return;
      process.env.REDIS_URL = REDIS_URL;
      process.env.REDRUN_BULLMQ_PREFIX = PREFIX;
      queue = bullLifecycleQueue;
      // The lane starts on the shared queue; everything after goes to its machine.
      const serve = (name: string) => new Worker(name, job => fleet.queue.runJob(name, job.name, job.data, 0),
        { connection: { ...redis.options, lazyConnect: false, maxRetriesPerRequest: null }, prefix: PREFIX });
      worker = serve(workspaceNodeQueue('n1'));
      await worker.waitUntilReady();
    });
    afterEach(async () => {
      await worker?.close();
      worker = undefined;
      for (const [name, value] of [['REDIS_URL', before.url], ['REDRUN_BULLMQ_PREFIX', before.prefix]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    });

    it('GitHub is away for an hour: tried after 5, 10, 20 and 40 minutes, then saved to one branch', async () => {
      const { session, folder, branch } = await lane('run_outage', { nodeId: 'n1' });
      (session as any).queue = queue;
      fleet.github.away = true;
      fleet.jobs.length = 0;
      await session.release({ rescue: true });
      const start = Date.now();
      const [first] = session.rescue;
      expect(first).toMatchObject({ status: 'waiting', reason: 'the push did not complete', attempts: 1, node: 'n1' });
      expect(describeRescue(first)).toBe(said('the push did not complete', first.nextTryAt!.getTime()));
      expect(first.nextTryAt!.getTime()).toBeLessThanOrEqual(start + 5 * MINUTE);
      expect(await archived('run_outage')).toEqual(session.rescue);
      expect((await history('run_outage')).rescue).toEqual(session.rescue);
      expect(pushes()).toBe(1);

      // The sweep of every minute; two engines sweep at once when GitHub is back.
      const tried: number[] = [];
      let minute = 1;
      const sweep = async (engines = 1) => {
        const count = pushes();
        const now = () => start + minute * MINUTE;
        await Promise.all(Array.from({ length: engines }, () => recoverLanes(db!, { queue, connect: fleet.connect, now })));
        if (pushes() > count) tried.push(minute);
      };
      for (; minute <= 60; minute++) await sweep();
      expect(tried).toEqual([5, 15, 35]);
      expect(fleet.branches(url)).toEqual(['main']);
      expect(existsSync(folder)).toBe(true);
      expect((await history('run_outage')).rescue).toEqual([{
        repository: '', branch, node: 'n1', status: 'waiting', reason: 'the push did not complete',
        attempts: 4, nextTryAt: new Date(start + 75 * MINUTE),
      }]);
      expect((await repo.getWorkspace(workspaceId))!.activeCheckouts).toHaveLength(0);

      fleet.github.away = false;
      for (; minute <= 90; minute++) await sweep(2);
      expect(tried).toEqual([5, 15, 35, 75]);
      expect((await history('run_outage')).rescue).toEqual([{ repository: '', branch, node: 'n1', status: 'saved' }]);
      expect(await archived('run_outage')).toEqual([{ repository: '', branch, node: 'n1', status: 'saved' }]);
      expect(fleet.branches(url)).toEqual(['main', branch]);
      expect(fleet.show(url, branch, 'b.txt')).toBe('working');
      expect(fleet.show(url, branch + '~1', 'b.txt')).toBe('staged');
      expect(fleet.pulls).toEqual([]);
    }, 180_000);

    it('the runner does not answer twice, then the work is saved to one branch', async () => {
      const { session, folder, branch } = await lane('run_mute', { nodeId: 'n1' });
      let asked = 0;
      // First it never connects, then it dies in the middle of the rescue.
      const connect = async (environmentId: string) => {
        asked++;
        if (asked === 1) throw new Error('Environment is offline');
        const runner = await fleet.connect(environmentId);
        if (asked === 2) setTimeout(() => fleet.kill(environmentId), 20);
        return asked === 2 ? { ...runner, exec: (_: string, options: any) => runner.exec('sleep 30', options) } : runner;
      };
      Object.assign(session as any, { queue, connect });
      fleet.jobs.length = 0;
      await session.release({ rescue: true });
      const start = Date.now();
      expect(session.rescue[0]).toMatchObject({ status: 'waiting', reason: 'the workspace did not answer', attempts: 1 });
      const at = (minutes: number) => recoverLanes(db!, { queue, connect, now: () => start + minutes * MINUTE });
      await at(4);
      expect(asked).toBe(1);
      await at(5);
      expect(asked).toBe(2);
      expect((await history('run_mute')).rescue).toMatchObject([
        { status: 'waiting', reason: 'the workspace did not answer', attempts: 2, nextTryAt: new Date(start + 15 * MINUTE) }]);
      expect(fleet.branches(url)).toEqual(['main']);
      await at(14);
      expect(asked).toBe(2);
      await at(15);
      expect(asked).toBe(3);
      expect((await history('run_mute')).rescue).toEqual([{ repository: '', branch, node: 'n1', status: 'saved' }]);
      expect(fleet.branches(url)).toEqual(['main', branch]);
      expect(fleet.show(url, branch, 'b.txt')).toBe('working');
      // Never asked to remove the volume while the work was not saved.
      const pushed = names().indexOf('push');
      expect(fleet.jobs.slice(0, pushed).filter(j => j.data.removeVolume)).toEqual([]);
      expect(git(folder, 'show', 'HEAD:a.txt')).toBe('committed');
    }, 120_000);
  });

  it('pauses from 5 minutes to 6 hours, gives up within 7 days and leaves the history alone', async () => {
    const { session, folder } = await lane('run_week');
    fleet.github.away = true;
    await session.release({ rescue: true });
    const { releasedAt } = await history('run_week');
    const limit = releasedAt.getTime() + 7 * 24 * HOUR;
    let clock = Date.now();
    const pauses: number[] = [];
    for (;;) {
      const [report] = (await history('run_week')).rescue!;
      if (report.status !== 'waiting') break;
      pauses.push(Math.round((report.nextTryAt!.getTime() - clock) / MINUTE));
      clock = report.nextTryAt!.getTime();
      expect(clock).toBeLessThan(limit);
      const count = pushes();
      await recoverLanes(db!, { ...deps(), now: () => clock });
      expect(pushes()).toBe(count + 1);
    }
    expect(pauses.slice(0, 9)).toEqual([5, 10, 20, 40, 80, 160, 320, 360, 360]);
    expect(Math.max(...pauses)).toBe(360);
    expect(limit - clock).toBeLessThan(HOUR);
    const [report] = (await history('run_week')).rescue!;
    expect(report.status).toBe('expired');
    expect(describeRescue(report)).toBe('Not saved: the push did not complete, tried for 7 days.');
    // More than 30 tries: no history entry and no counted run of their own.
    const ws = (await repo.getWorkspace(workspaceId))!;
    expect(ws.checkoutHistory!.map(h => h.runId)).toEqual(['run_week']);
    expect(ws.stats!.totalRunCount).toBe(1);
    expect(existsSync(folder)).toBe(true);
    fleet.jobs.length = 0;
    await recoverLanes(db!, { ...deps(), now: () => clock + HOUR });
    expect(fleet.jobs).toEqual([]);
  }, 120_000);

  it.each([
    ['exists', 'already holds other work'], ['secret', 'it looks like it contains a secret'], ['too-large', 'it is too large to push automatically'],
  ])('never tries again what another try cannot change: %s', async (status, reason) => {
    const runId = 'run_final_' + status;
    const { session, sh, branch } = await lane(runId);
    if (status === 'exists') {
      const other = join(fleet.root, 'other');
      git(fleet.root, 'clone', '-q', fleet.bare(url), other);
      git(other, 'commit', '-q', '--allow-empty', '-m', 'someone else');
      git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/' + branch);
    }
    if (status === 'secret') await sh(`printf 'ghp_%s' ${'A'.repeat(36)} > token`);
    if (status === 'too-large') process.env.WORKSPACE_RESCUE_MAX_FILES = '1';
    try {
      await session.release({ rescue: true });
    } finally {
      delete process.env.WORKSPACE_RESCUE_MAX_FILES;
    }
    expect(session.rescue).toEqual([{ repository: '', branch, node: 'n1', status }]);
    expect(describeRescue(session.rescue[0])).toMatch(new RegExp(`^Not saved: .*${reason}`));
    fleet.jobs.length = 0;
    await recoverLanes(db!, { ...deps(), now: () => Date.now() + 24 * HOUR });
    expect(fleet.jobs).toEqual([]);
  });

  it('says saved when the push went through but its answer was lost', async () => {
    const { session, sh, branch } = await lane('run_unheard');
    // Only a commit: with nothing else to save, the folder looks clean once the branch is recorded.
    await sh('git reset -q --hard && git clean -fdq');
    (session as any).queue = { ...fleet.queue, async runJob(queue: string, name: string, data: any, ms: number) {
      const result = await fleet.queue.runJob(queue, name, data, ms);
      if (name === 'push') throw new Error('push did not complete within 300000ms (state: active)');
      return result;
    } };
    await session.release({ rescue: true });
    expect(session.rescue[0]).toMatchObject({ status: 'waiting', reason: 'the push did not complete' });
    const pushed = fleet.branch(url, branch);
    expect(pushed).toMatch(/^[0-9a-f]{40}$/);
    await recoverLanes(db!, { ...deps(), now: () => Date.now() + 5 * MINUTE });
    expect((await history('run_unheard')).rescue).toMatchObject([{ status: 'saved', branch }]);
    expect(fleet.branch(url, branch)).toBe(pushed);
    expect(fleet.branches(url)).toEqual(['main', branch]);
  });

  /** A lane whose first push failed, with GitHub back afterwards. */
  async function failedOnce(runId: string) {
    const failed = await lane(runId);
    fleet.github.away = true;
    await failed.session.release({ rescue: true });
    fleet.github.away = false;
    fleet.jobs.length = 0;
    return failed;
  }
  const later = () => recoverLanes(db!, { ...deps(), now: () => Date.now() + 5 * MINUTE });
  const use = (checkoutKey: string) => acquireWorkspace(db!, {
    workspaceId, runId: 'run_newer', workerId: 'engine-1', userId: 'user-1', mode: 'branch', checkoutKey, nodeId: 'n1',
  }, { ...deps(), sleep: () => pause(5) });

  it('waits for a machine that leaves between two tries', async () => {
    const { branch } = await failedOnce('run_leaves');
    fleet.online.delete('n1');
    await later();
    expect(fleet.jobs).toEqual([]);
    const [report] = (await history('run_leaves')).rescue!;
    expect(report).toEqual({ repository: '', branch, node: 'n1', status: 'waiting', attempts: 1 });
    expect(describeRescue(report)).toBe('Waiting: n1 is away, next try when it is back.');
    fleet.online.add('n1');
    await later();
    expect((await history('run_leaves')).rescue).toMatchObject([{ status: 'saved' }]);
    expect(fleet.branches(url)).toEqual(['main', branch]);
  });

  it('tries nothing while a newer run uses the volume', async () => {
    await failedOnce('run_taken');
    const newer = await use('card-run_taken');
    fleet.jobs.length = 0;
    await later();
    expect(fleet.jobs).toEqual([]);
    expect((await history('run_taken')).rescue).toMatchObject([{ status: 'reused' }]);
    expect(fleet.branches(url)).toEqual(['main']);
    await newer.release({ skipSnapshot: true });
  });

  it('waits for a free slot when other work fills the workspace', async () => {
    const { branch } = await failedOnce('run_full');
    await db!.collection('agentWorkspaces').updateOne({ workspaceId }, { $set: { maxConcurrentCheckouts: 1 } });
    const other = await use('card-other');
    await later();
    const [report] = (await history('run_full')).rescue!;
    expect(describeRescue(report)).toBe('Waiting: the workspace is in use, next try when it is free.');
    expect(pushes()).toBe(0);
    await recoverLanes(db!, { ...deps(), now: () => Date.now() + 8 * 24 * HOUR });
    const [expired] = (await history('run_full')).rescue!;
    expect(describeRescue(expired)).toBe('Not saved: the workspace is in use, tried for 7 days.');
    await db!.collection('agentWorkspaces').updateOne(
      { workspaceId, 'checkoutHistory.runId': 'run_full' }, { $set: { 'checkoutHistory.$.rescue': [report] } });
    await other.release({ skipSnapshot: true });
    await later();
    expect((await history('run_full')).rescue).toEqual([{ repository: '', branch, node: 'n1', status: 'saved' }]);
  });
});
