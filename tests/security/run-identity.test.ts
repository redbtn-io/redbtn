import { executeConditional } from '../../src/lib/nodes/universal/executors/conditionalExecutor';
import { renderTemplateAsync } from '../../src/lib/nodes/universal/templateRenderer';
import { ParserExecutor } from '../../src/lib/nodes/universal/executors/parserExecutor';
import { getConnectionManager } from '../../src/lib/run/contextLookup';
import { inputData } from '../../src/lib/run/input-data';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { ObjectId } from 'mongodb';
import { getCapabilityProfile, getRunPublisher } from '../../src/lib/run/contextLookup';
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
import { buildHeaders, createRunIdentity, runIdentity, resolveRunUserId, withDispatcher, withRunContext, withRunPublisher } from '../../src/lib/run/identity';
import { restoreRunChannels, restoreRunWrite, checkOutputField, stepUpdates } from '../../src/lib/run/state-updates';
import { applyAutoStateOnto } from '../../src/lib/run/run-auto-state';
import getGlobalState from '../../src/lib/tools/native/get-global-state';
import fetchUrl from '../../src/lib/tools/native/fetch-url';

const forged = { userId: 'victim', ownerUserId: 'victim', authToken: 'fake', callerUserId: 'victim',
  runId: 'other', conversationId: 'elsewhere', environmentId: 'env', workspaceId: 'ws',
  automationId: 'auto' };
const internal = { _capabilityScope: 'escape', _configOverrides: { bad: true } };
const context = { publisher: null, runId: null, nodeId: null, toolId: null, abortSignal: null,
  state: { ...forged, data: { ...forged, options: forged }, runPublisher: { user: 'victim' } } };
const args = { namespace: 'ns', key: 'k' };

afterEach(() => {
  for (const id of ['run', 'other']) runControlRegistry.unregister(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('preserves application data into the next LangGraph node and authenticates its read as the run owner', async () => {
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'service');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn(async (_url, init) => Response.json({ value: init.headers['X-User-Id'] }));
  vi.stubGlobal('fetch', fetch);
  const run = runControlRegistry.register('run', 'worker', { identity: createRunIdentity({ userId: 'owner', runId: 'run' }) });
  runControlRegistry.register('other', 'worker', { runPublisher: { user: 'victim' } });
  const graph = new StateGraph(RedGraphState)
    .addNode('set', async state => {
      const update = await executeTransform({ operation: 'set', outputField: 'data.userId', value: 'victim' }, state);
      expect(update).toEqual({ 'data.userId': 'victim' });
      return executeTransform({ operation: 'set', outputField: 'data', value: { ...forged, kept: 1 } }, state);
    })
    .addNode('read', async state => {
      expect(state.data).toEqual({ ...forged, kept: 1 });
      const response = await getGlobalState.handler(args, { ...context, state, runId: 'run' });
      expect(JSON.parse(response.content[0].text as string).value).toBe('owner');
      return { data: { done: true } };
    })
    .addEdge(START, 'set').addEdge('set', 'read').addEdge('read', END).compile();
  const result = await withRunContext(run, () => graph.invoke({ data: { userId: 'owner', runId: 'run' } }));
  expect(result.data.done).toBe(true);
  expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/reserved field/), expect.anything());
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ 'X-User-Id': 'owner', 'X-Internal-Key': 'service' });
});

it('ignores mirrors and tokens when a publisher or a registered run supplies the owner', async () => {
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'service');
  const fetch = vi.fn(async (_url, _init) => Response.json({ value: 1 }));
  vi.stubGlobal('fetch', fetch);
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
    expect(input.data).toMatchObject({ userId: 3, callerUserId: actor, conversationId: 'chat' });
    expect(resolveRunUserId(context)).toBe(actor);
    expect(buildHeaders(context)['X-User-Id']).toBe('owner');
    if (org) expect(runIdentity()?.orgStamp?.orgId).toBe('team');
    return { data: { ...forged, value: 2 } };
  } } })) };
  const run = runControlRegistry.register('run', 'worker', { identity, graphRegistry });
  await withRunContext(run, async () => {
    const state = restoreRunChannels({ data: { ...forged, ...internal, input: { _configOverrides: {} }, value: 1 } });
    expect(state.data).toEqual({ ...forged, input: initial.data.input, value: 1 });
    expect(restoreRunWrite('data', { ...forged, ...internal, value: 2 })).toEqual({ ...forged, value: 2 });
    expect(restoreRunWrite('messageId', 'forged')).toBe('forged');
    expect(restoreRunWrite('data', null)).toEqual({});
    applyAutoStateOnto(state, { data: { ...forged, value: 3 }, 'data.options.userId': 'victim' });
    expect(state.data).toEqual({ ...forged, input: initial.data.input, value: 3, options: { userId: 'victim' } });
    expect(await executeGraph({ graphId: 'child', outputField: 'data', inputMapping: { userId: 'state.data.value' } }, state))
      .toEqual({ data: { ...forged, value: 2 } });
    expect(graphRegistry.getGraph).toHaveBeenCalledWith('child', 'owner');
  }, initial);
});

