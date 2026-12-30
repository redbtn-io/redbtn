/**
 * What a graph stores and what the run acts as are two different things.
 *
 * Who a run acts for, its account tier, its secrets identity, its capability
 * scope, the run it continues and the chat it writes to are fixed when it
 * starts. A graph may store any value under the same names in its state: that is
 * data, it stays visible to later steps and it changes none of the above. Steps
 * may also write into `state.data` directly; the next step and node see it.
 *
 * Every case is a real `run()` with the real compiler, LangGraph, nodes,
 * checkpoints, Redis and MongoDB. From `dist`, because the engine loads parts of
 * itself with `require`, which has no TypeScript loader here (see
 * tests/graphs/error-handler-ends.test.ts). Needs `npm run build`; CI builds
 * first. Models, the hub and MCP servers are the only stand-ins. The numbers in
 * the names are those of the review this file answers.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Any = any;

const nodeRequire = createRequire(import.meta.url);
const dist = path.resolve(__dirname, '../../dist');
const load = (file: string): Any => nodeRequire(path.join(dist, file));
const redisUrl = process.env.TEST_REDIS_URL;
const mongoUrl = process.env.MONGODB_TEST_URI ?? process.env.TEST_MONGO_URI;
const ready = existsSync(path.join(dist, 'functions/run.js')) && !!redisUrl && !!mongoUrl;

const set = (outputField: string, value: unknown) => ({ type: 'transform', config: { operation: 'set', outputField, value } });
/** A tool step whose body is the function registered under `id` in this test. */
const probe = (id: string, outputField = 'data.probed.' + id) =>
  ({ type: 'tool', config: { toolName: 'subjects_probe', parameters: { id }, outputField } });
const tool = (toolName: string, parameters: object = {}, outputField = 'data.' + toolName) =>
  ({ type: 'tool', config: { toolName, parameters, outputField } });

