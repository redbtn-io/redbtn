// Run in a child process so module caches, connection stubs and the native registry
// are isolated from Vitest. Both recording and replay use these exact calls.
const { createRequire } = require('node:module');
const { resolve, join } = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const mongoose = require('mongoose');
const load = createRequire(resolve(process.argv[2], 'dist/lib/index.js'));
const output = {};
console.log = console.warn = console.error = () => {};
process.env.INTERNAL_SERVICE_KEY = 'fixture';
process.env.ARCHIVE_QUEUE_DISABLED = 'true';
process.env.WEBAPP_URL = 'https://hub.invalid';
const userId = '000000000000000000000010';
const conversationId = '000000000000000000000020';
const runId = 'run_fixture';
const graphId = 'graph';
const secret = '{{secret:KEY}}';
const cursor = '{{state:ns.cursor}}';
const override = { node: { model: 'chosen' } };

async function jobs() {
  const { enrichInput } = load('./run/enrich-input');
  let chat, graph, automation;
  const calls = [];
  const query = value => ({ lean: async () => value });
  mongoose.models.Automation = { findOne: () => query(automation) };
  mongoose.models.Conversation = { findById: () => query(chat) };
  mongoose.models.GlobalStateNamespace = {
    async getValue(user, ns, key) {
      calls.push(['state', user, ns, key]);
      return { cursor: 42, obj: { page: 3 }, flag: false }[key];
    },
  };
  mongoose.connection.db = { collection: name => ({
    async findOne() { return name === 'graphs' ? graph : null; },
    find: () => ({ toArray: async () => [] }),
  }) };
  require('@redbtn/redsecrets').repository.resolve = async (_, params) => {
    calls.push(['secret', params.scope, params.scopeId, params.userId, params.names]);
    return params.names.includes('KEY') ? { KEY: 'fixture-value' } : {};
  };
  output.jobs = {};
  async function job(name, type, input, fields = {}) {
    const trigger = { type };
    calls.length = 0;
    const options = { runId, userId, graphId, trigger, input, ...fields };
    try {
      const result = await enrichInput(options);
      output.jobs[name] = { ...result, calls: [...calls] };
    } catch (e) {
      output.jobs[name] = { error: e.name, message: e.message, calls: [...calls] };
    }
  }
  const talk = (name, input) => job(name, 'chat', input, { conversationId });
  await talk('chat', { message: 'hi' });
  await talk('model', { _configOverrides: override });
  await talk('secret text', { message: secret });
  await talk('state text', { message: 'cursor ' + cursor });
  await talk('nested', { message: [secret, cursor], extra: { key: secret } });
  chat = { userId, graphInputs: { token: secret, last: cursor, prompt: 'saved' } };
  await talk('chat request overrides stored', { token: 'request', last: null });
  await talk('chat runtime slots', { _modelDrivenArgs: true, _configOverrides: override });
  await talk('saved chat', { message: 'test' });
  await talk('merged chat', { ...chat.graphInputs, prompt: 'changed' });
  chat = { userId: 'other', participants: [{ userId }], configOverrides: override };
  await talk('shared', { _configOverrides: { a: 1 } });
  graph = { userId: 'other', inputSchema: [{ key: 'defaultKey', default: secret }] };
  await talk('third party defaults', {});
  graph = { userId, inputSchema: [{ key: 'defaultKey', default: 'graph' }] };
  chat = { userId, configOverrides: { node: { model: 'chat' } }, graphInputs: { last: cursor } };
  const auto = (name, input, extra = {}, type = 'cron') => job(name, type, input, { automationId: 'a', ...extra });
  automation = { userId, automationId: 'a', graphId };
  await auto('no defaults', { timeout: '90' });
  await auto('merged override', { _configOverrides: override });
  await auto('state', { a: cursor, b: 'value ' + cursor, c: '{{state:ns.obj}}', d: '{{state:ns.flag}}' });
  await auto('missing state', { a: '{{state:ns.empty}}', b: 'before {{state:ns.empty}} after' });
  await auto('missing secret', { key: '{{secret:UNSET}}' });
  await auto('inline secret', { key: 'prefix ' + secret });
  await auto('malformed', { a: '{{state:x}}' });
  await auto('saved slots', { _state: { a: 3 }, _secrets: { OTHER: 'old' }, _modelDrivenArgs: false });
  await auto('caller missing', { key: '{{secret:UNSET}}' }, { secretsIdentityUserId: 'caller' });
  await auto('org missing', { key: '{{secret:UNSET}}' }, { secretsOrgId: 'org' });
  graph.inputSchema[0].default = '{{state:ns.empty}}';
  await auto('state default', {});
  automation = { ...automation, inputMapping: { token: secret, last: cursor }, configOverrides: override };
  await auto('from automation', {}, { graphId: undefined });
  await auto('with chat', { last: 'override' }, { conversationId });
  await auto('caller', {}, { secretsIdentityUserId: 'caller' });
  await auto('as owner', {}, { secretsIdentityUserId: 'caller', secretsIdentity: 'owner' });
  for (const name of ['cron', 'interval', 'delayed', 'webhook', 'discord', 'email', 'form', 'event', 'state change', 'manual', 'api']) {
    await auto(name, { message: name, value: secret, last: cursor, _configOverrides: override },
      { trigger: { type: ['cron', 'interval', 'delayed'].includes(name) ? 'cron' : 'webhook', source: { platform: name } } });
  }
  automation.userId = 'other';
  await auto('shared automation', { token: secret });
  Object.assign(automation, { ownerKind: 'org', orgId: 'org' });
  await auto('org unstamped', {});
  await auto('org stamped', {}, { secretsOrgId: 'org' });
  await job('stream startup', 'subgraph', { task: secret, sessionId: 'session' });
  await job('voice tool', 'subgraph', { value: cursor, _modelDrivenArgs: true });
  await job('bare', 'chat', { message: 'hi' });
  mongoose.connection.db = undefined;
}