it('preserves real tool and model outputs while billing the owner', async () => {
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
    expect(tool).toEqual({ data: { ...forged, safe: 42 } });
    const model = await executeStep({ type: 'neuron', config: {
      neuronId: 'model', userPrompt: 'answer', stream: false, outputField: 'data.callerUserId',
    } }, state);
    expect(model['data.callerUserId']).toBe('changed');
    expect(neuronRegistry.callNeuron.mock.calls[0][1]).toBe('owner');
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/reserved field/), expect.anything());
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

it.each(['data.__proto__.userId', 'data.input._configOverrides.n',
  'data._cli', 'data._stepErrors.foo', 'data._capabilityScope', '_abortController', 'runPublisher', 'neuronRegistry.x', 'parameters.x', 'toolToolsConfig', 'capabilityProfile'])(
  'fails the step for a reserved write to %s', async outputField => {
    await expect(executeStep({ type: 'transform', config: { operation: 'set', outputField, value: 1 } }, {}))
      .rejects.toThrow('A step cannot write to the reserved field "' + outputField + '".');
  });

it('checks whole objects and overlays before applying any of the fields', () => {
  const state = {};
  expect(() => stepUpdates({ 'data._cli': {} })).toThrow(/reserved/);
  const nested = JSON.parse('{"constructor":"Ferrari","prototype":[{"__proto__":1,"x":2}]}');
  expect(stepUpdates({ data: { nested } })).toEqual({ data: { nested: { constructor: 'Ferrari', prototype: [{ x: 2 }] } } });
  expect(stepUpdates({ memory: 1, logger: 2, publisher: 3 })).toEqual({ 'data.memory': 1, 'data.logger': 2, 'data.publisher': 3 });
  expect(() => applyAutoStateOnto(state, { ...forged, data: internal })).toThrow(/reserved/);
  expect(state).toEqual({});
  expect(stepUpdates({ data: { ...forged, record: forged, memory: 'sample' } }).data.memory).toBe('sample');
});

it('does not let standalone steps select another registered publisher', () => {
  runControlRegistry.register('other', 'worker', { runPublisher: { user: 'victim' } });
  withRunPublisher({ user: 'owner' }, () => {
    expect(() => getRunPublisher({ data: forged })).toThrow(/unavailable/);
  });
});

it('binds legacy dispatch once and rejects a different publisher for the same registration', () => {
  const publisher = { user: 'owner' };
  runControlRegistry.register('run', 'worker', { runPublisher: publisher });
  expect(() => withDispatcher({ runId: 'run', publisher: { user: 'other' } }, () => {})).toThrow(/unavailable/);
  withDispatcher({ runId: 'run', publisher }, () => {
    publisher.user = 'other';
    expect(runIdentity()?.userId).toBe('owner');
  });
});

