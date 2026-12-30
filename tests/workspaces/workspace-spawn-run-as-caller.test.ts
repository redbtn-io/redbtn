/**
 * The spawn job a delegated run enqueues.
 *
 * The producer half of run-as-caller (docs/RUN-AS-CALLER-DELEGATION-SPEC.md,
 * card 6aa9cc389cd36ab33ad10d76). `acquireWorkspace` never sees the run's
 * state: it keys every identity decision off the WORKSPACE DOCUMENT, so the fix
 * that matters is upstream — `workspace_for_repo` now creates the workspace
 * under the caller, and the spawn's `ownerUserId` and the GitHub App
 * installation follow for free. What this pins is that nothing on the spawn
 * path reintroduces the run owner, and that the audit marker rides along.
 *
 * The repository and the hub are faked the way `workspace-spawn-teardown.test.ts`
 * fakes them: no Mongo, no Redis, no network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { acquireWorkspace, type LifecycleQueue } from '../../src/lib/workspaces/WorkspaceLifecycle.js';
import type { Db } from 'mongodb';

const NODE = '10.100.0.7';
const WS = 'ws_delegated';
const OWNER = 'owner-user';
const CALLER = 'caller-user';

type Enqueued = { queueName: string; jobName: string; data: Record<string, unknown> };

const repo = vi.hoisted(() => ({
  checkoutWorkspace: vi.fn(),
  bindCheckoutRuntime: vi.fn(async () => {}),
  releaseWorkspace: vi.fn(async () => {}),
  setWorkspaceNode: vi.fn(async () => {}),
  clearWorkspaceNode: vi.fn(async () => {}),
  clearParkedCheckout: vi.fn(async () => {}),
  setParkedCheckout: vi.fn(async () => {}),
  renewWorkspaceLease: vi.fn(async () => {}),
}));

vi.mock('../../src/lib/workspaces/WorkspaceRepository.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    WorkspaceRepository: class {
      checkoutWorkspace = repo.checkoutWorkspace;
      bindCheckoutRuntime = repo.bindCheckoutRuntime;
      releaseWorkspace = repo.releaseWorkspace;
      setWorkspaceNode = repo.setWorkspaceNode;
      clearWorkspaceNode = repo.clearWorkspaceNode;
      clearParkedCheckout = repo.clearParkedCheckout;
      setParkedCheckout = repo.setParkedCheckout;
      renewWorkspaceLease = repo.renewWorkspaceLease;
    },
  };
});

/** The hub, recording which identity the producer asked it about. */
const hub = vi.hoisted(() => ({ asked: [] as (string | null | undefined)[] }));
vi.mock('../../src/lib/workspaces/github-installations.js', () => ({
  resolveGithubInstallation: vi.fn(async (userId: string, url: string) => {
    hub.asked.push(userId);
    return { installationId: url.endsWith('/api') ? 888 : userId === CALLER ? 777 : 111 };
  }),
}));

function fakeQueue(statuses?: unknown[]) {
  const jobs: Enqueued[] = [];
  const queue: LifecycleQueue = {
    async runJob(queueName, jobName, data) {
      jobs.push({ queueName, jobName, data });
      if (jobName === 'spawn') {
        return {
          ok: true,
          repos: statuses,
          nodeId: NODE,
          containerName: 'ws_delegated_chk1',
          volumeName: 'ws_delegated_data',
          installId: 'ws_delegated_chk1',
        };
      }
      return { ok: true };
    },
    async hasWorkers() {
      return true;
    },
  };
  return { queue, jobs };
}

const environments = { findByInstallId: async () => ({ environmentId: 'env_gateway' }) };