// Preserve returned values, including data URLs. For transforms compare the
// applied patch, since an executor may omit unchanged bookkeeping fields.
async function values() {
  const executor = name => load('./nodes/universal/executors/' + name);
  const { resolveImageAttachments } = executor('attachmentImages');
  const { resolveAttachmentSource, buildMultimodalMessage } = executor('multimodalMessage');
  const { PNG } = require('pngjs');
  const png = PNG.sync.write(new PNG({ width: 2, height: 2 }));
  const requests = [];
  const messages = [
    { attachments: [{ attachmentId: 'att_prev', kind: 'image' }] },
    { attachments: [
      { url: '/api/v1/attachments/att_curr', kind: 'image' },
      { url: 'https://cdn.invalid/image', kind: 'image' },
      { url: 'data:image/png;base64,ab', kind: 'image' },
    ] },
  ];
  output.images = [];
  const history = [];
  for (const input of messages) {
    const state = { data: { input, messages: history } };
    const source = resolveAttachmentSource(state);
    output.images.push(await resolveImageAttachments(source, { userId, fetchFn: async (url, opts) => {
      requests.push([url, opts.headers['x-on-behalf-of-user']]);
      return new Response(png);
    } }));
    history.push(buildMultimodalMessage({}, 'Turn ' + history.length, state, output.images.at(-1)));
  }
  const sent = history.flatMap(message => message.content)
    .filter(part => part.type === 'image_url').map(part => part.image_url.url);
  require('node:assert/strict').deepEqual(sent, output.images.flat().map(image => image.url));
  output.requests = requests;
  const { getNestedProperty, renderTemplate } = load('./nodes/universal/templateRenderer');
  const state = { userId, x: 'answer', parameters: { prompt: '{{state.x}}' }, data: {
    userId, _cli: { sessionId: 'test' }, input: {
      _trigger: { type: 'chat' }, _secrets: { KEY: 'fixture-value' }, _configOverrides: override,
      _automation: { automationId: 'a' }, _state: { 'ns.cursor': 42 }, n: 3,
    },
  } };
  output.templates = [
    getNestedProperty(new Error(), 'name'), getNestedProperty(new Set([1]), 'size'),
    getNestedProperty(new URL('https://example.org'), 'hostname'),
    renderTemplate("{{state.parameters.prompt || 'fallback'}}", state),
  ];
  const { executeTransform } = executor('transformExecutor');
  output.spreads = [];
  for (const path of ['data', 'data.input']) {
    const patch = await executeTransform({ operation: 'set', outputField: path, value: '{{({ ...state.' + path + ', extra: 1 })}}' }, state);
    const next = { ...state.data, ...(patch.data || {}) };
    next.input = { ...state.data.input, ...next.input, ...patch['data.input'] };
    if (!next.extra && !next.input.extra) throw Error('Transform did not run: ' + JSON.stringify(patch));
    output.spreads.push(next);
  }
  let child;
  const graph = { config: { userId }, graph: { invoke: async s => {
    child = s.data.input;
    return { data: { answer: 'done' } };
  } } };
  state._graphRegistry = { getGraph: async () => graph };
  const { executeGraph } = executor('graphExecutor');
  await executeGraph({ graphId, outputField: 'answer', inputMapping: { input: 'state.data.input' } }, state);
  output.mapped = structuredClone(child);
  child = undefined;
  const { ParserExecutor } = executor('parserExecutor');
  const parser = new ParserExecutor({});
  parser.setContext({ _graphRegistry: state._graphRegistry, sessionId: 'session' });
  await parser._flushSubgraphOutput({ defaultGraphId: graphId }, {
    _pendingToolCall: { name: 'voice', args: { query: 'spoken' } }, _parentState: state,
  }, {});
  output.voice = { called: !!child, query: child?.query };
}

