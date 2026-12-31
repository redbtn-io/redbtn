/**
 * A lane that did not end normally: its work is saved from the SAME kept
 * volume, opened again as an ordinary workspace on the same machine once the
 * lane's runner is gone. Real engine, real Git with bare remotes, a real
 * MongoDB (WORKSPACE_TEST_MONGODB_URI); redRun's jobs are played by
 * rescue-fleet.ts. Skipped without a database.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MongoClient, type Db } from 'mongodb';
import { WorkspaceRepository } from '../../src/lib/workspaces/WorkspaceRepository';
import { acquireWorkspace, type AcquireOptions } from '../../src/lib/workspaces/WorkspaceLifecycle';
import { describeRescue, recoverLanes, retryRescue } from '../../src/lib/workspaces/rescue';
import { Lane } from '../../src/lib/run/lane';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { git, rescueFleet } from './rescue-fleet';

vi.mock('../../src/lib/workspaces/github-installations', () => ({
  resolveGithubInstallation: async () => ({ installationId: 7 }),
  isMissingInstallation: () => false,
}));

const URI = process.env.WORKSPACE_TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017';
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

  it('a lane that ended normally is released as before and pushes nothing', async () => {
    const { session, folder, branch } = await lane('run_done');
    fleet.jobs.length = 0;
    await session.release({ rescue: false });
    expect(names()).toEqual(['snapshot']);
    expect(fleet.branch(url, branch)).toBe('');
    // redRun keeps a volume with unpushed work, as before.
    expect(existsSync(folder)).toBe(true);
    expect((await history('run_done')).rescue).toBeUndefined();
  });

  it('a lane that may not push keeps its volume and pushes nothing', async () => {
    const { session, folder, branch } = await lane('run_retain', { rescueOnRelease: 'retain' });
    fleet.jobs.length = 0;
    await session.release({ rescue: true });
    expect(session.rescue.map(r => r.status)).toEqual(['denied']);
    expect(describeRescue(session.rescue[0])).toBe('Not saved: this lane may not push; it stays on the kept volume.');
    expect(names()).toEqual(['snapshot']);
    expect(fleet.jobs[0].data.removeVolume).toBe(false);
    expect(fleet.branch(url, branch)).toBe('');
    expect(git(folder, 'show', 'HEAD:a.txt')).toBe('committed');
    expect(await recoverLanes(db!, deps())).toBeUndefined();
    expect(names()).toEqual(['snapshot']);
  });

  it('rescues after the engine restarted, whether it stopped during the lane or between ending and rescue', async () => {
    // Stopped between ending and rescue: the record was written, the attempt never ran.
    const first = await lane('run_between');
    const dying = { ...fleet.queue, hasWorkers: async () => { throw new Error('engine stopped'); } };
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
    expect(describeRescue(session.rescue[0])).toBe('Waiting for n1.');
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

  it('saves a folder where a merge stopped on a conflict', async () => {
    const { session, sh, branch } = await lane('run_conflict');
    await sh("printf 'main\\n' > a.txt && git commit -qam wip && git checkout -qb side HEAD~1 && printf 'side\\n' > a.txt && git add a.txt && git commit -qm side && git checkout -q - && (git merge side >/dev/null 2>&1; true)");
    await session.release({ rescue: true });
    expect(session.rescue[0].status).toBe('saved');
    expect(fleet.show(url, branch, 'a.txt')).toMatch(/<<<<<<<[\s\S]*>>>>>>>/);
  });

  it('never leaves the workspace held when the reopened runner does not answer', async () => {
    const { session } = await lane('run_silent');
    await session.release({ rescue: true });
    const broken = { ...deps(), connect: async () => { throw new Error('no answer'); } };
    await db!.collection('agentWorkspaces').updateOne(
      { workspaceId, 'checkoutHistory.runId': 'run_silent' },
      { $set: { 'checkoutHistory.$.rescue.0.status': 'waiting' } },
    );
    const [report] = await retryRescue(repo, broken, workspaceId, (await history('run_silent')).checkoutId);
    expect(report).toMatchObject({ status: 'failed', reason: 'the workspace did not answer' });
    expect((await repo.getWorkspace(workspaceId))!.activeCheckouts).toHaveLength(0);
    // The volume was kept for that failed rescue.
    expect(fleet.jobs.at(-1)!.data.removeVolume).toBe(false);
  });
});
