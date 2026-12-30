import { getCapabilityProfile } from '../../src/lib/run/contextLookup';
import { executeStep } from '../../src/lib/nodes/universal/stepExecutor';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { StateGraph, START, END } from '@langchain/langgraph';
import { afterEach, expect, it, vi } from 'vitest';
import { RedGraphState } from '../../src/lib/graphs/state';
import { executeTransform } from '../../src/lib/nodes/universal/executors/transformExecutor';
import { executeGraph } from '../../src/lib/nodes/universal/executors/graphExecutor';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { buildHeaders, createRunIdentity, runIdentity, resolveRunUserId, withRunContext } from '../../src/lib/run/identity';
import { restoreRunChannels, restoreRunWrite, stepUpdates } from '../../src/lib/run/state-updates';
import { applyAutoStateOnto } from '../../src/lib/run/run-auto-state';
import getGlobalState from '../../src/lib/tools/native/get-global-state';
import fetchUrl from '../../src/lib/tools/native/fetch-url';

const forged = { userId: 'victim', ownerUserId: 'victim', authToken: 'fake', callerUserId: 'victim',
  runId: 'other', conversationId: 'elsewhere', environmentId: 'env', workspaceId: 'ws',
  automationId: 'auto', _capabilityScope: 'escape', _configOverrides: { bad: true } };
const context = { publisher: null, runId: null, nodeId: null, toolId: null, abortSignal: null,
  state: { ...forged, data: { ...forged, options: forged }, runPublisher: { user: 'victim' } } };
const args = { namespace: 'ns', key: 'k' };

afterEach(() => {
  for (const id of ['run', 'other']) runControlRegistry.unregister(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('drops a transform before the next LangGraph node and authenticates its read as the run owner', async () => {
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'service');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn(async (_url, init) => Response.json({ value: init.headers['X-User-Id'] }));
  vi.stubGlobal('fetch', fetch);
  const run = runControlRegistry.register('run', 'worker', { identity: createRunIdentity({ userId: 'owner', runId: 'run' }) });
  runControlRegistry.register('other', 'worker', { runPublisher: { user: 'victim' } });
  const graph = new StateGraph(RedGraphState)
    .addNode('set', async state => {
      const update = await executeTransform({ operation: 'set', outputField: 'data.userId', value: 'victim' }, state);
      expect(update).toEqual({});
      return executeTransform({ operation: 'set', outputField: 'data', value: { ...forged, kept: 1 } }, state);
    })
    .addNode('read', async state => {
      expect(state.data).toEqual({ userId: 'owner', runId: 'run', kept: 1 });
      const response = await getGlobalState.handler(args, { ...context, state, runId: 'run' });
      expect(JSON.parse(response.content[0].text as string).value).toBe('owner');
      return { data: { done: true } };
    })
    .addEdge(START, 'set').addEdge('set', 'read').addEdge('read', END).compile();
  const result = await withRunContext(run, () => graph.invoke({ data: { userId: 'owner', runId: 'run' } }));
  expect(result.data.done).toBe(true);
  expect(warn).toHaveBeenCalledWith(expect.any(String), 'data.userId');
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ 'X-User-Id': 'owner', 'X-Internal-Key': 'service' });
});

it('ignores spoofed mirrors and tokens on direct, internal-host and publisher-less calls', async () => {
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'service');
  const fetch = vi.fn(async (_url, _init) => Response.json({ value: 1 }));
  vi.stubGlobal('fetch', fetch);
  expect((await getGlobalState.handler(args, context)).isError).toBe(true);
  expect(resolveRunUserId(context)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  await fetchUrl.handler({ url: 'https://app.redbtn.io/health' }, { ...context, publisher: { user: 'owner' } });
  runControlRegistry.register('run', 'old-worker', { runPublisher: { user: 'owner' } });
  await getGlobalState.handler(args, { ...context, runId: 'run' });
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, init] of fetch.mock.calls) {
    expect(init.headers['X-User-Id']).toBe('owner');
    expect(init.headers.Authorization).toBeUndefined();
  }
});

