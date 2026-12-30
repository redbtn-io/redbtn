/**
 * workspace_get / workspace_task / get_workspace_task (engine 0.0.296).
 *
 * run() is mocked: these tests pin what workspace_task hands the child run
 * (graph, identity, the DERIVED profile) and how get_workspace_task reports a
 * task's state. No DB, no Redis, no LLM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ runCalls: [] as any[] }));

vi.mock('../../src/functions/run', async (orig) => {
  const m: any = await orig();
  return {
    ...m,
    run: vi.fn(async (_red: any, input: any, options: any) => {
      h.runCalls.push({ input, options });
      return { runId: options.runId, status: 'completed' };
    }),
  };
});

import { StateGraph, START, END } from '@langchain/langgraph';
import { RedGraphState } from '../../src/lib/graphs/state';
import workspaceTask from '../../src/lib/tools/native/workspace-task';
import getWorkspaceTask from '../../src/lib/tools/native/get-workspace-task';
import workspaceGet from '../../src/lib/tools/native/workspace-get';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { deriveWorkspaceTaskProfile, WORKSPACE_TASK_GRAPH_ID } from '../../src/lib/workspaces/workspace-task-contract';
import type { CapabilityProfile } from '../../src/lib/permissions/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const RUN = 'run_parent_op';
const OWNER = 'user_owner';
const WS_DOC = {
  workspaceId: 'ws_1',
  userId: OWNER,
  name: 'github.com/Acme/app@beta',
  config: { gitRepoUrl: 'https://github.com/Acme/app.git', gitBranch: 'beta' },
  activeCheckouts: [
    { checkoutId: 'c1', checkoutKey: 'task-1', mode: 'branch', branch: 'task/x', runId: 'run_child_1', environmentId: 'env_1', createdAt: new Date(), leaseExpiresAt: new Date(Date.now() + 600_000), pr: { url: 'https://github.com/Acme/app/pull/5' } },
    { checkoutId: 'c0', checkoutKey: 'old', mode: 'branch', branch: 'b', runId: 'run_old', environmentId: 'env_0', createdAt: new Date(), leaseExpiresAt: new Date(Date.now() - 1000) },
  ],
  checkoutHistory: [{ checkoutKey: 'task-0', branch: 'task/y', runId: 'run_child_0', acquiredAt: new Date(), releasedAt: new Date(), pr: { url: 'https://github.com/Acme/app/pull/4', mergedSha: 'abc' } }],
};

function services() {
  return { graphRegistry: { getConfig: vi.fn(async (id: string) => ({ graphId: id })) }, neuronRegistry: {}, memory: {} };
}

function ctx(redisState: Record<string, unknown> = {}): Any {
  const redis = { get: vi.fn(async (k: string) => (k in redisState ? JSON.stringify(redisState[k]) : null)) };
  return {
    runId: RUN,
    toolId: 't',
    publisher: { redis, user: OWNER },
    state: {
      runId: RUN,
      userId: OWNER,
      _graphRegistry: { getConfig: vi.fn(async (id: string) => ({ graphId: id })) },
      neuronRegistry: {},
      memory: {},
      data: { runId: RUN },
      workspaceDb: {
        collection: (name: string) => ({
          findOne: async (q: Any) => {
            if (name === 'agentWorkspaces' || name === 'workspaces' || !name.includes('run')) {
              if (q?.workspaceId && q.workspaceId !== WS_DOC.workspaceId) return null;
              return WS_DOC;
            }
            return null;
          },
        }),
      },
    },
  };
}

function body(res: Any): Any {
  return JSON.parse(res.content[0].text);
}

beforeEach(() => {
  h.runCalls = [];
});
afterEach(() => runControlRegistry.unregister(RUN));

describe('workspace_get', () => {
  it('respects shadow mode and preserves the scratch response', async () => {
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: { name: 'empty', capabilities: [] } });
    const c = ctx();
    c.state.workspaceDb.collection = () => ({ findOne: async () => ({ ...WS_DOC, config: { repos: [] } }) });
    vi.stubEnv('PERMISSIONS_SHADOW', 'true');
    try {
      const result = body(await workspaceGet.handler({ workspaceId: 'ws_1' }, c));
      expect(result).toMatchObject({ repo: null, baseBranch: 'main' });
      expect(result).not.toHaveProperty('repos');
      expect(result.activeCheckouts[0]).not.toHaveProperty('prUrls');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns config, live checkouts (expired ones dropped) and recent ships', async () => {
    const res = await workspaceGet.handler({ workspaceId: 'ws_1' }, ctx());
    expect(res.isError).toBeFalsy();
    const b = body(res);
    expect(b).toMatchObject({ workspaceId: 'ws_1', repo: 'https://github.com/Acme/app.git', baseBranch: 'beta' });
    expect(b).not.toHaveProperty('repos');
    expect(b.recentShips[0]).not.toHaveProperty('prUrls');
    expect(b.activeCheckouts).toHaveLength(1);
    expect(b.activeCheckouts[0]).toMatchObject({ checkoutKey: 'task-1', runId: 'run_child_1', environmentId: 'env_1', pr: { url: 'https://github.com/Acme/app/pull/5' } });
    expect(b.recentShips[0].pr).toEqual({ url: 'https://github.com/Acme/app/pull/4', mergedSha: 'abc' });
  });

  it("another user's workspace reads as not found", async () => {
    const c = ctx();
    c.state.userId = 'someone_else';
    c.publisher.user = 'someone_else';
    const res = await workspaceGet.handler({ workspaceId: 'ws_1' }, c);
    expect(res.isError).toBe(true);
    expect(body(res).code).toBe('NOT_FOUND');
  });
});

describe('workspace_task', () => {
  const work: CapabilityProfile = { name: 'op', capabilities: [{ resource: 'workspace', actions: ['read', 'execute'], selector: 'ws_1' }] };
  const ship: CapabilityProfile = { name: 'op', capabilities: [{ resource: 'workspace', actions: ['read', 'execute', 'write'], selector: 'ws_1' }] };

  it('starts a child run of the worker graph as the owner, with a derived profile, and returns at once', async () => {
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: work });
    const res = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'Fix the login redirect' }, ctx());
    expect(res.isError).toBeFalsy();
    const b = body(res);
    expect(b.runId).toMatch(/^run_/);
    expect(b.checkoutKey).toMatch(/^task-/);
    expect(b).toMatchObject({ workspaceId: 'ws_1', ship: false, status: 'queued' });
    await Promise.resolve();
    expect(h.runCalls).toHaveLength(1);
    const { input, options } = h.runCalls[0];
    expect(options).toMatchObject({ userId: OWNER, graphId: WORKSPACE_TASK_GRAPH_ID, runId: b.runId, stream: false });
    expect(input).not.toHaveProperty('repos');
    expect(input).not.toHaveProperty('shipRepos');
    expect(options.connectionIdentityUserId).toBeUndefined();
    expect(options.capabilityProfileOverride).toEqual(deriveWorkspaceTaskProfile('ws_1', false));
    expect(input).toMatchObject({ workspaceId: 'ws_1', brief: 'Fix the login redirect', ship: false, base: 'beta', checkoutKey: b.checkoutKey, parentRunId: RUN });
  });

  it('ship:true needs workspace:write — and then the child may ship into the workspace base (never control)', async () => {
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: work });
    const denied = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', ship: true }, ctx());
    expect(denied.isError).toBe(true);
    expect(body(denied).code).toBe('FORBIDDEN');
    expect(h.runCalls).toHaveLength(0);

    runControlRegistry.unregister(RUN);
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: ship });
    const ok = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', ship: true }, ctx());
    expect(ok.isError).toBeFalsy();
    const prof = h.runCalls[0].options.capabilityProfileOverride as CapabilityProfile;
    expect(prof.capabilities).toEqual([{ resource: 'workspace', actions: ['read', 'execute', 'write'], selector: 'ws_1' }]);
    expect(JSON.stringify(prof.capabilities)).not.toMatch(/"control"|"state"|"knowledge"|"exec"/);
    expect(h.runCalls[0].input.base).toBe('beta');
  });

  it('ship:true into ANOTHER base needs write on <o>/<r>@<base> — the ws_ id grant is not enough', async () => {
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: ship });
    const denied = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', ship: true, base: 'main' }, ctx());
    expect(denied.isError).toBe(true);
    expect(body(denied).code).toBe('FORBIDDEN');
    expect(body(denied).error).toMatch(/workspace:write on 'acme\/app@main'/);
    expect(h.runCalls).toHaveLength(0);
    // naming the workspace base explicitly is fine
    expect((await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', ship: true, base: 'beta' }, ctx())).isError).toBeFalsy();
    // ship:false never opens a PR, so its base is not gated
    expect((await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', base: 'main' }, ctx())).isError).toBeFalsy();
    expect(h.runCalls).toHaveLength(2);

    runControlRegistry.unregister(RUN);
    const shipMain: CapabilityProfile = {
      name: 'op',
      capabilities: [...ship.capabilities, { resource: 'workspace', actions: ['write'], selector: 'github.com/Acme/app@main' }],
    };
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: shipMain });
    h.runCalls = [];
    const ok = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', ship: true, base: 'main' }, ctx());
    expect(ok.isError).toBeFalsy();
    // the child may open a PR into exactly that base, and no other
    expect((h.runCalls[0].options.capabilityProfileOverride as CapabilityProfile).capabilities).toEqual([
      { resource: 'workspace', actions: ['read', 'execute', 'write'], selector: 'ws_1' },
      { resource: 'workspace', actions: ['write'], selector: 'acme/app@main' },
    ]);
    expect(h.runCalls[0].input.base).toBe('main');
  });

  it('legacy exec:execute@* and workspace:write@* may ship into any base', async () => {
    for (const prof of [
      { name: 'legacy', capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }] },
      { name: 'wild', capabilities: [{ resource: 'workspace', actions: ['read', 'execute', 'write'], selector: '*' }] },
    ] as CapabilityProfile[]) {
      runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: prof });
      const r = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', ship: true, base: 'main' }, ctx());
      expect(r.isError, prof.name).toBeFalsy();
      runControlRegistry.unregister(RUN);
    }
  });

  it('keeps the parent run-as-caller delegation', async () => {
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: work });
    const c = ctx();
    c.publisher.connectionIdentityUserId = 'user_caller';
    c.publisher.secretsIdentity = 'owner';
    c.state.data.secretsIdentity = 'owner';
    WS_DOC.userId = 'user_caller';
    try {
      const res = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x' }, c);
      expect(res.isError).toBeFalsy();
      expect(h.runCalls[0].options).toMatchObject({ userId: OWNER, connectionIdentityUserId: 'user_caller', secretsIdentity: 'owner' });
    } finally {
      WS_DOC.userId = OWNER;
    }
  });

  it('propagates the caller that survives a compiled graph state round trip', async () => {
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: work });
    const c = ctx();
    const callerUserId = 'delegated-user';
    c.publisher.connectionIdentityUserId = callerUserId;
    c.publisher.secretsIdentity = 'owner';
    c.state.workspaceDb.collection = () => ({ findOne: async () => ({ ...WS_DOC, userId: callerUserId }) });
    const graph = new StateGraph(RedGraphState)
      .addNode('task', async (state: Any) => {
        expect(state.callerUserId).toBeUndefined();
        expect(state.data.callerUserId).toBe(callerUserId);
        const result = await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'fix' }, {
          ...c, state: { ...c.state, data: state.data },
        });
        return { data: { taskStatus: body(result).status } };
      })
      .addEdge(START, 'task').addEdge('task', END).compile();
    const result = await graph.invoke({
      callerUserId, data: { runId: RUN, userId: OWNER, callerUserId, secretsIdentity: 'owner' },
    } as Any);
    expect(result.data.taskStatus).toBe('queued');
    expect(h.runCalls[0].options).toMatchObject({
      userId: OWNER, connectionIdentityUserId: callerUserId, secretsIdentity: 'owner',
    });
  });

  it('refuses unprofiled parents, foreign workspaces and bad input', async () => {
    runControlRegistry.register(RUN, 'w', services());
    expect(body(await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x' }, ctx())).code).toBe('FORBIDDEN');
    runControlRegistry.unregister(RUN);
    runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: work });
    expect(body(await workspaceTask.handler({ workspaceId: 'ws_nope', brief: 'x' }, ctx())).code).toBe('NOT_FOUND');
    expect(body(await workspaceTask.handler({ workspaceId: 'ws_1', brief: '' }, ctx())).code).toBe('VALIDATION');
    expect(body(await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'x', base: 'bad branch' }, ctx())).code).toBe('VALIDATION');
    expect(h.runCalls).toHaveLength(0);
  });
});

describe('get_workspace_task', () => {
  const now = Date.now();
  const mk = (over: Record<string, unknown>) => ({ graphId: WORKSPACE_TASK_GRAPH_ID, userId: OWNER, input: { workspaceId: 'ws_1' }, startedAt: now - 60_000, ...over });

  it('maps run state to a compact status', async () => {
    const states = {
      'run:run_queued1': mk({ status: 'running' }),
      'run:run_neverran': mk({ status: 'running', startedAt: now - 20 * 60_000 }),
      'run:run_working1': mk({ status: 'running', lastProgressAt: new Date(now - 30_000).toISOString(), graph: { executionPath: ['task'] } }),
      'run:run_stale01': mk({ status: 'running', lastProgressAt: new Date(now - 20 * 60_000).toISOString(), graph: { executionPath: ['task'] } }),
      'run:run_shipped1': mk({ status: 'completed', tools: [{ toolName: 'workspace_ship', result: { content: [{ type: 'text', text: '{"prUrl":"https://github.com/Acme/app/pull/9"}' }] } }], output: { content: 'Shipped the fix.' } }),
      'run:run_complete1': mk({ status: 'completed', output: { content: 'Done, nothing to ship.' } }),
      'run:run_failed01': mk({ status: 'error', error: 'boom' }),
      'run:run_interrupt1': mk({ status: 'interrupted' }),
      'run:run_foreign': { ...mk({ status: 'completed' }), userId: 'other' },
      'run:run_othergraph': { ...mk({ status: 'completed' }), graphId: 'something-else' },
    };
    const c = ctx(states);
    const status = async (runId: string) => body(await getWorkspaceTask.handler({ runId }, c));
    expect((await status('run_queued1')).status).toBe('queued');
    // killed before its first heartbeat: not "queued" forever
    expect((await status('run_neverran')).status).toBe('interrupted');
    expect((await status('run_working1')).status).toBe('working');
    expect((await status('run_stale01')).status).toBe('interrupted');
    const s = await status('run_shipped1');
    expect(s).toMatchObject({ status: 'shipped', prUrl: 'https://github.com/Acme/app/pull/9', summary: 'Shipped the fix.' });
    expect((await status('run_complete1')).status).toBe('completed');
    expect(await status('run_failed01')).toMatchObject({ status: 'failed', error: 'boom' });
    expect((await status('run_interrupt1')).status).toBe('interrupted');
    expect((await status('run_foreign')).code).toBe('NOT_FOUND');
    expect((await status('run_othergraph')).code).toBe('NOT_FOUND');
  });

  it('hides another delegated caller’s task even under the same automation owner', async () => {
    const c = ctx({ 'run:run_child_1': mk({ status: 'completed' }) });
    c.publisher.connectionIdentityUserId = 'different_caller';
    const result = body(await getWorkspaceTask.handler({ runId: 'run_child_1' }, c));
    expect(result.code).toBe('NOT_FOUND');
    expect(result).not.toHaveProperty('prUrl');
  });

  it('falls back to the PR recorded on the workspace checkout', async () => {
    const c = ctx({ 'run:run_child_1': mk({ status: 'completed' }) });
    expect(body(await getWorkspaceTask.handler({ runId: 'run_child_1' }, c))).toMatchObject({ status: 'shipped', prUrl: 'https://github.com/Acme/app/pull/5' });
  });

  it('rejects a malformed run id', async () => {
    expect(body(await getWorkspaceTask.handler({ runId: 'x; drop' }, ctx())).code).toBe('VALIDATION');
  });
});


it('exposes all repositories, delegates only authorized pushes and preserves every PR URL', async () => {
  const repos = [
    { url: 'https://github.com/a/app', path: 'web', branch: 'beta' },
    { url: 'https://github.com/b/api', path: 'server', branch: 'main' },
  ];
  const c = ctx();
  c.state.workspaceDb.collection = () => ({ findOne: async () => ({ ...WS_DOC, config: { repos } }) });
  runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: {
    name: 'partial', capabilities: [
      { resource: 'workspace', actions: ['read', 'execute'], selector: 'a/app' },
      { resource: 'workspace', actions: ['read', 'execute', 'write'], selector: 'b/api' },
    ],
  } });
  expect(body(await workspaceGet.handler({ workspaceId: 'ws_1' }, c))).toMatchObject({ repos, repo: null, baseBranch: null });
  const request = { workspaceId: 'ws_1', brief: 'Update both', ship: true };
  expect(body(await workspaceTask.handler(request, c)).code).toBe('FORBIDDEN');
  expect(h.runCalls).toHaveLength(0);
  runControlRegistry.unregister(RUN);
  runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: {
    name: 'full', capabilities: ['a/app', 'b/api'].map(selector => ({
      resource: 'workspace', actions: ['read', 'execute', 'write'], selector,
    })),
  } });
  const res = await workspaceTask.handler(request, c);
  expect(body(res).status).toBe('queued');
  const { input, options } = h.runCalls[0];
  expect(input).toMatchObject({ repos, base: null, shipRepos: ['a/app', 'b/api'] });
  expect(options.capabilityProfileOverride.capabilities).toEqual([
    { resource: 'workspace', actions: ['read', 'execute', 'write'], selector: 'a/app@beta' },
    { resource: 'workspace', actions: ['read', 'execute', 'write'], selector: 'b/api@main' },
  ]);

  const prUrls = ['https://github.com/b/api/pull/7', 'https://github.com/a/app/pull/19'];
  const status = await getWorkspaceTask.handler({ runId: 'run_multi' }, ctx({
    'run:run_multi': {
      graphId: WORKSPACE_TASK_GRAPH_ID, userId: OWNER, status: 'completed', input,
      tools: [...prUrls, prUrls[0]].map(prUrl => ({ toolName: 'workspace_ship', result: { prUrl } })),
    },
  }));
  expect(body(status)).toMatchObject({ status: 'shipped', prUrls, prUrl: prUrls[0] });
});

it('reports the newest singleton PR after two pushes', async () => {
  const tools = [9, 12].map(number => ({
    toolName: 'workspace_ship', result: { prUrl: 'https://github.com/a/app/pull/' + number },
  }));
  const c = ctx({ 'run:run_twice': {
    graphId: WORKSPACE_TASK_GRAPH_ID, userId: OWNER, status: 'completed', input: { workspaceId: 'ws_1' }, tools,
  } });
  const result = body(await getWorkspaceTask.handler({ runId: 'run_twice' }, c));
  expect(result.prUrl).toBe(tools[1].result.prUrl);
  expect(result).not.toHaveProperty('prUrls');
});

it('reports stored checkout PRs first after retry, including archived runs', async () => {
  const runId = 'run_retry';
  const prUrls = ['https://github.com/a/app/pull/9', 'https://github.com/b/api/pull/12'];
  const run = { graphId: WORKSPACE_TASK_GRAPH_ID, userId: OWNER, status: 'completed',
    input: { workspaceId: 'ws_1' }, output: { data: { prUrls: [prUrls[1]] } } };
  for (const archived of [false, true]) {
    const c = ctx(archived ? {} : { 'run:run_retry': run });
    c.state.workspaceDb.collection = (name: string) => ({ findOne: async () => name === 'runEvents' ? run : {
      ...WS_DOC, [archived ? 'checkoutHistory' : 'activeCheckouts']: [{ runId, prUrls, pr: { url: prUrls[1] } }],
    } });
    expect(body(await getWorkspaceTask.handler({ runId }, c))).toMatchObject({ prUrls, prUrl: prUrls[0] });
  }
});

it('starts a singleton task in permission shadow mode', async () => {
  runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: { name: 'empty', capabilities: [] } });
  vi.stubEnv('PERMISSIONS_SHADOW', 'true');
  try {
    expect(body(await workspaceTask.handler({ workspaceId: 'ws_1', brief: 'fix' }, ctx())).status).toBe('queued');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps credentials out of workspace reads and child input, and returns validation errors', async () => {
  runControlRegistry.register(RUN, 'w', { ...services(), capabilityProfile: {
    name: 'work', capabilities: [{ resource: 'workspace', selector: 'ws_1', actions: ['execute', 'read'] }],
  } });
  const c = ctx();
  const config: Any = { gitRepoUrl: 'https://user:secret-value@github.com/Acme/app.git' };
  c.state.workspaceDb.collection = () => ({ findOne: async () => ({ ...WS_DOC, config }) });
  const task = () => workspaceTask.handler({ workspaceId: 'ws_1', brief: 'fix' }, c);
  const read = body(await workspaceGet.handler({ workspaceId: 'ws_1' }, c));
  expect(read.repo).toBe('https://github.com/Acme/app.git');
  expect(body(await task()).status).toBe('queued');
  expect(JSON.stringify(h.runCalls)).not.toContain('secret-value');
  config.repos = [{ url: 'invalid' }];
  expect((await task()).isError).toBe(true);
});
