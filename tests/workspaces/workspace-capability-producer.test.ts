import { withRunContext } from '../../src/lib/run/identity';
import { withGraphScope, withRunPublisher } from '../../src/lib/run/identity';
import { useRun } from '../setup/run';
useRun('user-cap');

/**
 * The workspace producer under a capability profile (engine 0.0.296).
 *
 *   - a profiled run needs workspace:execute on the workspace to check it out,
 *     and is refused BEFORE any container is acquired;
 *   - a successful checkout DERIVES exec:execute@<checkout env> for the run, so
 *     commands work inside the checkout and nowhere else, and the grant is
 *     dropped when the step releases the checkout;
 *   - exec:execute@* (legacy) and unprofiled runs behave as before.
 *
 * acquireWorkspace and the claude-code child are mocked; no DB, no Docker.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  acquired: 0,
  repos: [] as any[],
  prompt: '',
  agentConfig: {} as any,
  released: 0,
  inStep: [] as Array<{ allowed: boolean; other: boolean }>,
}));

vi.mock('../../src/lib/workspaces/WorkspaceLifecycle.js', async (orig) => {
  const m: any = await orig();
  return {
    ...m,
    acquireWorkspace: vi.fn(async () => {
      h.acquired++;
      return {
        environmentId: 'env_ws_checkout',
        acquired: {
          repos: h.repos,
          workspace: { workspaceId: 'ws_cap', userId: 'user-cap', name: 'github.com/Acme/app@beta', config: { gitRepoUrl: 'https://github.com/Acme/app.git', gitBranch: 'beta' } },
          checkout: { checkoutId: 'chk_cap', runId: 'run-cap', mode: 'branch', checkoutKey: 'card-1', branch: 'task/card-1' },
          environmentId: 'env_ws_checkout',
          nodeId: '10.100.0.5',
          containerName: 'ws_cap_chk',
          volumeName: 'ws_cap_data',
          installId: 'ws_ws_cap_chk',
          acquiredInMs: 1,
        },
        release: vi.fn(async () => {
          h.released++;
        }),
        startRenewing: vi.fn(),
        stopRenewing: vi.fn(),
      };
    }),
  };
});

vi.mock('../../src/lib/nodes/universal/executors/claudeCodeExecutor.js', async (orig) => {
  const m: any = await orig();
  return {
    ...m,
    runClaudeCodeStep: vi.fn(async (args: any) => {
      // What the CLI bridge would be allowed to do, judged mid-step.
      const { getCapabilityProfile } = await import('../../src/lib/run/contextLookup.js');
      const { enforceToolCapability } = await import('../../src/lib/permissions/enforce.js');
      const p = getCapabilityProfile(args.state);
      const tryEnv = (env: string) => {
        try {
          enforceToolCapability(p ?? null, 'run_command', { environmentId: env, command: 'ls' });
          return true;
        } catch {
          return false;
        }
      };
      h.agentConfig = args.config;
      h.prompt = args.state.data.ws.repositoryPrompt ?? '';
      h.inStep.push({ allowed: tryEnv('env_ws_checkout'), other: tryEnv('env_somewhere_else') });
      return { 'data.result': 'done' };
    }),
  };
});

import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor.js';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry.js';
import { getCapabilityProfile } from '../../src/lib/run/contextLookup.js';
import { enforceToolCapability } from '../../src/lib/permissions/enforce.js';
import { CapabilityDeniedError, type CapabilityProfile } from '../../src/lib/permissions/types.js';

const RUN = 'run-cap';

function makeState(): any {
  return {
    runId: RUN,
    userId: 'user-cap',
    neuronRegistry: {
      getConfig: vi.fn(async (id: string) => ({ id, neuronId: id, provider: 'claude-code', model: 'claude-code' })),
      getModel: vi.fn(async () => ({})),
      callNeuron: vi.fn(),
    },
    data: { workspaceId: 'ws_cap', checkoutKey: 'card-1', workspaceMode: 'branch' },
    parameters: {},
    workspaceDb: {
      collection: () => ({
        findOne: async () => ({
          workspaceId: 'ws_cap', userId: 'user-cap',
          name: 'github.com/Acme/app@beta',
          activeCheckouts: [],
          config: { gitRepoUrl: 'https://github.com/Acme/app.git', gitBranch: 'beta' },
        }),
      }),
    },
  };
}

const step: any = { neuronId: 'opus-5', outputField: 'data.result', userPrompt: 'do it' };

beforeEach(() => {
  h.acquired = 0;
  h.repos = [];
  h.released = 0;
  h.inStep = [];
});
afterEach(() => runControlRegistry.unregister(RUN));

describe('workspace producer + derived grants', () => {
  it('workspace:execute on the workspace: checkout proceeds, exec works in the checkout only, revoked on release', async () => {
    const profile: CapabilityProfile = { name: 'op', capabilities: [{ resource: 'workspace', actions: ['execute'], selector: 'github.com/acme/app@beta' }] };
    runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: profile });
    const state = makeState();
    await executeNeuron(step, state);
    expect(h.acquired).toBe(1);
    expect(h.inStep).toEqual([{ allowed: true, other: false }]);
    expect(h.released).toBe(1);
    // released -> the derived grant is gone
    expect(() =>
      enforceToolCapability(getCapabilityProfile({ runId: RUN, data: {} }), 'run_command', { environmentId: 'env_ws_checkout' }),
    ).toThrow(CapabilityDeniedError);
  });

  it('lends only the verified tools to the agent step alongside its checkout', async () => {
    const { EnvironmentLoans, resolveLoans } = await import('../../src/lib/permissions/environment-loans');
    const { EnvironmentTurns } = await import('../../src/lib/run/environment-turns');
    const { readFileSync } = await import('node:fs');
    const graph = JSON.parse(readFileSync('ops/run-agent/run-agent.graph.json', 'utf8'));
    const config = graph.nodes[0].config.steps.find((s: any) => s.type === 'neuron').config;
    const run = runControlRegistry.register(RUN, 'test', { runPublisher: { user: 'user-cap' }, neuronRegistry: makeState().neuronRegistry, capabilityProfile: graph.capabilities });
    const state = makeState();
    state.data.workspacePrep = { workspaceId: state.data.workspaceId };
    state.data.agentTools = ['run_command', 'read_file'];
    state.data.input = { use: ['some-other-environment'] };
    state.data.cfg = { neuronId: 'opus-5' };
    const targets = await resolveLoans(state.userId, ['Work'], [{
      name: 'Work', environmentId: 'env_work', installId: 'web', userId: state.userId, kind: 'browser',
    }], async () => 1);
    run.environmentLoans = new EnvironmentLoans(run, targets, new EnvironmentTurns({} as any, run.controller.signal, vi.fn()));
    const result = await withRunContext(run, () => executeNeuron(config, state));
    expect(h.agentConfig.tools).toEqual(expect.arrayContaining(['run_command', 'browser_navigate', 'browser_snapshot']));
    expect(h.agentConfig.tools).not.toContain('desktop_click');
    expect(h.agentConfig.systemPrompt).toContain('environmentId=env_work');
    expect(h.agentConfig.systemPrompt).not.toContain('some-other-environment');
    expect(h.agentConfig.systemPrompt).not.toContain('agentContext.boundary');
    expect(result['data._environmentUsage']).toEqual([]);
    expect(h.released).toBe(1);
  });

  it('binds a templated workspace to just the requesting neuron step', async () => {
    const state = makeState();
    delete state.data.workspaceId;
    state.data.selection = { id: 'ws_cap' };
    runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: {
      name: 'op', capabilities: [{ resource: 'workspace', actions: ['execute'], selector: 'ws_cap' }],
    } });
    await executeNeuron({ ...step, workspaceId: '{{state.data.selection.id}}' }, state);
    expect(h.acquired).toBe(1);
    expect(h.released).toBe(1);
    expect(state.data.workspaceId).toBeUndefined();
    expect(state.data.environmentId).toBeUndefined();
  });

  it('no workspace grant: refused before any container is acquired', async () => {
    const profile: CapabilityProfile = { name: 'op', capabilities: [{ resource: 'workspace', actions: ['execute'], selector: 'ws_other' }] };
    runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: profile });
    await expect(executeNeuron(step, makeState())).rejects.toThrow(/does not allow execute on workspace/);
    expect(h.acquired).toBe(0);
    expect(h.inStep).toEqual([]);
  });

  it('read-only on the workspace is not enough to check it out', async () => {
    const profile: CapabilityProfile = { name: 'op', capabilities: [{ resource: 'workspace', actions: ['read'], selector: 'ws_cap' }] };
    runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: profile });
    await expect(executeNeuron(step, makeState())).rejects.toThrow(/workspace/);
    expect(h.acquired).toBe(0);
  });

  it('legacy exec:execute@* keeps working unchanged', async () => {
    const profile: CapabilityProfile = { name: 'redboard-red', capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }] };
    runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: profile });
    await executeNeuron(step, makeState());
    expect(h.acquired).toBe(1);
    expect(h.inStep).toEqual([{ allowed: true, other: true }]);
  });

  it('an unprofiled run checks out as before and derives nothing (exec stays fail-closed for it)', async () => {
    runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry });
    await executeNeuron(step, makeState());
    expect(h.acquired).toBe(1);
    expect(h.inStep).toEqual([{ allowed: false, other: false }]);
  });
});

it('cannot derive exec from one repository in a multi-repository workspace', async () => {
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: {
    name: 'app', capabilities: [{ resource: 'workspace', actions: ['execute'], selector: 'acme/app' }],
  } });
  const state = makeState();
  state.workspaceDb.collection = () => ({ findOne: async () => ({
    workspaceId: 'ws_cap', userId: 'user-cap', activeCheckouts: [],
    config: { gitRepoUrl: 'https://github.com/acme/app', repos: [
      { url: 'https://github.com/acme/app', branch: 'beta', path: 'app' },
      { url: 'https://github.com/tools/api', branch: 'main', path: 'api' },
    ] },
  }) });
  await expect(executeNeuron(step, state)).rejects.toThrow(/does not allow execute/);
  expect(h.acquired).toBe(0);
});

it('supplies the repository locations, commits and stale checkout note to the agent', async () => {
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: {
    name: 'all', capabilities: [{ resource: 'workspace', actions: ['execute'], selector: 'ws_cap' }],
  } });
  h.repos = [
    { url: 'https://github.com/acme/app', branch: 'beta', path: 'web', commit: 'abcdef', updated: true },
    { url: 'https://github.com/tools/api', branch: 'main', path: 'api', commit: '123456', updated: false, note: 'Fetch failed. Files may be old.' },
  ];
  await executeNeuron(step, makeState());
  expect(h.prompt).toContain('/workspace/web (branch beta, commit abcdef)');
  expect(h.prompt).toContain('/workspace/api (branch main, commit 123456) — Fetch failed. Files may be old.');
});

const pair = [
  { url: 'https://github.com/acme/app', path: 'web', branch: 'beta', updated: true, commit: 'abc1234' },
  { url: 'https://github.com/tools/api', path: 'api', branch: 'main', updated: true, commit: 'def1234' },
];

it.each([0, 1, 2])('preserves a carried system message with %i repositories', async count => {
  const state = makeState();
  h.repos = pair.slice(0, count);
  const instruction = 'You are the coder. NEVER push to main.';
  state.messages = [{ role: 'system', content: instruction }, { role: 'user', content: 'hello' }];
  state.neuronRegistry.getConfig.mockResolvedValue({ provider: 'openai', model: 'example' });
  state.neuronRegistry.callNeuron.mockResolvedValue([{ content: 'ok' }]);
  await executeNeuron({ ...step, userPrompt: '{{state.messages}}' }, state);
  const message = state.neuronRegistry.callNeuron.mock.calls[0][2][0];
  expect(message.content).toContain(instruction);
  if (count < 2) expect(message.content).toBe(instruction);
  else expect(message.content).toContain('## Workspace repositories');
  expect(state.messages[0].content).toBe(instruction);
});

it('combines stored and current PRs when a new worker resumes the checkout', async () => {
  const { recordShippedPullRequest } = await import('../../src/lib/permissions/workspace-grants');
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry });
  const state = makeState();
  const prUrls = ['https://github.com/acme/app/pull/9', 'https://github.com/tools/api/pull/12'];
  const doc = {
    workspaceId: 'ws_cap', userId: 'user-cap', config: { repos: pair },
    activeCheckouts: [{ runId: RUN, checkoutId: 'chk_cap', environmentId: 'env_ws_checkout',
      leaseExpiresAt: new Date(Date.now() + 60000), repos: pair, prUrls: [prUrls[0]] }],
  };
  state.workspaceDb.collection = () => ({ findOne: async () => doc });
  recordShippedPullRequest(RUN, prUrls[1], { workspaceId: 'ws_cap', aliases: [], repo: 'tools/api' });
  const result = await executeNeuron(step, state);
  expect(result['data._shippedPrs']).toEqual(prUrls);
  expect(result['data.prUrls']).toEqual(prUrls);
  expect(result['data.prUrl']).toBe(prUrls[0]);
});

it('leaves a graph-owned data.prUrl alone after shipping a single repository', async () => {
  const { recordShippedPullRequest } = await import('../../src/lib/permissions/workspace-grants');
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry });
  const state = makeState();
  h.repos = [pair[0]];
  state.data.prUrl = 'graph-value';
  const url = 'https://github.com/acme/app/pull/9';
  recordShippedPullRequest(RUN, url, { workspaceId: 'ws_cap', aliases: [], repo: 'acme/app' });
  const result = await executeNeuron(step, state);
  expect(result['data._shippedPrs']).toEqual([url]);
  expect(result).not.toHaveProperty('data.prUrl');
  expect(result).not.toHaveProperty('data.prUrls');
});

it.each([false, true])('refuses a foreign workspace before spawn or join (held %s)', async held => {
  const state = makeState();
  state.data.callerUserId = 'user-cap';
  const doc = await state.workspaceDb.collection().findOne();
  if (held) doc.activeCheckouts.push({ runId: RUN, environmentId: 'env_ws_checkout', leaseExpiresAt: Date.now() + 60000 });
  state.workspaceDb.collection = () => ({ findOne: async () => doc });
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry, capabilityProfile: {
    name: 'repo', capabilities: [{ resource: 'workspace', actions: ['execute'], selector: 'acme/app' }],
  } });
  await expect(withRunPublisher({ user: 'user-cap', connectionIdentityUserId: 'another-user' },
    () => executeNeuron(step, state))).rejects.toThrow(/not found/i);
  expect(h.acquired).toBe(0);
  expect(h.inStep).toEqual([]);
});

it('retains access for an org run acting as its workspace principal', async () => {
  const state = makeState();
  state.userId = 'org:team';
  const doc = await state.workspaceDb.collection().findOne();
  state.workspaceDb.collection = () => ({ findOne: async () => ({ ...doc, userId: 'org:team' }) });
  await withRunPublisher({ user: 'org:team' }, () => executeNeuron(step, state));
  expect(h.acquired).toBe(1);
});

it('checks the actual held list before deriving exec for a narrower subgraph', async () => {
  const { setSubgraphProfile, clearSubgraphProfile } = await import('../../src/lib/run/contextLookup');
  const state = makeState();
  const secret = { ...pair[0], path: 'secret', url: 'https://github.com/private/secret' };
  const mine = { runId: RUN, checkoutId: 'chk_cap', environmentId: 'env_ws_checkout',
    leaseExpiresAt: Date.now() + 60000, repos: [...pair, secret] };
  state.workspaceDb.collection = () => ({ findOne: async () => ({
    workspaceId: 'ws_cap', userId: state.userId, config: { repos: pair }, activeCheckouts: [mine],
  }) });
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry });
  setSubgraphProfile('child', { name: 'narrow', capabilities: ['acme/app', 'tools/api'].map(selector => ({
    selector, resource: 'workspace', actions: ['execute'],
  })) });
  try {
    await withGraphScope('child', async () => {
      await expect(executeNeuron(step, state)).rejects.toThrow(/private\/secret/);
      expect(() => enforceToolCapability(getCapabilityProfile(state), 'run_command', { environmentId: mine.environmentId }))
        .toThrow(CapabilityDeniedError);
    });
  } finally {
    clearSubgraphProfile('child');
  }
});

it('preserves all carried system text blocks in the multi-repository prompt', async () => {
  const state = makeState();
  h.repos = pair;
  state.messages = [{ role: 'system', content: [
    { type: 'text', text: 'You are the coder.' }, { type: 'text', text: 'NEVER push to main.' },
  ] }, { role: 'user', content: 'hello' }];
  state.neuronRegistry.getConfig.mockResolvedValue({ provider: 'openai', model: 'example' });
  state.neuronRegistry.callNeuron.mockResolvedValue([{ content: 'ok' }]);
  await executeNeuron({ ...step, userPrompt: '{{state.messages}}' }, state);
  const prompt = state.neuronRegistry.callNeuron.mock.calls[0][2][0].content;
  expect(prompt).toMatch(/You are the coder\.[\s\S]*NEVER push to main\.[\s\S]*## Workspace repositories/);
  expect(prompt).not.toContain('[object Object]');
});

it('keeps ship order across two singleton workspaces without setting data.prUrl', async () => {
  const { recordShippedPullRequest } = await import('../../src/lib/permissions/workspace-grants');
  runControlRegistry.register(RUN, 'test', { neuronRegistry: makeState().neuronRegistry });
  const state = makeState();
  const first = 'https://github.com/tools/api/pull/12';
  const second = 'https://github.com/acme/app/pull/9';
  const doc = await state.workspaceDb.collection().findOne();
  doc.checkoutHistory = [{ runId: RUN, prUrls: [second] }];
  state.workspaceDb.collection = () => ({ findOne: async () => doc });
  recordShippedPullRequest(RUN, first, { workspaceId: 'ws_other', aliases: [], repo: 'tools/api' });
  recordShippedPullRequest(RUN, second, { workspaceId: 'ws_cap', aliases: [], repo: 'acme/app' });
  const result = await executeNeuron(step, state);
  expect(result['data._shippedPrs']).toEqual([first, second]);
  expect(result['data.prUrl']).toBeUndefined();
  expect(result['data.prUrls']).toBeUndefined();
});
