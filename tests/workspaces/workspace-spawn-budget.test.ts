/**
 * How long a run waits for a workspace, and what happens when the machine it is
 * tied to cannot start one. Prod, 2026-12-28, run_1798494219256_6y5ne2: one
 * machine with a jammed disk took the spawn and the card failed five minutes
 * later while six others were free.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_QUEUE,
  WorkspaceSpawnError,
  acquireWorkspace,
  spawnTimeoutMs,
  workspaceNodeQueue,
  type LifecycleQueue,
} from '../../src/lib/workspaces/WorkspaceLifecycle.js';
import type { Db } from 'mongodb';

const NODE = '10.100.0.4';
const OTHER = '10.100.0.6';
const repo = vi.hoisted(() => ({ checkoutWorkspace: vi.fn() }));

vi.mock('../../src/lib/workspaces/WorkspaceRepository.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  WorkspaceRepository: class {
    checkoutWorkspace = repo.checkoutWorkspace;
    bindCheckoutRuntime = async () => {};
    releaseWorkspace = async () => {};
    setWorkspaceNode = async () => {};
    clearParkedCheckout = async () => {};
  },
}));
vi.mock('../../src/lib/workspaces/github-installations.js', () => ({
  resolveGithubInstallation: vi.fn(async () => ({ installationId: null })),
}));

type Job = { queueName: string; data: Record<string, any>; timeoutMs: number };

function setup(opts: { pinned?: boolean; mode?: 'branch' | 'exclusive'; pinFails?: boolean }) {
  repo.checkoutWorkspace.mockResolvedValue({
    workspace: {
      workspaceId: 'ws1', userId: 'u1', version: 1, config: {},
      ...(opts.pinned ? { nodeId: NODE, nodePinnedUntil: new Date(Date.now() + 3_600_000) } : {}),
    },
    checkout: { checkoutId: 'chk1', installId: 'ws1_chk1', mode: opts.mode ?? 'branch', checkoutKey: 'card-1', runId: 'R1' },
  });
  const jobs: Job[] = [];
  const queue: LifecycleQueue = {
    async runJob(queueName, jobName, data, timeoutMs) {
      if (jobName !== 'spawn') return { ok: true };
      jobs.push({ queueName, data, timeoutMs });
      if (opts.pinFails && queueName === workspaceNodeQueue(NODE)) throw new WorkspaceSpawnError('did not complete in time');
      return { ok: true, nodeId: OTHER, containerName: 'c', volumeName: 'v', installId: 'ws1_chk1' };
    },
    async hasWorkers() { return true; },
  };
  const run = (extra = {}) =>
    acquireWorkspace({} as Db, { workspaceId: 'ws1', runId: 'R1', workerId: 'w1', ...extra }, {
      queue, environments: { findByInstallId: async () => ({ environmentId: 'env1' }) },
    } as never);
  return { jobs, run };
}

describe('spawn budget', () => {
  beforeEach(() => { process.env.JWT_SECRET ??= 'test-secret'; });
  afterEach(() => { delete process.env.WORKSPACE_SPAWN_TIMEOUT_MS; });

  it('is ten minutes, set by env, and ignores nonsense', () => {
    expect(spawnTimeoutMs({})).toBe(600_000);
    expect(spawnTimeoutMs({ WORKSPACE_SPAWN_TIMEOUT_MS: '900000' })).toBe(900_000);
    expect(spawnTimeoutMs({ WORKSPACE_SPAWN_TIMEOUT_MS: '5' })).toBe(600_000);
  });

  it('tells the shared queue the budget, so redRun can split it across machines', async () => {
    const { jobs, run } = setup({});
    await run();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ queueName: WORKSPACE_QUEUE, timeoutMs: 600_000, data: { spawnTimeoutMs: 600_000 } });
    expect(jobs[0].data.deadlineAt).toBeUndefined();
  });

  it('lets the fleet choose when the pinned machine cannot start it', async () => {
    const { jobs, run } = setup({ pinned: true, pinFails: true });
    await run();
    expect(jobs.map((j) => j.queueName)).toEqual([workspaceNodeQueue(NODE), WORKSPACE_QUEUE]);
    expect(jobs[0].timeoutMs).toBe(300_000);
    expect(jobs[0].data.deadlineAt).toBeLessThan(Date.now() + 300_000);
    expect(jobs[1].data.checkoutId).toBe('chk1');
  });

  it('never moves the trunk or a machine the caller named', async () => {
    const trunk = setup({ pinned: true, pinFails: true, mode: 'exclusive' });
    await expect(trunk.run()).rejects.toThrow(WorkspaceSpawnError);
    expect(trunk.jobs).toHaveLength(1);
    const named = setup({ pinned: true, pinFails: true });
    await expect(named.run({ nodeId: NODE })).rejects.toThrow(WorkspaceSpawnError);
    expect(named.jobs).toHaveLength(1);
  });
});
