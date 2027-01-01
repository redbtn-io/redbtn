/**
 * What a graph writes into its state is its own business: the engine goes by
 * what the run was started with. Real `run()`, compiler, nodes and tools; only
 * the hub, Redis and the model are stand-ins (`_real-run.ts`).
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIST, graph, loadEngine, memoryRedis, set, tool, type Step } from './_real-run';

const subgraph = (graphId: string, extra: object = {}): Step => ({ type: 'graph', config: { graphId, outputField: 'data.sub', ...extra } });

describe.skipIf(!existsSync(DIST) && !process.env.CI)('state written by a graph', () => {
  let engine: ReturnType<typeof loadEngine>;
  let requests: Array<{ url: string; headers: Headers }>;
  beforeAll(() => { engine = loadEngine(); });
  beforeEach(() => {
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    // These tests exercise successful reads and desktop operations as the
    // owner. The caller grants are independent of each graph declaration.
    vi.spyOn(engine.load('lib/accounts/account-doc.js'), 'loadAccountDoc').mockResolvedValue({
      capabilityProfile: { name: 'fixture', capabilities: [
        { resource: 'state', actions: ['read'], selector: '*' },
        { resource: 'computer', actions: ['control'], selector: 'private-desktop' },
      ] },
    });
    vi.stubEnv('INTERNAL_SERVICE_KEY', 'service-key');
    vi.stubEnv('WEBAPP_URL', 'http://hub.test');
    requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: RequestInit = {}) => {
      requests.push({ url: String(url), headers: new Headers(init.headers) });
      return Response.json({ ok: true, exists: true, value: 1, status: 'ready', environmentId: 'vd_1', name: 'Guest', expiresAt: '2026-12-01T00:00:00.000Z' });
    }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  /** Hands every context a `look` step gets to the test. */
  function watch() {
    const seen: any[] = [];
    engine.probe('look', (context) => { seen.push({ ...context, state: { ...context.state, data: structuredClone(context.state.data) } }); });
    return seen;
  }

  describe('the capability profile of a subgraph', () => {
    const rights = (selector: string) => ({ name: selector, capabilities: [{ resource: 'state', actions: ['read'], selector }] });
    const read = tool('get_global_state', { namespace: 'other', key: 'k' });
    const reads = () => requests.filter((r) => r.url.includes('/namespaces/other')).length;
    const jailed = (steps: Step[][], ...more: any[]) => engine.run([graph('top', [[subgraph('jailed')]]), graph('jailed', steps, { capabilities: rights('mine') }), ...more]);

    it.each<[string, Step[][]]>([
      ['a step before it', [[set('data._capabilityScope', null)], [read]]],
      ['a step of the same node', [[set('data._capabilityScope', null), read]]],
      ['a step before a nested graph', [[set('data._capabilityScope', null), subgraph('inner')]]],
    ])('holds whatever is written by %s', async (_name, steps) => {
      await jailed(steps, graph('inner', [[read]]));
      expect(reads()).toBe(0);
    });

    it('retains the caller ceiling when mapping input into a nested graph', async () => {
      vi.stubEnv('REDBTN_CALLER_GRANTS', 'enforce');
      await jailed([[subgraph('inner', { inputMapping: { q: 'state.data.query' } })]], graph('inner', [[read]]));
      expect(reads()).toBe(0);
    });

    it('is not the one of another run', async () => {
      let scope: unknown;
      let finish = () => {};
      const entered = new Promise<void>((go) => engine.probe('hold', async ({ state }) => {
        scope = state.data._capabilityScope;
        go();
        await new Promise<void>((done) => { finish = done; });
      }));
      const wide = engine.run([graph('top', [[subgraph('wide')]]), graph('wide', [[tool('hold')], [read]], { capabilities: rights('*') })]);
      await entered;
      expect(scope).toMatch(/^subgraph_wide_/);
      await jailed([[set('data._capabilityScope', scope), read]]);
      expect(reads()).toBe(0);
      finish();
      await wide;
      expect(reads()).toBe(1); // the wide one keeps its own
    });

    it('ends with the subgraph', async () => {
      await engine.run([graph('top', [[subgraph('jailed')], [read]]), graph('jailed', [[set('data.x', 1)]], { capabilities: rights('mine') })]);
      expect(reads()).toBe(1);
    });
  });

  describe('the run a step continues', () => {
    const neuron: Step = { type: 'neuron', config: { neuronId: 'm', userPrompt: 'go', outputField: 'data.response', tools: ['now'], toolStrategy: 'native' } };
    const record = JSON.stringify({ v: 1, stepKey: 'n2#0', kind: 'api', status: 'interrupted', updatedAt: 1, messages: [{ role: 'user', content: 'EARLIER' }] });

    it.each<[string, Step, object, boolean]>([
      ['is the one it was started for', set('data.x', 1), { resumeFromRunId: 'earlier' }, true],
      ['is no other a step names', set('data.previousRun', { runId: 'earlier' }), {}, false],
      ['is no other when it continues one', set('data.previousRun.runId', 'earlier'), { resumeFromRunId: 'own' }, false],
    ])('%s', async (_name, first, options, continued) => {
      const redis = memoryRedis();
      await redis.hset('run:step-resume:earlier', 'n2#0', record);
      const prompts: string[] = [];
      const neuronRegistry = {
        getModel: async () => ({ bindTools: () => ({}) }), getConfig: async () => ({ model: 'm', provider: 'openai' }),
        callNeuron: async (_id: string, _user: string, messages: any[]) => { prompts.push(JSON.stringify(messages.map((m) => m.content))); return { content: 'done', tool_calls: [] }; },
      };
      const result = await engine.run([graph('top', [[first], [neuron]])], options, { message: 'hi' }, { redis, neuronRegistry });
      expect(result.status).toBe('completed');
      expect(prompts.join().includes('EARLIER')).toBe(continued);
      expect(redis.hashes.get('run:step-resume:earlier').size).toBe(continued ? 0 : 1);
    });
  });

  it.each(['authToken', 'data.authToken'])('%s is a field like any other, not a sign-in', async (field) => {
    const read = tool('get_global_state', { namespace: 'n', key: 'k' });
    const result = await engine.run([graph('top', [
      [set(field, 'theirs'), read, set('data.copy', '{{state.authToken || state.data.authToken}}')], [tool('get_state_record', { namespace: 'n', recordId: 'r' })],
    ])]);
    expect(requests.map(({ headers }) => [headers.get('authorization'), headers.get('x-user-id'), headers.get('x-internal-key')])).toEqual([[null, 'owner', 'service-key'], [null, 'owner', 'service-key']]);
    expect(result.data.copy).toBe('theirs');
  });

  describe('the conversation of an MCP call', () => {
    /** Runs `steps` after a step that wrote `field`, and returns what the MCP server was told. */
    async function told(field: string, step: Step, options: object, red: object = {}) {
      const conversations: unknown[] = [];
      const callMcpTool = async (_tool: string, _args: object, meta: any) => { conversations.push(meta.conversationId); return { content: [{ type: 'text', text: 'ok' }] }; };
      const result = await engine.run([graph('top', [[set(field, 'conv-other'), step]])], options, { message: 'hi' }, { callMcpTool, ...red });
      expect(result.error).toBeUndefined();
      return conversations;
    }
    const model = () => {
      const turns = [{ content: '', tool_calls: [{ id: 'c1', name: 'find', args: {} }] }, { content: 'done', tool_calls: [] }];
      return { getModel: async () => ({ bindTools: () => ({}) }), getConfig: async () => ({ model: 'm', provider: 'openai' }), callNeuron: async () => turns.shift() };
    };
    /** What a command line agent does: asks for the tool over the socket of its step. */
    const askBridge = async ({ state }: any) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'b-'));
      const bridge = await engine.load('lib/mcp/run-bridge.js').startRunToolBridge({
        runId: state.runId, state, publisher: null, environmentId: '', abortSignal: null, neuronStepId: 's', dir,
        resolvedTools: [{ name: 'find', source: 'mcp', description: '', inputSchema: { type: 'object', properties: {} } }],
      });
      const socket = connect(bridge.socketPath);
      const answered = new Promise((done) => socket.once('data', done));
      socket.write(`${JSON.stringify({ redbtn: 'auth', nonce: bridge.nonce })}\n${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find', arguments: {} } })}\n`);
      await answered;
      socket.destroy();
      await bridge.close();
    };
    const ways: Array<[string, () => Step, () => object]> = [
      ['a step', () => tool('find'), () => ({})],
      ['a model', () => ({ type: 'neuron', config: { neuronId: 'm', userPrompt: 'go', outputField: 'data.response', tools: ['mcp:find'], toolStrategy: 'native' } }), () => ({ neuronRegistry: model() })],
      ['a command line agent', () => { engine.probe('agent', askBridge); return tool('agent'); }, () => ({})],
    ];

    it.each(ways)('is that of the run, called by %s', async (_name, step, red) => {
      for (const field of ['options.conversationId', 'data.options.conversationId']) {
        expect(await told(field, step(), { conversationId: 'conv-own' }, red())).toEqual(['conv-own']);
        expect(await told(field, step(), {}, red())).toEqual([undefined]);
      }
      expect(await told('data.x', step(), { conversationId: 'conv-own' }, red())).toEqual(['conv-own']);
    });
  });

  describe('a field called options', () => {
    const own = { userId: 'customer-42', format: 'csv' };
    it('keeps what the graph put there, in the run and in a subgraph it is mapped to', async () => {
      const seen = watch();
      await engine.run([
        graph('top', [[set('data.mine', own)], [subgraph('part', { inputMapping: { options: 'state.data.mine' } })], [set('data.options', ['a'])], [tool('look')], [set('data.runId', 'card-7')], [tool('look')]]),
        graph('part', [[tool('look')], [set('data.runId', 'card-7')], [tool('look')]]),
      ]);
      expect(seen.map(({ state }) => state.data.options)).toEqual([expect.objectContaining(own), expect.objectContaining(own), ['a'], ['a']]);
    });

    it.each([[['fast', 'json']], ['verbose']])('is left whole in a subgraph: %j', async (value) => {
      const seen = watch();
      await engine.run([graph('top', [[set('data.mine', value)], [subgraph('part', { inputMapping: { options: 'state.data.mine' } })]]), graph('part', [[tool('look')]])]);
      expect(seen[0].state.data.options).toEqual(value);
      expect(seen[0].runId).toBe(seen[0].state.data.runId);
    });
  });

  it('the usage of a tool is counted for the run, not for a field called runId', async () => {
    await engine.run([graph('top', [[set('data.x', 1)]])]); // the counter exists from the first run on
    const count = vi.spyOn(engine.load('lib/run/meteringClient.js').getProcessMeteringClient().tool, 'recordToolCall');
    const seen = watch();
    const result = await engine.run([graph('top', [[set('data.runId', 'card-7')], [tool('look')]])], { runId: 'run-own' });
    expect(count.mock.calls.map(([usage]: any) => usage.runId)).toEqual(['run-own']);
    expect(seen[0].state.data.runId).toBe('card-7');
    expect(result.data.runId).toBe('card-7');
  });

  it('a private desktop stays with the run when a step writes data.runId', async () => {
    const capabilities = { name: 'desk', capabilities: [{ resource: 'computer', actions: ['control'], selector: 'private-desktop' }] };
    const start = (outputField: string) => tool('private_desktop', { action: 'start' }, outputField);
    const result = await engine.run([graph('top', [[start('data.before')], [set('data.runId', 'card-7')], [start('data.after')]], { capabilities })]);
    expect(result.error).toBeUndefined();
    expect([result.data.before.status, result.data.after.status]).toEqual(['ready', 'ready']);
  });

  it('a loop reports the fields its steps wrote, not whom the run is for', async () => {
    const loop: Step = { type: 'loop', config: { maxIterations: 1, exitCondition: 'true', steps: [set('data.n', 1), set('got', 2)] } };
    for (const before of [set('data.x', 1), set('data.runId', 'card-7')]) {
      const { events } = await engine.run([graph('top', [[before], [loop]])], { connectionIdentityUserId: 'caller' });
      const fields = events.filter((e: any) => e.type === 'node_progress' && e.data?.stepType === 'loop' && e.data.phase === 'complete').flatMap((e: any) => e.data.updatedFields);
      expect(fields).toEqual(expect.arrayContaining(['loopIterations', 'got', 'data.n']));
      expect(fields.filter((field: string) => ['runId', 'userId', 'callerUserId'].includes(field))).toEqual([]);
    }
  });

  describe('the state of a run after a step wrote data.runId', () => {
    it('names the same secrets identity in every node of a mapped subgraph', async () => {
      const seen = watch();
      await engine.run([
        graph('top', [[subgraph('part', { inputMapping: { q: 'state.data.query' } })]]),
        graph('part', [[tool('look')], [set('data.runId', 'card-7')], [tool('look')]]),
      ], { connectionIdentityUserId: 'caller', secretsIdentity: 'owner' });
      expect(seen.map(({ state }) => [state.data.secretsIdentity, state.data.callerUserId])).toEqual([['owner', 'caller'], ['owner', 'caller']]);
    });

    it('has no keys it did not have before', async () => {
      const seen = watch();
      await engine.run([graph('top', [[tool('look')], [set('data.runId', 'card-7')], [tool('look')]])]);
      const keys = seen.map(({ state }) => [state, state.data, state.data.options].map((part) => Object.keys(part).filter((key) => key !== 'toolOut').sort()));
      expect(keys[1]).toEqual(keys[0]);
      expect(keys[0].flat()).not.toEqual(expect.arrayContaining(['callerUserId']));
      expect(keys[0].flat()).not.toEqual(expect.arrayContaining(['secretsIdentity']));
    });
  });

  it('keeps injected secrets out of the stored run, and picture bytes out of the replay too', async () => {
    const seen = watch();
    const input = { message: 'one', _secrets: { KEY: 'sk-private' }, attachments: [
      { kind: 'image', attachmentId: 'att_cat', url: 'data:image/png;base64,AAAA' },
    ] };
    const first = await engine.run([graph('top', [[tool('look')]])], { runId: 'photo', conversationId: 'c' }, input);
    await engine.run([graph('next', [[tool('look')]])], { runId: 'again', conversationId: 'c', resumeFromRunId: 'photo' }, input);
    expect(seen[0].state.data.input).toMatchObject(input);
    const replay = JSON.stringify(seen[1].state.data.previousRun);
    for (const stored of [first.redis.kv.get('run:photo'), JSON.stringify(first.events), replay]) {
      expect(stored).toContain('att_cat');
      expect(stored).not.toContain('sk-private');
    }
    expect(replay).not.toMatch(/base64|AAAA/);
  });

  it('hands a picture a graph returns to whoever reads the run', async () => {
    const image = 'data:image/png;base64,BBBB';
    const run = await engine.run([graph('draw', [[set('data.picture', image), set('data.file', { type: 'image', data: 'CCCC' })]])], { runId: 'drawn' }, { message: 'draw' });
    const stored = JSON.parse(run.redis.kv.get('run:drawn') as string);
    expect(JSON.stringify(stored.output)).toContain(image);
    expect(JSON.stringify(stored.output)).toContain('CCCC');
  });

  it('carries the last checkpoint once, without recursively copying the older ones', async () => {
    const seen = watch();
    for (let i = 0; i < 4; i++) {
      await engine.run([graph('chain', [[tool('look')]])], {
        runId: 'chain-' + i, conversationId: 'c', ...(i ? { resumeFromRunId: 'chain-' + (i - 1) } : {}),
      }, { message: 'keep going', payload: 'large-payload-' + i });
    }
    const snapshot = seen[3].state.data.previousRun;
    expect(snapshot.state.data.input.payload).toBe('large-payload-2');
    expect(snapshot.state.data.previousRun.runId).toBe('chain-1');
    expect(JSON.stringify(snapshot)).not.toContain('large-payload-0');
  });

  it('a continued run sees what the earlier one did, without its secrets', async () => {
    const seen = watch();
    const first = [graph('top', [[set('data.plan', ['step 1'])], [subgraph('part')]]), graph('part', [[set('data.done', true)]])];
    await engine.run(first, { runId: 'first', conversationId: 'c' }, { message: 'one', topic: 't', _secrets: { KEY: 'sk-first' } });
    const again = { conversationId: 'c', resumeFromRunId: 'first' };
    await engine.run([graph('next', [[tool('look')]])], { ...again, runId: 'second' }, { message: 'two', _secrets: { KEY: 'sk-second' } });
    await engine.run([graph('next', [[tool('look')]])], { ...again, runId: 'third', resumeFromRunId: 'second' }, { message: 'three' });

    const [second, third] = seen.map(({ state }) => state.data);
    expect(second.previousRun).toMatchObject({ runId: 'first', newTrigger: { message: 'two' }, state: { data: { plan: ['step 1'], input: { topic: 't' }, sub: { done: true } } } });
    expect(second.input._secrets).toEqual({ KEY: 'sk-second' }); // its own it keeps
    expect(third.previousRun.state.data.previousRun.runId).toBe('first');
    for (const { previousRun } of [second, third]) expect(JSON.stringify(previousRun)).not.toMatch(/_secrets|sk-/);
  });
});
