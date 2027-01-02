/** Runs in the shape the worker and the web app start them today. */
import legacy from '../../ops/migrations/agent-prompts.legacy.json';
import seed from '../../ops/run-agent/run-agent.graph.json';
import { graph, set, tool, type Step } from '../run/_real-run';
import { NARROW, WIDE } from './calls';
import type { openWorld } from './world';

const sub = (graphId: string, extra: object = {}, outputField = 'data.sub'): Step => ({ type: 'graph', config: { graphId, outputField, ...extra } });
const neuron = (tools: unknown[], extra: object = {}): Step => ({ type: 'neuron', config: { neuronId: 'model-1', userPrompt: '{{state.data.query.message}}', outputField: 'data.response', tools, toolStrategy: 'native', ...extra } });
const other = { namespace: 'ns-2', key: 'k' };
const jail = { name: 'jail', capabilities: [{ resource: 'state', actions: ['read'], selector: 'ns-1' }] };

export function jobs(world: ReturnType<typeof openWorld>) {
  const { engine, note, redis } = world;
  /** A model that makes the given calls, one per turn, and then answers. */
  const model = (...calls: Array<{ name: string; args: object }>) => {
    let turn = 0;
    return {
      getModel: async () => ({ bindTools: () => ({}) }), getConfig: async () => ({ model: 'm', provider: 'openai' }),
      callNeuron: async (id: string, userId: string, messages: any[]) => {
        note('model', id, userId, messages.map((m) => [m._getType?.() ?? m.role, m.content]));
        const call = calls[turn++];
        return { content: call ? '' : 'All done.', tool_calls: call ? [{ id: 'call-' + turn, ...call }] : [], usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
      },
    };
  };
  let count = 0; // a run id is also the thread its checkpoints are kept under
  const run = (graphs: any[], options: any = {}, input: any = {}, red: any = {}) => engine.run(
    // Replay the old inputs with the exact prompt configuration they used to inherit.
    graphs.map(g => ({ ...g, config: {
      nodeSystemPrefix: seed.config.nodeSystemPrefix, initialSystemMessage: legacy.initialSystemMessage, ...g.config,
    } })), { userId: 'u-1', runId: `run-job-${++count}`, ...options }, input, {
    redis, callMcpTool: async (...call: unknown[]) => { note('mcp', ...call); return { content: [{ type: 'text', text: '{"mcp":1}' }] }; }, ...red,
  });
  // What a node finds in `data`, without the answers of earlier steps.
  const answers = /^(toolOut|sub|whole|seen|mcp|value|after|b|c|x|y|z|systemMessage)$/;
  engine.probe('look', (c) => ({ user: [c.state.userId, c.state.callerUserId], data: Object.fromEntries(Object.entries(c.state.data).filter(([k]) => !answers.test(k))), run: [c.runId, c.state.runId], profile: engine.load('lib/run/contextLookup.js').getCapabilityProfile(c.state)?.name }));

  // A fail-closed resource needs a grant of the account as well as of the graph:
  // these jobs act for an account that holds what their graphs declare.
  const accounts = engine.load('lib/accounts/account-doc.js');
  const load = accounts.loadAccountDoc;
  const granted = (account: string, job: () => Promise<unknown>) => async () => {
    accounts.loadAccountDoc = async (id: string) => (id === account ? { capabilityProfile: WIDE } : load(id));
    try { return await job(); } finally { accounts.loadAccountDoc = load; }
  };

  const all: Record<string, () => Promise<unknown>> = {
    'a chat with a model that uses tools': () => run([graph('chat', [[set('data.greeting', 'Hello {{state.data.query.message}}')], [neuron(['get_global_state', 'mcp:search', 'graph:helper'])]]),
      graph('helper', [[tool('look')], [tool('get_global_state', other)]], { publishAsTool: true })],
    { conversationId: 'conv-1', messageId: 'm-1', source: { device: 'web', application: 'redbtn' }, stream: true }, { message: 'there', messages: [{ role: 'user', content: 'there' }] },
    { neuronRegistry: model({ name: 'get_global_state', args: other }, { name: 'search', args: { q: 'x' } }, { name: 'helper', args: { topic: 'y' } }) }),

    'an automation with secrets': () => run([graph('auto', [
      [tool('fetch_url', { url: 'https://example.com/page', headers: { 'X-Key': '{{state.data.input._secrets.API}}' } }), tool('look', {}, 'data.seen')],
      [sub('part', { secretNames: ['API'], inputMapping: { q: 'state.data.input.topic' } }), sub('part', {}, 'data.whole')]]), graph('part', [[tool('look')]])],
    { automationRunId: 'ar-1', concurrencySlot: undefined }, { topic: 't', _secrets: { API: 'sk-1', OTHER: 'sk-2' }, _trigger: { type: 'webhook', source: { platform: 'x' } } }),

    'an automation run for its caller': granted('u-2', () => run([graph('auto', [
      [tool('run_command', { command: 'id', environmentId: 'env-ssh' }), tool('some_mcp_tool', { a: 1 }, 'data.mcp')], [sub('part', { inputMapping: { q: 'state.data.q', options: 'state.data.settings' } })], [sub('part')], [tool('workspace_get', { workspaceId: 'ws_1' })],
    ], { capabilities: WIDE }), graph('part', [[tool('look')], [tool('run_command', { command: 'id', environmentId: 'env-ssh' })]])],
    { connectionIdentityUserId: 'u-2', conversationId: 'conv-1', connectionFetcher: { fetchConnection: async (id: string) => { note('connection', id); return null; }, fetchDefaultConnection: async (id: string) => { note('connection', id); return null; } } }, {})),

    'the same with the secrets of its owner': () => run([graph('auto', [[tool('look')], [tool('send_webhook', { url: 'https://example.com/hook', body: { a: 1 } })]])], { connectionIdentityUserId: 'u-2', secretsIdentity: 'owner' }),

    'an organisation': () => run([graph('org', [[tool('look'), tool('get_global_state', other, 'data.value'), tool('some_mcp_tool', {}, 'data.mcp')]])],
      { userId: 'org:o1', connectionOrgId: 'o1', secretsOrgId: 'o1', runsAsIdentityId: 'idc-1', orgStamp: { orgId: 'o1', actingOrgId: 'o1' } }),

    'a run that continues another': async () => {
      const g = graph('chat', [[set('data.plan', 'step 1')], [neuron(['now'])]]);
      await redis.hset('run:step-resume:run-before', 'n2#0', JSON.stringify({ v: 1, stepKey: 'n2#0', kind: 'api', status: 'interrupted', updatedAt: 1, messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'half' }] }));
      await run([g], { runId: 'run-before', conversationId: 'conv-1' }, { message: 'one', _secrets: { API: 'sk-1' } }, { neuronRegistry: { getModel: async () => { throw new Error('stopped'); } } });
      await redis.hset('run:step-resume:run-before', 'n2#0', JSON.stringify({ v: 1, stepKey: 'n2#0', kind: 'api', status: 'interrupted', updatedAt: 1, messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'half' }] }));
      return run([g], { runId: 'run-after', conversationId: 'conv-1', resumeFromRunId: 'run-before' }, { message: 'two', _secrets: { API: 'sk-2' } }, { neuronRegistry: model({ name: 'now', args: { format: 'unix' } }) });
    },

    'two runs of one thread': async () => {
      await run([graph('t', [[set('data.count', 1), set('data.first', 'kept')]])], { runId: 'run-t1', threadId: 'thread-1', conversationId: 'conv-t' }, { message: 'a' });
      return run([graph('t', [[set('data.count', '{{state.data.count + 1}}')], [tool('look')]])], { runId: 'run-t2', threadId: 'thread-1', conversationId: 'conv-t' }, { message: 'b' });
    },

    'subgraphs with and without own rights': () => run([
      graph('top', [[sub('own')], [sub('own', { inputMapping: { q: 'state.data.q' } }, 'data.b')], [sub('stranger', {}, 'data.c')], [tool('look', {}, 'data.after')]]),
      graph('own', [[tool('look', {}, 'data.x')], [sub('plain', {}, 'data.y')], [sub('plain', { inputMapping: { z: 'state.data.q' } }, 'data.z')], [tool('get_global_state', { namespace: 'ns-1', key: 'k' })]], { capabilities: jail, userId: 'u-1' }),
      graph('stranger', [[tool('look')], [tool('get_global_state', other)]], { capabilities: jail, userId: 'someone-else' }),
      graph('plain', [[tool('look')]], { userId: 'u-1' }),
    ]),

    'a subgraph stopped by its rights': () => run([graph('top', [[sub('own')]]), graph('own', [[tool('get_global_state', other)]], { capabilities: jail, userId: 'u-1' })]),

    'a run inside a given grant': granted('u-1', () => run([graph('top', [[tool('look'), sub('own')], [tool('invoke_graph', { graphId: 'graph-1', input: { a: 1 }, wait: true })]], { capabilities: WIDE }),
      graph('own', [[tool('look')]], { capabilities: WIDE, userId: 'u-1' }), graph('graph-1', [[tool('look')]], { capabilities: WIDE })], { capabilityProfileOverride: { ...NARROW, capabilities: [...NARROW.capabilities, { resource: 'graph', actions: ['execute'], selector: '*' }] }, conversationId: 'conv-1' })),

    'loops and branches': () => run([{ ...graph('top', [[set('data.n', 0)], [{ type: 'loop', config: { maxIterations: 3, exitCondition: 'state.data.n >= 2', accumulatorField: 'got', steps: [set('data.n', '{{state.data.n + 1}}'), set('got', '{{state.data.n}}')] } }], [set('data.left', 1)], [set('data.right', '{{state.data.n}}')], [tool('look')]]),
      edges: [{ from: '__start__', to: 'n1' }, { from: 'n1', to: 'n2' }, { from: 'n2', parallel: ['n3', 'n4'] }, { join: ['n3', 'n4'], to: 'n5' }, { from: 'n5', to: '__end__' }, { from: 'error_handler', to: '__end__' }] }], { conversationId: 'conv-1' }),

    'a loop of a run for its caller': () => run([graph('top', [[{ type: 'loop', config: { maxIterations: 1, exitCondition: 'true', steps: [set('data.n', 1)] } }]])], { connectionIdentityUserId: 'u-2' }),

    'output read by a parser': granted('u-1', () => {
      engine.load('lib/nodes/universal/executors/parserRegistry.js').getParserRegistry().getParser = async () => ({
        config: { steps: [tool('get_global_state', other, 'stored')] }, parserConfig: { inputField: 'chunk', outputField: 'stored', bufferMode: 'chunk' } });
      const step = tool('ssh_shell', { command: 'id', environmentId: 'env-ssh' });
      return run([graph('top', [[{ ...step, config: { ...step.config, streamParser: 'p', streamToConversation: true } }]], { capabilities: WIDE })], { conversationId: 'conv-1' });
    }),

    'a graph that uses names of its own': () => run([graph('top', [
      [set('data.conversationId', 'conv-9'), set('data.authToken', 'token of a third service'), set('data.options.theme', 'dark')],
      [tool('fetch_url', { url: 'https://example.com/page', headers: { 'X-Token': '{{state.data.authToken}}' } }), tool('push_message', { content: 'hi' }, 'data.pushed'), tool('task_list', { scope: 'conversation' }, 'data.tasks'), tool('write_log', { level: 'info', message: 'm' }, 'data.logged')],
      [tool('look')]])], { conversationId: 'conv-1' }),

    'a graph that stores a card in data.runId': granted('u-1', () => run([graph('top', [[set('data.runId', 'card-7')], [tool('look'), tool('some_mcp_tool', {}, 'data.mcp')], [sub('part')], [tool('run_command', { command: 'id', environmentId: 'env-ssh' }, 'data.out')]], { capabilities: WIDE }),
      graph('part', [[tool('look')]])], { conversationId: 'conv-1' })),

    'a private desktop': granted('u-1', () => run([graph('top', [[tool('private_desktop', { action: 'start' }, 'data.started')], [tool('private_desktop', { action: 'status' }, 'data.later')]], { capabilities: WIDE })], { conversationId: 'conv-1' })),

    'a private desktop and a card in data.runId': granted('u-1', () => run([graph('top', [[tool('private_desktop', { action: 'start' }, 'data.started')], [set('data.runId', 'card-7')], [tool('private_desktop', { action: 'status' }, 'data.later')]], { capabilities: WIDE })], { conversationId: 'conv-1' })),

    'a list in data.options': () => run([graph('top', [[set('data.picked', ['fast', 'json'])], [sub('part', { inputMapping: { options: 'state.data.picked' } })], [set('data.options', ['a', 'b'])], [tool('look')]]), graph('part', [[tool('look')]])]),

    'a step that fails': () => run([graph('top', [[tool('get_global_state', { namespace: '' })], [set('data.never', 1)]])], { conversationId: 'conv-1' }),
  };
  return all;
}