describe('acquireWorkspace on a delegated run', () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.stubEnv('INTERNAL_SERVICE_KEY', 'workspace-spawn-test-only');
    vi.clearAllMocks();
    hub.asked = [];
    // The workspace belongs to the CALLER: `workspace_for_repo` created it
    // under `resolveRunUserId`, which now prefers state.callerUserId.
    repo.checkoutWorkspace.mockImplementation(async () => ({
      workspace: {
        workspaceId: WS,
        userId: CALLER,
        version: 1,
        config: { gitRepoUrl: 'https://github.com/redbtn-io/webapp.git', gitBranch: 'beta' },
      },
      checkout: {
        checkoutId: 'chk1',
        runId: 'R1',
        installId: 'ws_delegated_chk1',
        mode: 'branch',
        checkoutKey: 'card-42',
        environmentId: 'env_minted',
        branch: 'red/card-42',
      },
    }));
  });

  it('refuses a different repository reported by the worker before binding the checkout', async () => {
    const { queue, jobs } = fakeQueue([{
      url: 'https://github.com/redbtn-io/renamed', branch: 'beta', path: '', updated: true, commit: 'abc1234',
    }]);
    await expect(acquireWorkspace({} as Db, { workspaceId: WS, runId: 'R1', workerId: 'w1' }, { queue, environments }))
      .rejects.toThrow(/renamed on GitHub/i);
    expect(repo.bindCheckoutRuntime).not.toHaveBeenCalled();
    expect(jobs[1].jobName).toBe('snapshot');
  });

  it('spawns scratch with the default branch', async () => {
    const current = await repo.checkoutWorkspace();
    current.workspace.config = { repos: [] };
    repo.checkoutWorkspace.mockResolvedValueOnce(current);
    const { queue, jobs } = fakeQueue();
    const session = await acquireWorkspace({} as Db, { workspaceId: WS, runId: 'R1', workerId: 'w1' }, { queue, environments });
    expect(jobs[0].data.gitBranch).toBe('main');
    expect(hub.asked).toEqual([]);
    await session.release({ skipSnapshot: true });
  });

  it('spawns as the CALLER, asks the hub about the CALLER, and marks the owner for audit only', async () => {
    const { queue, jobs } = fakeQueue();
    const session = await acquireWorkspace(
      {} as Db,
      { workspaceId: WS, runId: 'R1', workerId: 'w1', delegatedFromUserId: OWNER },
      { queue, environments } as never
    );
    const spawn = jobs.find((j) => j.jobName === 'spawn')!;
    expect(spawn.data.ownerUserId).toBe(CALLER);
    expect(spawn.data.delegatedFromUserId).toBe(OWNER);
    // The installation is the CALLER's — the owner's 111 never reaches the job.
    expect(hub.asked).toEqual([CALLER]);
    expect(spawn.data.githubInstallationId).toBe(777);
    expect(spawn.data.repos).toEqual([{ url: spawn.data.gitRepoUrl, branch: spawn.data.gitBranch, path: '', githubInstallationId: 777 }]);

    // …and the release job that closes the checkout carries the same marker.
    await session.release({ skipSnapshot: true });
    const snapshot = jobs.find((j) => j.jobName === 'snapshot')!;
    expect(snapshot.data.delegatedFromUserId).toBe(OWNER);
  });

  it.each(['branch', 'exclusive'])('sends every folder on %s spawn and release and retains independent statuses', async mode => {
    const repos = [
      { url: 'https://github.com/a/app', path: 'app', branch: 'dev' },
      { url: 'https://github.com/b/api', path: 'api', branch: 'main' },
    ];
    const statuses = [
      { ...repos[0], commit: '123abc', updated: true },
      { ...repos[1], commit: '456def', updated: false, note: 'Local edits were preserved.' },
    ];
    const current = await repo.checkoutWorkspace();
    current.workspace.config = { repos, hotIdleSeconds: 90 };
    current.checkout.mode = mode;
    repo.checkoutWorkspace.mockResolvedValueOnce(current);
    // Even if a worker echoes job-only fields, they must stay out of Mongo and the prompt.
    const { queue, jobs } = fakeQueue(statuses.map(status => ({ ...status, githubInstallationId: 12345 })));
    const session = await acquireWorkspace({} as Db, { workspaceId: WS, runId: 'R1', workerId: 'w1' }, { queue, environments });
    expect(hub.asked).toEqual([CALLER, CALLER]);
    expect(jobs[0].data.repos).toEqual([
      { ...repos[0], githubInstallationId: 777 }, { ...repos[1], githubInstallationId: 888 },
    ]);
    expect(jobs[0].data).not.toHaveProperty('githubInstallationIds');
    expect(jobs[0].data).not.toHaveProperty('gitRepoUrl');
    expect(jobs[0].data).not.toHaveProperty('gitBranch');
    expect(session.acquired.repos).toEqual(statuses);
    expect(repo.bindCheckoutRuntime).toHaveBeenCalledWith(WS, 'chk1', 'R1', expect.objectContaining({ repos: statuses }));
    await session.release({ skipSnapshot: mode === 'branch' });
    expect(jobs[1].data).toMatchObject({ repos, removeVolume: mode === 'branch' });
    if (mode === 'exclusive') expect(jobs[1].data.park).toBeDefined();
  });

  it('adds nothing at all to an undelegated run', async () => {
    const { queue, jobs } = fakeQueue();
    const session = await acquireWorkspace(
      {} as Db,
      { workspaceId: WS, runId: 'R1', workerId: 'w1' },
      { queue, environments } as never
    );
    const spawn = jobs.find((j) => j.jobName === 'spawn')!;
    expect(spawn.data.ownerUserId).toBe(CALLER);
    expect(spawn.data).not.toHaveProperty('delegatedFromUserId');
    await session.release({ skipSnapshot: true });
    expect(jobs.find((j) => j.jobName === 'snapshot')!.data).not.toHaveProperty('delegatedFromUserId');
  });
});