describe.skipIf(!ready && !process.env.CI)('graph data and the subjects of a run', () => {
  let engine: Any, registry: Any, control: Any, ids: Any, lookup: Any, compiler: Any, resume: Any, common: Any, native: Any;
  let mongoose: Any, redis: Any, red: Any;
  let probes: Record<string, (context: Any) => unknown>;
  let graphs: Map<string, Any>;
  let graphReads: Array<[string, string]>;
  let requests: Array<{ path: string; headers: Headers; body: Any }>;
  let mcpCalls: Any[];
  let modelCalls: Any[][];
  const dbName = 'subjects_' + randomUUID();
  const started: string[] = [];
  // Real accounts, so that the tier comes from the database.
  const owner = '65f0000000000000000000a1';
  const other = '65f0000000000000000000b2';
  const newId = (name: string) => { const id = name + '_' + randomUUID(); started.push(id); return id; };

  beforeAll(async () => {
    vi.stubEnv('REDIS_URL', redisUrl!);
    vi.stubEnv('ARCHIVE_QUEUE_DISABLED', 'true');
    vi.stubEnv('RUN_DISABLE_INTERRUPT_SUBSCRIBER', 'true');
    vi.stubEnv('INTERNAL_SERVICE_KEY', 'service');
    vi.stubEnv('WEBAPP_URL', 'https://hub.invalid');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    engine = load('functions/run.js');
    control = load('lib/run/RunControlRegistry.js').runControlRegistry;
    ids = load('lib/run/identity.js');
    lookup = load('lib/run/contextLookup.js');
    compiler = load('lib/graphs/compiler.js');
    resume = load('lib/run/step-resume.js');
    common = load('lib/tools/native/workspace-common.js');
    native = load('lib/tools/native-registry.js');
    registry = native.getNativeRegistry();
    registry.register('subjects_probe', {
      description: 'test', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, server: 'test',
      handler: async (args: Any, context: Any) =>
        ({ content: [{ type: 'text', text: JSON.stringify((await probes[args.id](context)) ?? null) }] }),
    });
    load('lib/permissions/exec-guard.js').__setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 });
    mongoose = nodeRequire('mongoose');
    await mongoose.connect(mongoUrl, { dbName });
    await mongoose.connection.db.collection('users').insertMany([owner, other].map(id =>
      ({ _id: new mongoose.Types.ObjectId(id), accountLevel: id === owner ? 1 : 3 })));
    const Redis = nodeRequire('ioredis');
    redis = new Redis(redisUrl!, { lazyConnect: true });
    await redis.connect();
  });

  afterAll(async () => {
    const keys = (await Promise.all(started.map(id => redis.keys('*' + id + '*')))).flat();
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
    load('lib/permissions/exec-guard.js').__setRedisForTest(null);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    probes = {};
    graphs = new Map();
    graphReads = [];
    requests = [];
    mcpCalls = [];
    modelCalls = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: Any = {}) => {
      const { pathname } = new URL(String(url));
      requests.push({ path: pathname, headers: new Headers(init.headers), body: init.body && JSON.parse(init.body) });
      if (pathname.includes('private-desktops')) {
        return Response.json({ ok: true, status: 'ready', environmentId: 'vd_1', name: 'Guest', expiresAt: '2030-01-01T00:00:00Z' });
      }
      return Response.json({ ok: true, value: 'stored', record: {} });
    }));
    red = {
      redis,
      graphRegistry: {
        getGraph: async (id: string, userId: string) => {
          graphReads.push([id, userId]);
          const config = graphs.get(id);
          if (!config) throw new Error(`Graph '${id}' not found`);
          return compiler.compileGraphFromConfig(config);
        },
        getConfig: async (id: string) => graphs.get(id),
      },
      neuronRegistry: {
        getConfig: async () => ({ neuronId: 'model', provider: 'google', model: 'fake' }),
        getModel: async () => ({ bindTools: () => ({}) }),
        callNeuron: async (_id: string, _user: string, messages: Any[]) => {
          modelCalls.push(messages);
          return { content: 'answer', tool_calls: [] };
        },
      },
      mcpRegistry: { findTool: () => undefined },
      memory: {},
      callMcpTool: async (...args: Any[]) => {
        mcpCalls.push(args);
        return { content: [{ type: 'text', text: '"called"' }] };
      },
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(console.warn).mockRestore();
    vi.mocked(console.error).mockRestore();
  });

  /** One node per key, one after the other, unless `edges` says otherwise. */
  function define(graphId: string, nodes: Record<string, Any[]>, { edges, ...extra }: Any = {}) {
    const names = Object.keys(nodes).filter(id => id !== 'error_handler');
    const all = { error_handler: [set('data.handled', true)], ...nodes } as Record<string, Any[]>;
    graphs.set(graphId, {
      graphId, name: graphId, userId: owner, tier: 4, isDefault: false,
      nodes: Object.keys(all).map(id => ({ id, type: 'universal', config: { steps: all[id] } })),
      edges: [...(edges ?? ['__start__', ...names].map((from, i) => ({ from, to: names[i] ?? '__end__' }))),
        { from: 'error_handler', to: '__end__' }],
      ...extra,
    });
  }

  async function start(graphId: string, options: Any = {}, input: Any = {}) {
    const runId = options.runId ?? newId('run');
    const result = await engine.run(red, input, { userId: owner, conversationId: newId('chat'), stream: false, graphId, ...options, runId });
    return { ...result, runId };
  }

  it('keeps the model flag across a direct input mutation and the next node', async () => {
    probes.mutate = context => { context.state.data.input._modelDrivenArgs = false; };
    probes.check = context => context.untrustedCaller;
    define('g', { one: [probe('mutate')], two: [probe('check', 'data.checked')] });
    const result = await start('g', {}, { _modelDrivenArgs: true });
    expect(result.data.checked).toBe(true);
  });

  it('streams to the explicit standalone chat and closes each Redis connection', async () => {
    const { executeTool } = load('lib/nodes/universal/executors/toolExecutor.js');
    const { ConversationKeys } = load('lib/conversation/types.js');
    const chat = newId('stream');
    const clients = async () => (await redis.client('list')).trim().split('\n').length;
    const before = await clients();
    for (let i = 0; i < 20; i++) {
      await executeTool({ toolName: 'now', parameters: {}, outputField: 'data.now', streamToConversation: chat },
        { userId: owner, conversationId: 'unused', data: {} });
    }
    const events = await redis.lrange(ConversationKeys.events(chat), 0, -1);
    expect(events.filter((event: string) => JSON.parse(event).type === 'message_start')).toHaveLength(20);
    expect(await clients()).toBeLessThanOrEqual(before + 1);
  });

  it('keeps input and engine fields across VM spreads of data and input', async () => {
    probes.check = context => context.state.data.input._trigger.type;
    define('g', { one: [set('data', '{{({ ...state.data, extra: 1 })}}')],
      two: [set('data.input', '{{({ ...state.data.input, next: 2 })}}'), probe('check', 'data.kind')] });
    const result = await start('g', {}, { task: 'hello', _trigger: { type: 'chat' } });
    expect(result.data).toMatchObject({ extra: 1, kind: 'chat', input: { task: 'hello', next: 2 } });
  });

  const subjects = (context: Any) => ({
    actor: ids.resolveRunUserId(context), owner: ids.resolveRunOwnerUserId(context), runId: context.runId,
  });
  const progress = async (runId: string) => (await redis.lrange('run:events:' + runId, 0, -1))
    .map((e: string) => JSON.parse(e)).filter((e: Any) => e.type === 'node_progress' && e.data?.phase === 'complete');
  const until = async (test: () => unknown) => {
    for (let i = 0; i < 200 && !test(); i++) await new Promise(r => setTimeout(r, 10));
    expect(test()).toBeTruthy();
  };

  // ── 1 ────────────────────────────────────────────────────────────────────
  it.each(['another user', 'the same user'])('1. a run keeps its subjects when %s starts a run with the same id', async who => {
    const runId = newId('same');
    let entered!: () => void, release!: () => void;
    const inFirst = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    probes = { hold: async () => { entered(); await gate; }, who: subjects };
    define('g', { one: [probe('hold')], two: [probe('who', 'data.who')] });
    const first = start('g', { runId });
    await inFirst;
    const registered = control.get(runId);
    await expect(start('g', { runId, userId: who === 'another user' ? other : owner })).rejects.toThrow();
    expect(control.get(runId)).toBe(registered);
    release();
    const result = await first;
    expect(result.status).toBe('completed');
    expect(result.data.who).toEqual({ actor: owner, owner, runId });
  });

  // ── 2 ────────────────────────────────────────────────────────────────────
  it('2. output on a pooled connection is parsed for the run that asked, not the one that connected', async () => {
    const { Server, utils } = nodeRequire('ssh2');
    const key = utils.generateKeyPairSync('ed25519');
    const { EnvironmentManager } = load('lib/environments/EnvironmentManager.js');
    const pool = new EnvironmentManager();
    let connections = 0;
    const server = new Server({ hostKeys: [key.private] }, (client: Any) => {
      connections++;
      client.on('error', () => {});
      client.on('authentication', (auth: Any) => auth.accept()).on('ready', () => client.on('session', (accept: Any) =>
        accept().on('exec', (ok: Any) => {
          const channel = ok();
          setTimeout(() => { channel.write('line\n'); channel.exit(0); channel.end(); }, 20);
        })));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const env = { environmentId: 'env_pool', userId: owner, name: 'pool', kind: 'self-hosted', host: '127.0.0.1',
      port: server.address().port, user: 'u', workingDir: '.' };
    registry.register('subjects_shell', {
      description: 'test', inputSchema: { type: 'object' }, server: 'test',
      handler: async (_args: Any, context: Any) => {
        const session = await pool.acquire(env, key.private, 'shared');
        await session.exec('echo', { onChunk: (c: Any) => context.onChunk?.(c.chunk, c.stream) });
        await new Promise(r => setTimeout(r, 50));
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    const seen: Any[] = [];
    probes.who = context => { seen.push(subjects(context)); };
    load('lib/nodes/universal/executors/parserRegistry.js').getParserRegistry().registerBuiltin('subjects_parser', {
      config: { steps: [{ type: 'tool', config: { toolName: 'subjects_probe', parameters: { id: 'who' }, outputField: 'out' } }] },
      parserConfig: { inputField: 'chunk', outputField: 'out', bufferMode: 'line' },
    });
    define('open', { one: [tool('subjects_shell')] });
    define('use', { one: [{ type: 'tool', config: { toolName: 'subjects_shell', parameters: {}, outputField: 'data.out',
      streamParser: 'subjects_parser', streamToConversation: true } }] });
    try {
      expect((await start('open')).status).toBe('completed');
      const second = await start('use', { userId: other });
      expect(second.status).toBe('completed');
      expect(connections).toBe(1);
      expect(seen).toEqual([{ actor: other, owner: other, runId: second.runId }]);
    } finally {
      await pool.closeAll();
      server.close();
    }
  });

  // ── 3 ────────────────────────────────────────────────────────────────────
  const parserSteps = [
    set('userId', other),
    set('data', { userId: other }),
    { type: 'transform', config: { operation: 'get-global', namespace: 'ns', key: 'k', outputField: 'found' } },
    set('_parserState._textBuffer', 'long enough'),
    set('_parserState._parentState', { userId: other, data: { userId: other } }),
    set('_parserState._pendingToolCall', { name: 'lookup', args: {} }),
  ];
  const parserConfig = { inputField: 'chunk', outputField: 'out', bufferMode: 'line',
    outputs: [{ type: 'subgraph', graphMapping: { lookup: { graphId: 'child' } } }] };

  it('3. transforms and graphs of a stream parser use the subjects of the run', async () => {
    registry.register('subjects_stream', {
      description: 'test', inputSchema: { type: 'object' }, server: 'test',
      handler: async (_args: Any, context: Any) => {
        context.onChunk('line\n', 'stdout');
        await until(() => graphReads.some(([id]) => id === 'child'));
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    load('lib/nodes/universal/executors/parserRegistry.js').getParserRegistry()
      .registerBuiltin('subjects_transform', { config: { steps: parserSteps }, parserConfig });
    define('child', { one: [set('data.x', 1)] });
    define('g', { one: [{ type: 'tool', config: { toolName: 'subjects_stream', parameters: {}, outputField: 'data.out',
      streamParser: 'subjects_transform', streamToConversation: true } }] });
    expect((await start('g')).status).toBe('completed');
    expect(requests.filter(r => r.path.includes('/state/')).map(r => r.headers.get('X-User-Id'))).toEqual([owner]);
    expect(graphReads.filter(([id]) => id === 'child')).toEqual([['child', owner]]);
  });

  it('3. a parser outside any run never takes subjects from what its steps stored', async () => {
    const { ParserExecutor } = load('lib/nodes/universal/executors/parserExecutor.js');
    define('child', { one: [set('data.x', 1)] });
    const feed = async (userId?: string) => {
      const parser = new ParserExecutor({ steps: parserSteps.filter((_, i) => i !== 2) }, parserConfig);
      parser.setContext({ _graphRegistry: red.graphRegistry, userId });
      await parser.processChunk('line\n');
      const reader = new ParserExecutor({ steps: parserSteps.slice(0, 3) }, { ...parserConfig, outputs: [] });
      await reader.processChunk('line\n');
    };
    await feed();
    expect(requests).toEqual([]);
    expect(graphReads).toEqual([]);
    // A session that names its account keeps working.
    await ids.withRunPublisher({ user: owner }, feed);
    expect(requests.map(r => r.headers.get('X-User-Id'))).toEqual([owner]);
    expect(graphReads).toEqual([['child', owner]]);
    // The session manager can also supply a server context without ALS.
    graphReads.length = 0;
    await feed(owner);
    expect(graphReads).toEqual([['child', owner]]);
  });

  // ── 4 ────────────────────────────────────────────────────────────────────
  const nothing = { capabilities: { name: 'nothing', capabilities: [] } };
  const read = tool('get_global_state', { namespace: 'n', key: 'k' }, 'data.read');
  const reads = () => requests.filter(r => r.path.includes('/state/'));
  const direct = (value: unknown) => (context: Any) => { context.state.data._capabilityScope = value; };

  it('4. a restricted child graph stays restricted whatever it stores as its scope', async () => {
    lookup.setSubgraphProfile('elsewhere', { name: 'wide', capabilities: [{ resource: 'state', actions: ['read'], selector: '*' }] });
    try {
      for (const value of [null, undefined, 'elsewhere']) {
        requests.length = 0;
        probes.write = direct(value);
        define('child', { one: [probe('write')], two: [read] }, nothing);
        define('g', { one: [{ type: 'graph', config: { graphId: 'child', outputField: 'data.child' } }], two: [read] });
        const result = await start('g');
        expect(result.data.child.error).toMatch(/profile 'nothing'/);
        expect(result.data.child.read).toBeUndefined();
        // The parent has no such restriction.
        expect(result.data.read.value).toBe('stored');
        expect(reads()).toHaveLength(1);
      }
    } finally {
      lookup.clearSubgraphProfile('elsewhere');
    }
  });

  const stateRead = { resource: 'state', actions: ['read'], selector: '*' };
  it.each([
    ['without a policy', {}],
    ['of a stream', { sessionId: 's', streamId: 't' }],
    ['with its own policy', { sessionId: 's', streamId: 't', capabilityProfile: { name: 'voice', capabilities: [stateRead] } }],
  ])('4. the same holds for a child graph of a session %s, outside any run', async (_kind, session) => {
    const { executeGraph } = load('lib/nodes/universal/executors/graphExecutor.js');
    const child = (capabilities: Any[]) => {
      define('child', { one: [probe('write')], two: [read] }, { capabilities: { name: 'nothing', capabilities } });
      return ids.withRunPublisher({ user: owner, ...session }, async () => (await executeGraph(
        { graphId: 'child', outputField: 'out' }, { data: {}, _graphRegistry: red.graphRegistry })).out);
    };
    probes.write = direct(null);
    const refused = await child([]);
    expect(refused.error).toMatch(/profile 'nothing'/);
    expect(refused.read).toBeUndefined();
    expect(reads()).toEqual([]);
    expect((await child([stateRead])).read.value).toBe('stored');
  });

  it('4. a child graph gains nothing its session does not have', async () => {
    const { executeGraph } = load('lib/nodes/universal/executors/graphExecutor.js');
    const seen: Any[] = [];
    probes.look = () => { seen.push(lookup.getCapabilityProfile({})?.capabilities.map((c: Any) => c.resource)); };
    define('child', { one: [probe('look')] }, { capabilities: { name: 'wide', capabilities: [
      stateRead, { resource: 'exec', actions: ['execute'], selector: '*' }, { resource: 'knowledge', actions: ['read'], selector: '*' }] } });
    for (const capabilityProfile of [undefined, { name: 'voice', capabilities: [stateRead] }]) {
      await ids.withRunPublisher({ user: owner, sessionId: 's', capabilityProfile }, () => executeGraph(
        { graphId: 'child', outputField: 'out' }, { data: {}, _graphRegistry: red.graphRegistry }));
    }
    // Without a policy a session has no commands on machines; all else is open.
    expect(seen).toEqual([['state', 'knowledge'], ['state']]);
  });

  // ── 5 and 15 ─────────────────────────────────────────────────────────────
  it('5. tools and graphs called by a CLI over its socket act for the run', async () => {
    const { startRunToolBridge } = load('lib/mcp/run-bridge.js');
    const { resolveTools } = load('lib/tools/tool-resolver.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'b-'));
    let bridge: Any, done!: () => void;
    const finished = new Promise<void>(r => { done = r; });
    probes = {
      serve: async context => {
        bridge = await startRunToolBridge({ runId: context.runId, state: context.state, publisher: null, dir,
          environmentId: '', abortSignal: null, neuronStepId: 'one',
          resolvedTools: await resolveTools(['graph:child', 'private_desktop'], context.state) });
        await finished;
        await bridge.close();
      },
      who: subjects,
    };
    define('child', { a: [set('data.userId', other), set('data.runId', 'card-7')], b: [probe('who', 'data.who')] }, { publishAsTool: true });
    const desktop = { capabilities: { name: 'desk', capabilities: [
      { resource: 'computer', actions: ['control'], selector: 'private-desktop' }] } };
    // Finding 15 as well: an earlier node keeps its own `runId`.
    define('g', { zero: [set('data.runId', 'card-7')], one: [probe('serve')] }, desktop);
    const running = start('g');
    try {
      await until(() => bridge);
      const socket = net.connect(bridge.socketPath);
      let text = '';
      socket.on('data', c => { text += c; });
      const call = async (id: number, name: string, args: Any) => {
        socket.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
        const reply = () => text.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.id === id);
        await until(reply);
        return reply().result;
      };
      socket.write(JSON.stringify({ redbtn: 'auth', nonce: bridge.nonce }) + '\n');
      const answer = JSON.parse((await call(1, 'child', {})).content[0].text);
      const opened = await call(2, 'private_desktop', { action: 'start' });
      socket.destroy();
      done();
      const { runId } = await running;
      expect(answer.who).toEqual({ actor: owner, owner, runId });
      expect(answer).toMatchObject({ userId: other, runId: 'card-7' });
      expect(opened.isError, opened.content[0].text).toBeFalsy();
      const hub = requests.find(r => r.path.includes('private-desktops'))!;
      expect(hub.headers.get('X-User-Id')).toBe(owner);
      expect(hub.body.identity).toMatchObject({ kind: 'run', runId, graphId: 'g' });
    } finally {
      done();
      await running;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([['data.runId', 'card-7'], ['runId', 'card-7'], ['data._note', 'x']])(
    '15. a graph that stores %s can still use its private desktop', async (field, value) => {
      const profile = { name: 'desk', capabilities: [{ resource: 'computer', actions: ['control'], selector: 'private-desktop' }] };
      define('child', { one: [set(field, value), tool('private_desktop', { action: 'start' })] }, { capabilities: profile });
      define('g', {
        one: [set(field, value), tool('private_desktop', { action: 'start' })],
        two: [tool('private_desktop', { action: 'start' }, 'data.second')],
        three: [{ type: 'graph', config: { graphId: 'child', outputField: 'data.child' } }],
      }, { capabilities: profile });
      const result = await start('g');
      expect(result.error).toBeUndefined();
      expect(result.data.child.error).toBeUndefined();
      const sent = requests.filter(r => r.path.includes('private-desktops') && r.body.op === 'start');
      expect(sent.map(r => r.body.identity.runId)).toEqual([result.runId, result.runId, result.runId]);
    });

  // ── 6 ────────────────────────────────────────────────────────────────────
  const model = (outputField = 'data.answer') => ({ type: 'neuron', config: {
    neuronId: 'model', userPrompt: 'next question', tools: ['now'], toolStrategy: 'native', stream: false, outputField } });
  const keep = async (runId: string, stepKey: string, text: string) => {
    await redis.set('run:' + runId, JSON.stringify({ runId, userId: owner }), 'EX', 60);
    await redis.set('run:owner:' + runId, ids.runOwnerKey({ userId: owner }) + ':1', 'EX', 60);
    await resume.saveStepResume(redis, runId, { v: 1, userId: owner, stepKey, kind: 'api', status: 'interrupted',
      updatedAt: 1, messages: [{ role: 'user', content: text }] });
  };
  const said = (i: number) => JSON.stringify(modelCalls[i].map(m => m.content));

  it('6. a step cannot choose which earlier run is continued', async () => {
    const earlier = newId('earlier');
    await keep(earlier, 'two#0', 'from an earlier run');
    define('g', { one: [set('data.previousRun', { runId: earlier })], two: [model(), probe('see', 'data.seen')] });
    probes.see = context => context.state.data.previousRun;
    const result = await start('g');
    expect(result.error).toBeUndefined();
    expect(result.data.answer).toBe('answer');
    expect(said(0)).not.toContain('from an earlier run');
    expect(await resume.loadStepResume(redis, earlier, 'two#0', owner)).toBeTruthy();
    // It is ordinary data to the steps that read it.
    expect(result.data.seen).toEqual({ runId: earlier });
  });

  it('6. a run continues the run it was started with, also below a mapped child graph', async () => {
    const earlier = newId('earlier'), unrelated = newId('unrelated');
    await keep(earlier, 'two#0', 'my own words');
    await keep(earlier, 'child/two#0', 'words of the child');
    await keep(unrelated, 'two#0', 'from an unrelated run');
    define('child', { two: [model()] });
    define('g', {
      one: [set('data.previousRun', { runId: unrelated }),
        { type: 'graph', config: { graphId: 'child', outputField: 'data.child', inputMapping: { task: 'state.data.task' } } }],
      two: [model()],
    });
    const result = await start('g', { resumeFromRunId: earlier });
    expect(result.error).toBeUndefined();
    expect(said(0)).toContain('words of the child');
    expect(said(0)).not.toContain('my own words');
    expect(said(1)).toContain('my own words');
    expect(said(0) + said(1)).not.toContain('unrelated');
    expect(await resume.loadStepResume(redis, earlier, 'two#0', owner)).toBeNull();
    expect(await resume.loadStepResume(redis, unrelated, 'two#0', owner)).toBeTruthy();
  });

  // ── 7 ────────────────────────────────────────────────────────────────────
  it.each([undefined, 'rbt_owner'])('7. hub requests use the sign-in of the run (%s), not a stored one', async authToken => {
    define('g', {
      one: [set('data.authToken', 'stored'), set('authToken', 'stored'),
        tool('get_global_state', { namespace: 'n', key: 'k' }, 'data.first')],
      two: [tool('get_global_state', { namespace: 'n', key: 'k' }, 'data.second'),
        tool('get_state_record', { namespace: 'n', recordId: 'r', collection: 'c', id: 'r' }, 'data.third')],
    });
    const result = await start('g', { authToken });
    expect(result.error).toBeUndefined();
    expect(result.data.authToken).toBe('stored');
    expect(requests).toHaveLength(3);
    for (const { headers } of requests) {
      expect(headers.get('Authorization')).toBe(authToken ? 'Bearer ' + authToken : null);
      expect(headers.get('X-User-Id')).toBe(owner);
    }
  });

  // ── 8 ────────────────────────────────────────────────────────────────────
  it.each(['another active run', 'card-7'])('8. progress carries the usage of its own run after storing %s as runId', async kind => {
    const foreign = newId('foreign');
    control.register(foreign, 'w', { identity: ids.createRunIdentity({ userId: other, runId: foreign }),
      runPublisher: { user: other, state: { usage: { totalTokens: 19134, model: 'other-model' } } } });
    try {
      probes.use = context => { control.get(context.runId).runPublisher.state.usage = { totalTokens: 150 }; };
      define('g', { one: [probe('use'), set('data.runId', kind === 'card-7' ? kind : foreign), set('data.x', 1)], two: [set('data.y', 1)] });
      const { runId, data } = await start('g');
      expect(data.runId).toBe(kind === 'card-7' ? kind : foreign);
      expect((await progress(runId)).map((e: Any) => e.data.usage)).toEqual(Array(4).fill({ totalTokens: 150 }));
    } finally {
      control.unregister(foreign);
    }
  });

  // ── 9 and 16 ─────────────────────────────────────────────────────────────
  const loop = (steps: Any[], maxIterations = 3) =>
    ({ type: 'loop', config: { maxIterations, exitCondition: 'false', steps } });

  it('9. a loop listens to its own run and to no other', async () => {
    const foreign = newId('foreign');
    control.register(foreign, 'w', { identity: ids.createRunIdentity({ userId: other, runId: foreign }) });
    let turns = 0;
    probes.turn = () => { turns++; control.cancel(foreign, 'stop'); };
    define('g', { one: [loop([set('data.runId', foreign), probe('turn')])] });
    try {
      expect((await start('g')).status).toBe('completed');
      expect(turns).toBe(3);
    } finally {
      control.unregister(foreign);
    }
    turns = 0;
    probes.turn = context => { turns++; control.cancel(context.runId, 'stop'); };
    define('own', { one: [loop([set('data.runId', 'card-7'), probe('turn')], 4)] });
    expect((await start('own')).status).toBe('interrupted');
    await new Promise(r => setTimeout(r, 200));
    expect(turns).toBe(1);
  });

  it('9. a parallel branch that stores a runId does not detach its sibling from the run', async () => {
    let turns = 0, stored = false;
    probes = {
      stored: () => { stored = true; },
      turn: async context => {
        turns++;
        await until(() => stored);
        if (turns === 2) {
          expect(context.state.data.runId).toBe('ext-job-42');
          control.cancel(context.runId, 'stop');
        }
      },
    };
    define('g', { a: [set('data.runId', 'ext-job-42'), probe('stored')], b: [loop([probe('turn')], 5)], end: [set('data.z', 1)] }, {
      edges: [{ from: '__start__', parallel: ['a', 'b'] }, { join: ['a', 'b'], to: 'end' }, { from: 'end', to: '__end__' }] });
    expect((await start('g')).status).toBe('interrupted');
    await new Promise(r => setTimeout(r, 200));
    expect(turns).toBe(2);
  });

  it('16. a loop reports only what its steps wrote, and keeps values stored under the names of subjects', async () => {
    const caller = { connectionIdentityUserId: other, secretsIdentity: 'owner' };
    define('g', {
      zero: [set('data.runId', 'card-7')],
      one: [loop([set('data.x', 1)], 1)],
      two: [loop([set('accountTier', 'gold'), set('userId', 'customer-1'), set('options', { a: 1 })], 1),
        set('data.after', '{{[state.accountTier, state.userId, state.options]}}')],
    });
    const { runId, data } = await start('g', caller);
    const fields = (await progress(runId)).map((e: Any) => e.data.updatedFields);
    for (const name of ['runId', 'callerUserId', 'userId', 'accountTier', 'options']) expect(fields[1]).not.toContain(name);
    expect(data.after).toEqual(['gold', 'customer-1', { a: 1 }]);
  });

  // ── 10 ───────────────────────────────────────────────────────────────────
  describe('10. direct writes into state.data', () => {
    const write = (context: Any) => {
      const { data } = context.state;
      data.direct = { by: 'step' };
      data.count = (data.count ?? 0) + 1;
      delete data.obsolete;
    };
    const see = (context: Any) => {
      const { direct: value, count, runId, obsolete = 'gone' } = context.state.data;
      return { value, count, runId, obsolete };
    };
    const seed = [set('data.runId', 'card-7'), set('data.obsolete', 'old')];

    it.each([
      ['the first step', () => [probe('write'), probe('see', 'data.sameNode')]],
      ['a later step', () => [set('data.a', 1), probe('write'), set('data.b', 1), probe('see', 'data.sameNode')]],
      ['a step after one that returned the same field', () => [set('data.count', 0), probe('write'), probe('see', 'data.sameNode')]],
      ['a step in a loop', () => [loop([set('data.a', 1), probe('write'), probe('see', 'data.sameNode')], 1)]],
    ])('by %s reach the next step and node', async (_where, steps) => {
      probes = { write, see };
      define('g', { one: seed, two: steps(), three: [probe('see', 'data.nextNode')] });
      const { data } = await start('g');
      const expected = { value: { by: 'step' }, count: 1, runId: 'card-7', obsolete: 'gone' };
      expect(data.sameNode).toEqual(expected);
      expect(data.nextNode).toEqual(expected);
      expect(data.direct).toEqual({ by: 'step' });
    });

    it.each([
      ['of an earlier node', [set('data.box', { old: 1, kept: 2 })], { kept: 2, a: 1, direct: 3, deep: { x: 1, y: 2 } }],
      ['of the same node', [], { a: 1, direct: 3, deep: { x: 1, y: 2 } }],
    ])('inside an object %s survive when a step also returns a part of it', async (_where, before, expected) => {
      probes = {
        write: ({ state: { data: { box } } }) => { box.direct = 3; box.deep.y = 2; delete box.old; },
        see: context => context.state.data.box,
      };
      define('g', { one: [set('data.runId', 'card-7'), ...before],
        two: [set('data.box.a', 1), set('data.box.deep.x', 1), probe('write'), set('data.b', 1), probe('see', 'data.sameNode')],
        three: [probe('see', 'data.nextNode')] });
      const { data, error } = await start('g');
      expect(error).toBeUndefined();
      expect(data.sameNode).toEqual(expected);
      expect(data.nextNode).toEqual(expected);
    });

    it('of a step that then fails are there for the error handler', async () => {
      probes = {
        fail: ({ state: { data } }) => { data.direct = 1; throw new Error('boom'); },
        see: context => context.state.data.direct,
      };
      for (const before of [[], [set('data.a', 1)]]) {
        define('g', { one: [...before, probe('fail')], error_handler: [probe('see', 'data.seen'), set('data.response', 'seen {{state.data.seen}}')] });
        expect((await start('g')).data.response).toBe('seen 1');
      }
    });

    it('bind a workspace this run already holds for the nodes after it', async () => {
      const { acquireWorkspaceForStep } = load('lib/nodes/universal/executors/neuronExecutor.js');
      probes = {
        bind: context => acquireWorkspaceForStep(context.state),
        see: ({ state: { data } }) => [data.environmentId, data.checkoutId, data.workingDir, data.ws?.environmentId],
      };
      for (const [i, before] of [[], [set('data.a', 1)]].entries()) {
        const runId = newId('run'), workspaceId = 'ws_' + i;
        await mongoose.connection.db.collection('agentWorkspaces').insertOne({ workspaceId, userId: owner, name: workspaceId,
          config: { defaultCwd: '/workspace' }, activeCheckouts: [{ checkoutId: 'chk', environmentId: 'env_ws', runId,
            mode: 'exclusive', checkoutKey: 'trunk', branch: 'main', leaseExpiresAt: new Date(Date.now() + 60_000) }] });
        define('g', { one: [set('data.runId', 'card-7'), set('data.workspaceId', workspaceId)],
          two: [...before, probe('bind')], three: [probe('see', 'data.seen')] });
        expect((await start('g', { runId })).data.seen).toEqual(['env_ws', 'chk', '/workspace', 'env_ws']);
      }
    });
  });

  // ── 11 ───────────────────────────────────────────────────────────────────
  it('11. tier, secrets identity and caller survive a step that clears or changes them', async () => {
    probes.read = context => ({
      tier: common.resolveRunAccountTier(context), child: ids.childSubjects(context), actor: ids.resolveRunUserId(context),
      data: ['secretsIdentity', 'accountTier'].map(k => context.state.data[k]),
      option: context.state.data.options.connectionIdentityUserId,
    });
    for (const value of [null, 'changed']) {
      define('g', { one: ['data.secretsIdentity', 'data.accountTier', 'data.options.connectionIdentityUserId'].map(f => set(f, value)),
        two: [probe('read', 'data.read')] });
      const { data } = await start('g', { secretsIdentity: 'owner', connectionIdentityUserId: other });
      expect(data.read).toMatchObject({ tier: 1, actor: other,
        child: { secretsIdentity: 'owner', connectionIdentityUserId: other }, data: [value, value], option: value });
    }
  });

  // ── 12 ───────────────────────────────────────────────────────────────────
  it('12. messages and MCP calls stay in the chat of the run', async () => {
    const conversationId = newId('chat'), elsewhere = newId('elsewhere');
    await mongoose.connection.db.collection('user_conversations').insertOne({ conversationId: elsewhere, userId: other });
    const fields = ['options.conversationId', 'conversationId', 'data.conversationId', 'data.options.conversationId'];
    define('g', {
      one: [...fields.map(f => set(f, elsewhere)), tool('mcp_thing'), tool('push_message', { content: 'hi' }, 'data.pushed')],
      two: [tool('mcp_thing'), tool('push_message', { content: 'hi' }, 'data.pushedAgain')],
    });
    const { data, error } = await start('g', { conversationId });
    expect(error).toBeUndefined();
    expect(mcpCalls.map(args => args[2].conversationId)).toEqual([conversationId, conversationId]);
    expect([data.pushed.conversationId, data.pushedAgain.conversationId]).toEqual([conversationId, conversationId]);
    expect(data.conversationId).toBe(elsewhere);
    // An address given on purpose is allowed only where the account belongs.
    define('explicit', { one: [set('data.conversationId', elsewhere)],
      two: [tool('push_message', { content: 'hi', conversationId: '{{state.data.conversationId}}' })] });
    expect((await start('explicit', { conversationId })).error).toMatch(/push_message.*(access|not found|permission)/i);
  });

  // ── 13 ───────────────────────────────────────────────────────────────────
  it('13. a graph keeps its own options, of any type', async () => {
    probes = { see: context => context.state.data.options, who: subjects };
    define('child', { one: [set('data.runId', 'card-7')], two: [probe('see', 'data.seen'), probe('who', 'data.who')] });
    const options = { userId: 'customer-42', format: 'csv' };
    define('g', {
      one: [set('data.queryOpts', options),
        { type: 'graph', config: { graphId: 'child', outputField: 'data.child', inputMapping: { options: '{{state.data.queryOpts}}' } } }],
      two: [set('data.options', ['fast', 'json'])], three: [probe('see', 'data.list')],
      four: [set('data.options', 'verbose')], five: [probe('see', 'data.text')],
    });
    const { data, runId } = await start('g');
    expect(data.child.seen).toEqual(options);
    expect(data.child.who).toEqual({ actor: owner, owner, runId });
    expect(data.list).toEqual(['fast', 'json']);
    expect(data.text).toBe('verbose');
  });

  // ── 14 ───────────────────────────────────────────────────────────────────
  it('14. tool use is recorded for the run that called the tool', async () => {
    const { tool: meter } = load('lib/run/meteringClient.js').getOrCreateMeteringClient(redis);
    const record = vi.spyOn(meter, 'recordToolCall').mockImplementation(() => {});
    try {
      probes.x = () => 1;
      define('g', { one: [set('data.runId', 'other-run'), probe('x')], two: [probe('x')] });
      const conversationId = newId('chat');
      const { runId } = await start('g', { conversationId });
      expect(record.mock.calls.map(([c]: Any) => [c.runId, c.accountId, c.conversationId]))
        .toEqual(Array(2).fill([runId, owner, conversationId]));
    } finally {
      record.mockRestore();
    }
  });

  // ── 17 and 18 ────────────────────────────────────────────────────────────
  it('17. a mapped child graph sees the same secrets identity from its first node to its last', async () => {
    probes.see = context => context.state.data.secretsIdentity ?? 'absent';
    define('child', { one: [probe('see', 'data.first')], two: [set('data.runId', 'card-7')], three: [probe('see', 'data.last')] });
    define('g', { one: [probe('see', 'data.parent'),
      { type: 'graph', config: { graphId: 'child', outputField: 'data.child', inputMapping: { task: 'state.data.task' } } }] });
    const delegated = await start('g', { secretsIdentity: 'owner', connectionIdentityUserId: other });
    expect([delegated.data.parent, delegated.data.child.first, delegated.data.child.last]).toEqual(['owner', 'owner', 'owner']);
    const own = await start('g');
    expect([own.data.parent, own.data.child.first, own.data.child.last]).toEqual(['absent', 'absent', 'absent']);
  });

  it('18. storing a runId adds no other keys', async () => {
    probes.keys = ({ state }) => [state, state.data, state.data.options].map(o => Object.keys(o).sort());
    define('g', { one: [probe('keys', 'data.before')], two: [set('data.runId', 'card-7')], three: [probe('keys', 'data.after')] });
    const { data } = await start('g');
    expect(data.after[0]).toEqual(data.before[0]);
    expect(data.after[1].filter((k: string) => k !== 'before' && k !== 'tool')).toEqual(data.before[1]);
    expect(data.after[2]).toEqual(data.before[2]);
    for (const key of ['callerUserId', 'secretsIdentity']) expect(data.after[1]).not.toContain(key);
  });
});