// A real socket exercises authentication and the bridge's own context creation.
async function throughBridge(state, publisher, names, call) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'alpha-'));
  const bridge = await load('./mcp/run-bridge').startRunToolBridge({
    runId, state, publisher, resolvedTools: names.map(name => ({ name, source: 'native' })),
    environmentId: 'fixture', abortSignal: null, neuronStepId: 'step', dir: join(dir, 'step'),
    maxToolIterations: 500,
  });
  const socket = require('node:net').connect(bridge.socketPath);
  const lines = require('node:readline').createInterface({ input: socket })[Symbol.asyncIterator]();
  const send = message => socket.write(JSON.stringify(message) + '\n');
  send({ redbtn: 'auth', nonce: bridge.nonce });
  let id = 0;
  try {
    await call(async (name, args) => {
      send({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
      while (true) {
        const m = JSON.parse((await lines.next()).value);
        if (m.id === id) {
          if (m.error) throw Error(m.error.message);
          return m.result;
        }
      }
    });
  } finally {
    socket.destroy();
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function tools() {
  // No external services. Exercise each real handler up to its first validation,
  // policy check or fixture HTTP response. Use the same minimal arguments throughout.
  mongoose.set('bufferCommands', false);
  let actors;
  global.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const id = headers.get('x-user-id') || headers.get('x-on-behalf-of-user');
    if (id) actors?.add(id);
    if (String(url).includes('private-desktops')) return Response.json({ ok: true, environmentId: 'vd_test', status: 'ready' });
    return Response.json({ ok: true, success: true, data: [], result: { content: [{ type: 'text', text: '[]' }] } });
  };
  load('./permissions/exec-guard').__setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 });
  const registry = load('./tools/native-registry').getNativeRegistry();
  // Record the actor each native handler can actually resolve, even when
  // the fixture stops at argument validation before making a hub request.
  const { resolveRunUserId } = load('./tools/native/_run-identity');
  const names = registry.listTools().map(t => t.name).sort();
  if (names.length !== 209) throw Error('Expected 209 native tools, got ' + names.length);
  let reached;
  for (const name of names) {
    const tool = registry.get(name);
    const handler = tool.handler;
    tool.handler = function (args, context) {
      const user = resolveRunUserId(context);
      reached = user === userId ? 'owner' : user ?? 'none';
      return handler.call(this, args, context);
    };
  }
  const streamId = 'stream', sessionId = 'voice', agentId = 'agent';
  const state = { userId, authToken: 'rbt_fixture', sessionId, streamId, conversationId, data: { userId } };
  const publisher = { user: userId, authToken: state.authToken, toolStart: async () => {},
    toolComplete: async () => {}, toolError: async () => {}, chunk: async () => {} };
  const direct = { publisher: null, runId: null, nodeId: null, toolId: 'tool', abortSignal: null, state };
  const capabilityProfile = { name: 'voice', capabilities: [
    { resource: 'computer', actions: ['control'], selector: 'private-desktop' },
    { resource: 'tool', actions: ['read', 'execute'], selector: '*' },
  ] };
  const voice = { ...direct, state: { ...state, capabilityProfile }, privateDesktopStream: { streamId, sessionId, agentId }, untrustedCaller: true,
    meta: { mintGatewayToken: () => 'rbt_voice', allow: () => true, prepareNative: async (_, args) => args, claimGatewayCall: () => true } };
  const args = { search_tools: { query: 'library' }, call_tool: { name: 'now', args: {} },
    private_desktop: { action: 'start' }, get_global_state: { namespace: 'ns', key: 'cursor' } };
  output.tools = Object.fromEntries(names.map(name => [name, []]));
  output.callers = [];
  async function check(caller, invoke) {
    output.callers.push(caller);
    for (const name of names) {
      actors = new Set();
      reached = 'blocked';
      let status, text;
      try {
        const result = await invoke(name, args[name] ?? {});
        status = result?.isError ? 'error' : 'ok';
        text = JSON.stringify(result?.content);
      } catch (e) {
        status = 'threw';
        text = e.message;
      }
      if (/trusted run user|trusted gateway|unauthenticated|authentication required|missing user|sign.in required|no user.?id/i.test(text)) status += ':auth';
      if (actors.size) status += ':' + [...actors].map(id => id === userId ? 'owner' : id).join(',');
      output.tools[name].push(reached + '/' + status);
    }
  }
  const native = context => (name, args) => registry.callTool(name, args, { ...context, toolId: name });
  await check('webapp', native(direct));
  await check('voice', (name, args) => {
    const scoped = ['private_desktop', 'search_tools', 'call_tool'].includes(name);
    return native(scoped ? voice : { ...voice, state })(name, args);
  });
  await check('bare', (name, args) => registry.callTool(name, args, { state }));
  await check('published', native({ ...direct, publisher }));
  const runs = load('./run/RunControlRegistry').runControlRegistry;
  const run = runs.register(runId, 'worker', { runPublisher: publisher });
  const worker = { ...direct, publisher, runId, state: { ...state, runId } };
  const bind = process.argv[3] === 'record' ? load('./run/private-desktops').withPrivateDesktopRun
    : load('./run/identity').withRunContext;
  try {
    await bind(run, async () => {
      await check('worker', native(worker));
      await check('worker quiet', native({ ...worker, publisher: null }));
      await throughBridge(worker.state, publisher, names, call => check('cli', call));
    });
  } finally {
    runs.unregister(runId);
  }
}

(async () => {
  await jobs();
  await values();
  await tools();
  // One case per line keeps changes to the recording reviewable.
  const rows = Object.entries(output).map(([key, data]) => {
    const prefix = '  ' + JSON.stringify(key) + ': ';
    if (Array.isArray(data)) return prefix + JSON.stringify(data);
    return prefix + '{\n' + Object.entries(data)
      .map(([name, result]) => '    ' + JSON.stringify(name) + ': ' + JSON.stringify(result)).join(',\n') + '\n  }';
  });
  fs.writeFileSync(1, '{\n' + rows.join(',\n') + '\n}\n');
  process.exit(0);
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exit(1); });