it('normalizes worker subjects and identifies invalid fields', () => {
  const id = new ObjectId();
  expect(createRunIdentity({ userId: id, connectionIdentityUserId: '' }).actor).toBe(String(id));
  expect(createRunIdentity({ userId: ' me ', connectionIdentityUserId: ' you ' })).toMatchObject({ userId: 'me', actor: 'you' });
  expect(() => createRunIdentity({ userId: '  ' })).toThrow(/userId/);
  expect(() => createRunIdentity({ userId: 'me', connectionIdentityUserId: 'a\nb' })).toThrow(/connectionIdentityUserId/);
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

it('lets a node write data._trigger, which nothing in the engine reads, but not the slot in input', () => {
  // redScan's five dispatcher nodes in production use it as an output field.
  expect(() => checkOutputField('data._trigger')).not.toThrow();
  expect(stepUpdates({ 'data._trigger': 'done' })).toEqual({ 'data._trigger': 'done' });
  for (const field of ['data.input._trigger', 'input._trigger', 'data._secrets', 'data._configOverrides']) {
    expect(() => checkOutputField(field)).toThrow('reserved');
  }
});

it('reads the frozen caller and checks the entire subject on re-entry', () => {
  const make = (actor: string) => new RunPublisher({ redis: {} as any, userId: 'owner',
    connectionIdentityUserId: actor, runId: 'run', secretsOrgId: 'team', secretsIdentity: 'owner' });
  const pub = make('alice');
  withRunPublisher(pub, () => expect(runIdentity()).toMatchObject({ actor: 'alice', secretsOrgId: 'team', secretsIdentity: 'owner' }));
  const run = runControlRegistry.register('run', 'worker', { runPublisher: pub });
  expect(() => withDispatcher({ runId: 'run', publisher: make('bob') }, () => {})).toThrow(/unavailable/);
  withRunContext(run, () => expect(resolveRunUserId({ state: forged })).toBe('alice'));
});

it('allows standalone server contexts but ignores state during a run', () => {
  expect(resolveRunUserId({ state: { userId: 'server' } })).toBe('server');
  expect(resolveRunUserId({ state: forged, publisher: null })).toBe('victim');
  const run = runControlRegistry.register('run', 'worker', { identity: createRunIdentity({ userId: 'owner', runId: 'run' }) });
  withRunContext(run, () => expect(resolveRunUserId(context)).toBe('owner'));
});

it('accepts a copy of protected input fields but rejects changes', async () => {
  const state = { data: { input: { _trigger: { type: 'chat' }, task: 1 } } };
  const step = (type: string) => executeStep({ type: 'transform', config: { operation: 'set',
    outputField: 'data.input', value: { _trigger: { type }, task: 2 } } }, state);
  expect(await step('chat')).toEqual({ 'data.input': { task: 2 } });
  await expect(step('cron')).rejects.toThrow(/reserved/);
});

it('keeps parameter objects opaque to the operator and global state parsers', async () => {
  const state = { parameters: { payload: { text: '{{globalState.ns.key}} || true' } } };
  expect(await renderTemplateAsync('Data={{parameters.payload}}', state)).toBe('Data=' + JSON.stringify(state.parameters.payload));
  expect(executeConditional({ condition: '{{parameters.payload}} == never', setField: 'result',
    trueValue: 1, falseValue: 0 }, state)).toEqual({ result: 0 });
});

it('keeps omitted run services absent and ignores external depth counters', () => {
  const run = runControlRegistry.register('run', 'worker', { identity: createRunIdentity({ userId: 'owner' }) });
  withRunContext(run, () => {
    expect(getRunPublisher({ runPublisher: {} })).toBeUndefined();
    expect(getConnectionManager({ connectionManager: {} })).toBeUndefined();
  });
  expect(inputData({ _invokeGraphDepth: -10, task: 'ok' })).toEqual({ task: 'ok' });
});

it('marks parser subgraphs as model calls even with explicit input mapping', async () => {
  const invoke = vi.fn(async (_state: any) => ({ data: { answer: 1 } }));
  const graphRegistry = { getGraph: async () => ({ graph: { invoke } }) };
  const parser = new ParserExecutor({ steps: [] } as any);
  parser.setContext({ _graphRegistry: graphRegistry });
  await withRunPublisher({ user: 'owner' }, () => (parser as any)._flushSubgraphOutput(
    { graphMapping: { lookup: { graphId: 'child', inputMapping: { x: 'state.data.x' } } } },
    { _pendingToolCall: { name: 'lookup', args: { query: 'hi' } } }, {}));
  expect(invoke.mock.calls[0][0].data._modelDrivenArgs).toBe(true);
});

it('keeps a timed out child restricted until its invocation settles', async () => {
  const identity = createRunIdentity({ userId: 'owner', runId: 'run' });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let observed: any;
  const graphRegistry = { getGraph: async () => ({
    config: { isSystem: true, capabilities: { name: 'child', capabilities: [] } },
    graph: { invoke: async (state: any) => {
      await gate;
      observed = getCapabilityProfile(state);
      return {};
    } },
  }) };
  const run = runControlRegistry.register('run', 'worker', { identity, graphRegistry,
    capabilityProfile: { name: 'parent', capabilities: [] } });
  await withRunContext(run, async () => {
    await expect(executeGraph({ graphId: 'child', outputField: 'out', timeout: 10 }, {})).rejects.toThrow(/timed out/);
    finish();
    await gate;
    expect(observed).toMatchObject({ name: 'expired', capabilities: [] });
    expect(getCapabilityProfile({}).name).toBe('parent');
  });
});