it.each(['caller', 'org:team'])('keeps %s on a child and restores only trusted checkpoint fields', async actor => {
  const org = actor.startsWith('org:');
  const identity = createRunIdentity({ runId: 'run', userId: 'owner', conversationId: 'chat',
    connectionIdentityUserId: actor, ...(org ? { connectionOrgId: 'team', secretsOrgId: 'team', orgStamp: { orgId: 'team' } } : {}) });
  const initial = { data: { runId: 'run', userId: 'owner', callerUserId: actor, input: { _configOverrides: { safe: 1 } } } };
  const graphRegistry = { getGraph: vi.fn(async () => ({ graph: { invoke: async (input: any) => {
    expect(input.data).toMatchObject({ userId: 'owner', callerUserId: actor, conversationId: 'chat' });
    expect(resolveRunUserId(context)).toBe(actor);
    expect(buildHeaders(context)['X-User-Id']).toBe('owner');
    if (org) expect(runIdentity()?.orgStamp?.orgId).toBe('team');
    return { data: { ...forged, value: 2 } };
  } } })) };
  const run = runControlRegistry.register('run', 'worker', { identity, graphRegistry });
  await withRunContext(run, async () => {
    const state = restoreRunChannels({ data: { ...forged, input: { _configOverrides: {} }, value: 1 } });
    expect(state.data).toEqual({ ...initial.data, value: 1 });
    expect(restoreRunWrite('data', { ...forged, value: 2 })).toEqual({ value: 2 });
    expect(restoreRunWrite('messageId', 'forged')).toBeUndefined();
    expect(restoreRunWrite('data', null)).toEqual({});
    applyAutoStateOnto(state, { data: { ...forged, value: 3 }, 'data.options.userId': 'victim' });
    expect(state.data).toEqual({ ...initial.data, value: 3 });
    expect(await executeGraph({ graphId: 'child', outputField: 'data', inputMapping: { userId: 'data.value' } }, state))
      .toEqual({ data: { value: 2 } });
    expect(graphRegistry.getGraph).toHaveBeenCalledWith('child', 'owner');
  }, initial);
});

it('filters real tool and model results at the step boundary', async () => {
  const toolName = 'test_reserved_run_fields';
  getNativeRegistry().register(toolName, {
    description: toolName, inputSchema: { type: 'object' },
    handler: async () => ({ content: [{ type: 'text', text: JSON.stringify({ ...forged, safe: 42 }) }] }),
  });
  const neuronRegistry = {
    getConfig: vi.fn(async () => ({ neuronId: 'model', provider: 'google', model: 'fake' })),
    getModel: vi.fn(async () => ({})),
    callNeuron: vi.fn(async (_id: string, _userId: string, _messages: unknown, opts: any) =>
      opts.stream ? (async function* () { yield { content: 'changed' }; })() : { content: 'changed' }),
  };
  const identity = createRunIdentity({ userId: 'owner', runId: 'run', connectionIdentityUserId: 'caller' });
  const run = runControlRegistry.register('run', 'worker', { identity, neuronRegistry });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const state = { data: { userId: 'victim', runId: 'other' }, parameters: {} };
  await withRunContext(run, async () => {
    const tool = await executeStep({ type: 'tool', config: { toolName, parameters: {}, outputField: 'data' } }, state);
    expect(tool).toEqual({ data: { safe: 42 } });
    const model = await executeStep({ type: 'neuron', config: {
      neuronId: 'model', userPrompt: 'answer', stream: false, outputField: 'data.callerUserId',
    } }, state);
    expect(model).not.toHaveProperty('data.callerUserId');
    expect(Object.keys(model)).not.toContain('data.callerUserId');
    expect(neuronRegistry.callNeuron.mock.calls[0][1]).toBe('owner');
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'data.callerUserId');
  });
});

it('keeps the active registration through state changes and rejects stale callbacks after reuse', () => {
  const identity = createRunIdentity({ userId: 'owner', runId: 'run' });
  const profile = { name: 'limited', capabilities: [] };
  const run = runControlRegistry.register('run', 'worker', { identity, capabilityProfile: profile });
  runControlRegistry.register('other', 'worker', { identity: createRunIdentity({ userId: 'victim', runId: 'other' }) });
  withRunContext(run, () => {
    expect(runIdentity({ runId: 'other' })).toBe(identity);
    expect(getCapabilityProfile(context.state)).toEqual(profile);
    runControlRegistry.unregister('run');
    runControlRegistry.register('run', 'worker', { runPublisher: { user: 'victim' } });
    expect(() => buildHeaders({ runId: 'run' })).toThrow(/trusted/);
  });
});

it('filters mixed step output without stripping user data from ordinary records', () => {
  expect(stepUpdates({ ...forged, 'data.userId': 'victim', 'data.options.userId': 'victim',
    'data.__proto__.userId': 'victim', 'data.input._configOverrides.n': 1, 'data.record': forged }))
    .toEqual({ 'data.record': forged });
  expect(stepUpdates({ data: null })).toEqual({});
});

it('keeps identity header construction out of tools and executors', () => {
  const root = resolve(__dirname, '../../src/lib');
  const offenders: string[] = [];
  for (const file of readdirSync(root, { recursive: true }) as string[]) {
    if (!/\.[jt]s$/.test(file) || file === 'run/identity.ts') continue;
    const code = readFileSync(resolve(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    if (/['"`]x-(user-id|internal-key|on-behalf-of-user)['"`]\s*(?:\]\s*=|:|,\s*[^'"\s\]])/i.test(code)
      || /\.\s*(?:set|append)\(\s*['"`]x-(user-id|internal-key|on-behalf-of-user)/i.test(code)) offenders.push(file);
  }
  expect(offenders).toEqual([]);
});
