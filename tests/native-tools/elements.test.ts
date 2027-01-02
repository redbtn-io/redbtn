import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { tools, buildGuidance } from '@redbtn/elements/agent';
import { ApplyRequestSchema, catalog, complete, literalSource, validateDoc } from '@redbtn/elements/core';
import { getNativeRegistry, type NativeToolContext } from '../../src/lib/tools/native-registry';
import listTools from '../../src/lib/tools/native/list-available-tools';
import getSchema from '../../src/lib/tools/native/get-tool-schema';
import invokeTool from '../../src/lib/tools/native/invoke-tool';
import { resolveTools } from '../../src/lib/tools/tool-resolver';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { normalizeProfile } from '../../src/lib/permissions/enforce';
import { prepareElements, executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { executeTool } from '../../src/lib/nodes/universal/executors/toolExecutor';
import { worked } from '../../src/lib/tools/native/elements-examples';
import { toolLogInput } from '../../src/lib/tools/elements-access';

type Data = Record<string, any>;
const names = tools.map(t => t.name);
const runId = 'run_test';
const profile = (mode: 'chat' | 'canvas' | 'off') => normalizeProfile({
  name: 'identity',
  capabilities: (mode === 'off' ? [] : mode === 'canvas' ? ['chat', 'canvas'] : ['chat'])
    .map(selector => ({ resource: 'elements', selector, actions: ['execute'] })),
});
const ops = [
  { op: 'source', as: 'text', literal: { shape: 'text', value: 'Hello' } },
  { op: 'put', as: 'note', doc: { v: 1, kind: 'note', title: 'Note', data: { ref: 'text' } } },
];
const state: Data = { runId, userId: 'owner', data: { runId, input: {} }, parameters: {} };
const context: NativeToolContext = {
  runId, state, publisher: null, nodeId: 'step', toolId: 'tool1', callId: 'call1', abortSignal: null,
};
const turn = { userId: 'caller', conversationId: 'thread1', agentId: 'agent1' };
const fail = (status: number, code: string, currentRev?: number) =>
  Response.json({ error: { code, currentRev } }, { status });

// Model the hub's wire responses and request journal, without a reducer.
class FakeHub {
  calls: { path: string; method: string; body: Data; headers: Headers }[] = [];
  revisions = new Map<string, number>();
  journal = new Map<string, { body: string; value: Data }>();
  created = 0;
  messages: Record<string, Data> = {};
  off = false;
  fetch = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname + url.search;
    const body = JSON.parse(String(init.body || '{}'));
    const headers = new Headers(init.headers);
    const method = init.method!;
    this.calls.push({ path, method, body, headers });
    if (this.off) return fail(404, 'NOT_AVAILABLE');
    if (headers.get('x-user-id') !== turn.userId || headers.get('x-run-id') !== runId ||
        headers.get('x-internal-key') !== 'test-service' || headers.get('x-agent-id') !== turn.agentId) {
      return fail(403, 'FORBIDDEN');
    }
    const msg = headers.get('x-message-id')!;
    if (!msg) return fail(400, 'INVALID');
    if (path === '/api/elements/catalog') return Response.json({ catalog: { note: ['text'], table: ['rows'], compose: ['rows', 'text'] } });
    if (path === '/api/canvases?conversationId=thread1') {
      return Response.json({ canvases: this.created ? [{ canvasId: 'cv_test', rev: 1 }] : [] });
    }
    if (headers.has('x-elements-sources')) return fail(400, 'INVALID');
    if (url.pathname === '/api/elements/sources' && headers.get('x-elements-data') === 'library:lib_a') {
      return Response.json({ sources: [{
        title: 'Trips', id: 'lib_a', kind: 'library', shape: 'rows', fields: ['day'],
        descriptor: { kind: 'library', libraryId: 'lib_a' },
      }], cursor: '4.1.0' });
    }
    if (path === '/api/elements/resolve' && headers.get('x-elements-data') === 'library:lib_a' &&
        (body.ref === 'src_a' || (body.kind === 'library' && body.libraryId === 'lib_a'))) {
      return Response.json({ ref: 'src_a', source: { id: 'src_a', shape: 'rows', value: [{ day: 'Fri' }] } });
    }
    if (path === '/api/elements/saves' && method === 'GET') return Response.json({ saves: [{ save: 'sv_1', name: 'Trip' }] });
    if (path === '/api/elements/saves' && method === 'POST') return Response.json({ save: 'sv_1', version: 1, name: body.name });
    if (path === '/api/elements/saves/sv_1') return Response.json({ save: 'sv_1', version: 1, docs: [] });
    if (path === '/api/elements/items/el_1?rev=1') {
      return Response.json({ id: 'el_1', host: 'cn_thread1', entered: { checked: true }, doc: { title: 'Note' } });
    }
    const match = /^\/api\/elements\/hosts\/([^/]+)(.*)$/.exec(url.pathname);
    if (!match) return fail(404, 'NOT_AVAILABLE');
    const host = match[1] === 'cv_default' ? 'cv_test' : match[1];
    const rev = this.revisions.get(host) ?? 0;
    if (match[2] === '') {
      return Response.json({ host, rev, role: host === 'cv_view' ? 'viewer' : 'owner', items: [] });
    }
    if (match[2] === '/events') {
      return Response.json({ events: [{ host, seq: 1, id: 'el_1', type: 'element.put' }], through: 1, more: false });
    }
    if (match[2] !== '/ops' || method !== 'POST') return fail(404, 'NOT_AVAILABLE');
    const index = host + body.key;
    const prior = this.journal.get(index);
    if (prior) return prior.body === init.body ? Response.json(prior.value) : fail(409, 'CONFLICT');
    if (body.base !== rev) return fail(409, 'STALE', rev);
    this.revisions.set(host, rev + 1);
    if (host === 'cv_test' && rev === 0) this.created++;
    const message = this.messages[msg] ??= {};
    if (host === 'cv_test') message.canvasRef = { canvasId: host, rev: rev + 1, titles: ['Note'] };
    else message.components = [{ type: 'element', config: { elementId: 'el_1', rev: 1, fallback: 'Note' } }];
    const value = { host, rev: rev + 1, ids: { note: 'el_1' }, changed: [{ id: 'el_1', rev: 1 }], warnings: [] };
    this.journal.set(index, { body: String(init.body), value });
    return Response.json(value);
  });
}

let hub: FakeHub;
const run = () => runControlRegistry.get(runId)!;
const registry = () => getNativeRegistry();
async function call(name: string, args: Data, overrides: Partial<NativeToolContext> = {}) {
  const result = await registry().callTool(name, args, { ...context, ...overrides });
  const text = (result.content[0] as { text: string }).text;
  return { failed: result.isError === true, text, json: () => JSON.parse(text) };
}

beforeEach(() => {
  vi.stubEnv('WEBAPP_URL', 'http://hub.internal');
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'test-service');
  hub = new FakeHub();
  vi.stubGlobal('fetch', hub.fetch);
  for (const level of ['warn', 'log', 'error', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  runControlRegistry.register(runId, 'worker', {
    elements: { ...turn }, capabilityProfile: profile('canvas'),
    runPublisher: {
      messageForTool: (id: string) => id === 'tool1' ? 'message-s2' : 'message-s3',
      toolStart: vi.fn(), toolProgress: vi.fn(), toolComplete: vi.fn(), toolError: vi.fn(), chunk: vi.fn(), log: vi.fn(), replaceOutputContent: vi.fn(),
    },
  });
});
afterEach(() => {
  runControlRegistry.unregister(runId);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('Studio sees the five package descriptors under elements and external MCP sees none', () => {
  expect(registry().listTools().filter(t => t.server === 'elements'))
    .toEqual(tools.map(d => ({ ...d, annotations: registry().get(d.name)!.annotations, server: 'elements', mcpExposed: false })));
  expect(registry().listTools({ mcpExposedOnly: true }).some(t => t.server === 'elements')).toBe(false);
});

test('find, read, save and events speak the hub routes and respect separate source grants', async () => {
  const found = await call('elements_find', { q: 'note', scope: 'kinds' });
  expect(found.json().matches).toEqual([{ what: 'kind', id: 'note', shapes: ['text'] }]);
  expect(hub.calls[0].path).toBe('/api/elements/catalog');
  expect((await call('elements_find', { q: 'trip', scope: 'saved' })).json().matches[0].id).toBe('sv_1');
  expect((await call('elements_read', { what: 'kind', id: 'compose' })).json().partsGuide.parts).toBeTruthy();
  expect((await call('elements_read', { what: 'element', id: 'el_1', version: 1 })).json().entered.checked).toBe(true);
  expect((await call('elements_read', { what: 'source', id: 'src_a', sources: ['src_a'] })).failed).toBe(true);
  expect(hub.calls.every(c => !c.headers.has('x-elements-data'))).toBe(true);
  const save = await call('elements_save', { host: 'answer', base: 1, name: 'Trip', roots: ['el_1'], key: 'step1' });
  expect(save.json()).toEqual({ save: 'sv_1', version: 1, name: 'Trip' });
  expect(hub.calls.at(-1)?.body).toEqual({ host: 'cn_thread1', base: 1, name: 'Trip', roots: ['el_1'], key: 'step1' });
  expect((await call('elements_read', { what: 'saved', id: 'sv_1' })).json().docs).toEqual([]);
  const events = await call('elements_events', { host: 'answer', after: 0, limit: 3, ids: ['el_1'] });
  expect(hub.calls.at(-1)?.path).toBe('/api/elements/hosts/cn_thread1/events?after=0&limit=3');
  expect(events.json().through).toBe(1);
});

test('only a listed reader and its exact read grant can forward a resource to the hub', async () => {
  const node = { listedTools: ['elements_find', 'elements_read', 'list_documents'] };
  const read = { what: 'page', id: 'src_a' };
  expect((await call('elements_read', read, node)).failed).toBe(true);
  run().capabilityProfile.capabilities.push(
    { resource: 'knowledge', selector: 'lib_a', actions: ['read'] },
    { resource: 'knowledge', selector: 'lib_b', actions: ['write'] },
    { resource: 'knowledge', selector: 'team*', actions: ['read'] },
    { resource: 'state', selector: 'notes', actions: ['read'] },
  );
  expect((await call('elements_read', read)).failed).toBe(true);
  expect(hub.calls).toHaveLength(0);
  expect((await call('elements_read', { ...read, id: 'library', of: 'lib_b' }, node)).failed).toBe(true);
  expect(hub.calls.every(c => c.method === 'GET')).toBe(true);
  const found = await call('elements_find', { q: '', scope: 'sources' }, node);
  const { matches, cursor } = found.json();
  expect(matches).toMatchObject([{ what: 'source', title: 'Trips', id: expect.stringMatching(/^data_/) }]);
  expect(found.text).not.toContain('descriptor');
  expect(cursor).toBe('sources:4.1.0');
  await call('elements_find', { q: '', scope: 'sources', cursor }, node);
  expect(hub.calls.at(-1)?.path).toBe('/api/elements/sources?q=&limit=20&cursor=4.1.0');
  const page = await call('elements_read', { what: 'page', id: matches[0].id, userId: 'forged' }, node);
  expect(page.json()).toMatchObject({ id: 'src_a', source: { value: [{ day: 'Fri' }] } });
  expect(hub.calls.at(-1)?.body).toEqual({ kind: 'library', libraryId: 'lib_a' });
  expect((await call('elements_read', read, node)).json().source.value).toEqual([{ day: 'Fri' }]);
  expect(hub.calls.at(-1)).toMatchObject({ method: 'POST', body: { ref: 'src_a' } });
  expect(hub.calls.every(c => c.headers.get('x-elements-data') === 'library:lib_a')).toBe(true);
});

test('an edit can name a source by the id find returned, and a repeat sends the same body', async () => {
  const node = { listedTools: ['elements_find', 'elements_apply', 'list_documents'] };
  run().capabilityProfile.capabilities.push({ resource: 'knowledge', selector: 'lib_a', actions: ['read'] });
  const { matches } = (await call('elements_find', { q: '', scope: 'sources' }, node)).json();
  const doc = { v: 1, kind: 'table', title: 'Trips', data: { ref: matches[0].id, shape: 'rows', mode: 'live' } };
  const edit = { host: 'answer', base: 0, key: 'k1', ops: [{ op: 'put', as: 'a', doc }, { op: 'patch', id: 'el_1', rev: 1, set: { data: doc.data } },
    { op: 'use', save: 'sv_1', version: 1, mode: 'copy', as: 'b', slots: { main: matches[0].id } }] };
  const first = await call('elements_apply', edit, node);
  expect(first.failed).toBe(false);
  const sent = hub.calls.at(-1)!.body;
  expect(sent.ops.map((op: Data) => (op.doc ?? op.set)?.data.ref ?? op.slots.main)).toEqual(['src_a', 'src_a', 'src_a']);
  expect(hub.calls.filter(c => c.path === '/api/elements/resolve')).toHaveLength(1);
  expect((await call('elements_apply', edit, node)).text).toBe(first.text);
  expect(hub.calls.at(-1)!.body).toEqual(sent);
  expect(doc.data.ref).toBe(matches[0].id);
  const before = hub.calls.length;
  const other = { ...edit, key: 'k2', ops: [{ op: 'put', as: 'a', doc: { ...doc, data: { ref: 'data_unknown' } } }] };
  expect((await call('elements_apply', other, node)).text).toMatch(/^Find an available source/);
  expect(hub.calls).toHaveLength(before);
});

test('an unknown id in an edit says what to fix, and only Elements being off says to use plain text', async () => {
  const edit = { host: 'answer', base: 0, key: 'k1', ops };
  hub.fetch.mockResolvedValueOnce(fail(404, 'NOT_AVAILABLE'));
  expect((await call('elements_apply', edit)).text).toMatch(/^Nothing changed because .*data\.ref/);
  hub.off = true;
  expect((await call('elements_apply', edit)).text).toMatch(/^Elements is unavailable/);
});

test('apply pins the caller, exact assistant segment and run, and retries keep the call key', async () => {
  const args = { base: 0, host: 'answer', ops, userId: 'forged', messageId: 'forged', agentId: 'forged' };
  const first = await call('elements_apply', args);
  expect(first.json()).toMatchObject({ host: 'cn_thread1', rev: 1, ids: { note: 'el_1' } });
  const req = hub.calls[0];
  expect(req.body).toEqual({ base: 0, ops, key: expect.stringMatching(/^op_/) });
  expect(req.headers.get('x-elements-mode')).toBe('canvas');
  expect(req.headers.has('x-api-key')).toBe(false);
  expect(hub.messages['message-s2'].components[0]).toMatchObject({ type: 'element', config: { elementId: 'el_1' } });
  const second = await call('elements_apply', args);
  expect(second.json()).toEqual(first.json());
  expect(hub.journal.size).toBe(1);
  const stale = await call('elements_apply', args, { callId: 'other' });
  expect(stale.failed).toBe(true);
  expect(stale.text).toMatch(/^The current revision is 1, so read [^.]+\.$/);
  expect((await call('elements_apply', { ...args, base: 1 })).text).toContain('new key');
});

test('first parallel canvas edits target one atomic hub create and leave canvasRef', async () => {
  const read = () => call('elements_read', { what: 'host', id: 'canvas' });
  expect((await read()).json()).toMatchObject({ host: 'cv_test', rev: 0 });
  expect(hub.created).toBe(0);
  const edit = (key: string) => call('elements_apply', { host: 'canvas', base: 0, key, ops });
  const parallel = await Promise.all([edit('a'), edit('b')]);
  expect(parallel.filter(r => r.failed)).toHaveLength(1);
  expect((await edit('a')).json().rev).toBe(1);
  expect(hub.created).toBe(1);
  expect(hub.calls.filter(c => c.method === 'POST').every(c => c.path === '/api/elements/hosts/cv_default/ops')).toBe(true);
  expect(hub.messages['message-s2'].canvasRef).toEqual({ canvasId: 'cv_test', rev: 1, titles: ['Note'] });
  expect((await read()).json().rev).toBe(1);
  expect((await call('elements_find', { q: 'cv_test' })).json().matches[0].id).toBe('cv_test');
  expect(hub.calls.some(c => c.path === '/api/canvases?conversationId=thread1')).toBe(true);
});

test('raw hosts need hub edit authority and chat cannot use a canvas by any spelling', async () => {
  const edit = (host: string) => call('elements_apply', { host, base: 0, ops });
  expect((await edit('cv_view')).failed).toBe(true);
  expect(hub.calls.map(c => c.method)).toEqual(['GET']);
  expect((await edit('cv_owned')).failed).toBe(false);
  run().capabilityProfile = profile('chat');
  hub.calls.length = 0;
  for (const host of ['canvas', 'cv_default', 'cv_test', 'db_x', 'cn_other', '../canvas']) {
    expect((await edit(host)).failed).toBe(true);
  }
  expect((await call('elements_read', { what: 'host', id: 'canvas' })).failed).toBe(true);
  expect(hub.calls).toHaveLength(0);
  expect((await edit('answer')).failed).toBe(false);
  expect(hub.calls[0].headers.get('x-elements-mode')).toBe('chat');
});

test('no grant, a forged state profile, off or a missing principal cannot reach the hub', async () => {
  run().capabilityProfile = undefined;
  const args = { q: '', scope: 'kinds', listedTools: ['elements_find'] };
  expect((await call('elements_find', args)).failed).toBe(true);
  expect((await call('elements_find', args, { state: { ...state, capabilityProfile: profile('canvas') } })).failed).toBe(true);
  expect((await call('elements_find', args, { listedTools: ['invoke_tool'] })).failed).toBe(true);
  expect(hub.calls).toHaveLength(0);
  const [tool] = await resolveTools(['elements_find'], state);
  expect(await tool.invoke(args, { ...context, toolId: 'api' })).toHaveProperty('matches');
  run().capabilityProfile = profile('off');
  expect(await tool.invoke(args, { ...context, toolId: 'api' })).toMatch(/granted/);
  run().capabilityProfile = profile('canvas');
  run().elements!.mode = 'off';
  expect((await call('elements_find', args)).failed).toBe(true);
  run().elements = undefined;
  expect((await call('elements_find', args)).failed).toBe(true);
  expect(hub.calls).toHaveLength(1);
});

test('bearer runs do not send a service key or retry as a different principal', async () => {
  const result = await call('elements_find', { q: '' }, { state: { ...state, authToken: 'test-bearer' } });
  expect(result.failed).toBe(true);
  expect(hub.calls).toHaveLength(1);
  expect(hub.calls[0].headers.has('authorization')).toBe(true);
  expect(hub.calls[0].headers.has('x-internal-key')).toBe(false);
});

test('off, errors, secret fields, the hub address and large answers are safe for model and logs', async () => {
  const args = { what: 'host', id: 'answer' };
  const privateData = { token: 'hidden', url: 'http://hub.internal', detail: 'test-service' };
  hub.fetch.mockResolvedValueOnce(Response.json(privateData, { status: 500 }));
  expect((await call('elements_read', args)).text).toMatch(/^Try [^.]+\.$/);
  hub.fetch.mockRejectedValueOnce(new Error(JSON.stringify(privateData)));
  expect((await call('elements_read', args)).text).toMatch(/^Try [^.]+\.$/);
  hub.fetch.mockResolvedValueOnce(Response.json({ ...privateData, body: '🍊'.repeat(20000) }));
  const big = await call('elements_read', args);
  expect(Buffer.byteLength(big.text)).toBeLessThanOrEqual(16384);
  expect(big.text).toContain('Cut to 16384 UTF-8 bytes');
  hub.off = true;
  expect((await call('elements_read', args)).text).toMatch(/^Elements is unavailable [^.]+\.$/);
  expect(toolLogInput('invoke_tool', { toolName: 'elements_apply', args: privateData })).toBeUndefined();
  const logs = [console.warn, console.log, console.error, console.info].map(fn => vi.mocked(fn).mock.calls);
  expect(big.text + JSON.stringify(logs)).not.toMatch(/hidden|hub\.internal|test-service/);
});

test('guidance is added once at client width, with 390 fallback, and omitted without a grant or when off', async () => {
  const step = { userPrompt: 'hi', systemPrompt: 'Original', tools: names, outputField: 'data.out' };
  const prepared = await prepareElements(step, step, state);
  expect(prepared.systemPrompt).toBe('Original\n\n' + buildGuidance(390));
  expect((await prepareElements(prepared, step, state)).systemPrompt).toBe(prepared.systemPrompt);
  const history = { ...state, data: { messages: [{ role: 'system', content: 'History' }] } };
  const messages = { ...step, systemPrompt: '', userPrompt: '{{state.data.messages}}' };
  expect((await prepareElements(messages, messages, history)).systemPrompt).toBe(buildGuidance(390));
  run().elements!.innerWidth = 722;
  expect((await prepareElements(step, step, state)).systemPrompt).toContain('722px');
  run().capabilityProfile = undefined;
  const empty = { ...step, tools: [] };
  expect(await prepareElements(step, empty, state)).toMatchObject(empty);
  expect(await prepareElements(empty, empty, state)).toEqual(empty);
  expect((await prepareElements(step, { ...step, tools: ['elements_find'] }, state)).tools).toEqual(['elements_find']);
  hub.off = true;
  expect(await prepareElements(step, step, state)).toMatchObject(empty);
});

test('meta dispatch cannot discover or grant Elements to an unprofiled node', async () => {
  run().capabilityProfile = undefined;
  registry().register('invoke_tool', invokeTool);
  registry().register('list_available_tools', listTools);
  registry().register('get_tool_schema', getSchema);
  const [invoke] = await resolveTools(['invoke_tool'], state);
  const blocked = await invoke.invoke({ toolName: 'elements_find', args: { q: '' } }, { ...context, toolId: 'meta' });
  expect(blocked).toMatchObject({ isError: true });
  expect((await call('list_available_tools', { filter: 'elements_' })).json().total).toBe(0);
  expect((await call('get_tool_schema', { toolName: 'elements_find' })).failed).toBe(true);
  expect(hub.calls).toHaveLength(0);
  run().capabilityProfile = profile('canvas');
  expect((await call('list_available_tools', { filter: 'elements_' })).json().total).toBe(5);
  hub.off = true;
  expect((await call('list_available_tools', { filter: 'elements_' })).json().total).toBe(0);
});

test('search_tools and call_tool respect the actual Elements mode and hide nested inputs', async () => {
  run().capabilityProfile.capabilities.push({ resource: 'tool', selector: '*', actions: ['execute', 'read'] });
  const args = { name: 'elements_find', args: { q: 'note', scope: 'kinds' } };
  const lookup = () => call('search_tools', { query: 'elements_find', source: 'native', namespace: 'elements' });
  expect((await lookup()).json().results[0].name).toBe('elements_find');
  expect((await call('call_tool', args)).failed).toBe(false);
  expect(toolLogInput('call_tool', args)).toBeUndefined();
  run().elements!.mode = 'off';
  const count = hub.calls.length;
  expect((await lookup()).json().results).toHaveLength(0);
  expect((await call('call_tool', args)).failed).toBe(true);
  expect(hub.calls.length).toBe(count);
});

test('the agent reads what to change, and never the hub address', async () => {
  const refuse = (message: string) => hub.fetch.mockResolvedValueOnce(Response.json({ error: { code: 'INVALID', message } }, { status: 400 }));
  const edit = () => call('elements_apply', { host: 'answer', base: 0, ops });
  refuse('Pick a kind that fits rows, such as table.');
  expect(await edit()).toMatchObject({ failed: true, text: 'Pick a kind that fits rows, such as table.' });
  refuse('ops.1.doc.kind unsupported at http://hub.internal');
  expect((await edit()).text).toBe('Check the tool fields and correct the request before retrying.');
  hub.fetch.mockResolvedValueOnce(fail(423, 'LOCKED'));
  expect((await call('elements_apply', { host: 'canvas', base: 0, ops })).text).toContain('unlock');
});

test('an agent reaches exactly the live data its own tools can read', async () => {
  const sent = async (listedTools: string[], capabilities?: Data[]) => {
    run().capabilityProfile = capabilities && { name: 't', capabilities: [
      { resource: 'elements', actions: ['execute'], selector: 'chat' }, ...capabilities] };
    await call('elements_find', { q: '', scope: 'kinds' }, { listedTools: ['elements_find', ...listedTools] });
    return hub.calls.at(-1)?.headers.get('x-elements-data');
  };
  const readers = ['list_documents', 'list_automations', 'workspace_get'];
  expect(await sent(readers)).toBe('library,automation');
  expect(await sent([])).toBeNull();
  expect(await sent(readers, [{ resource: 'knowledge', actions: ['read'], selector: '*' }])).toBe('library');
  expect(await sent(readers, [{ resource: 'knowledge', actions: ['write'], selector: '*' }])).toBeNull();
  expect(await sent(readers, [{ resource: 'knowledge', actions: ['read'], selector: 'team-*' }])).toBeNull();
  // An exact grant never widens to a list tool that reads everything.
  expect(await sent(['list_automations'], [{ resource: 'automation', actions: ['read'], selector: 'a_1' }])).toBeNull();
  const many = Array.from({ length: 70 }, (_, i) => ({ resource: 'knowledge', actions: ['read'], selector: 'lib_' + i }));
  expect((await sent(readers, many))?.split(',')).toHaveLength(64);
});

test('links, column keys and addresses survive a read, so saving it back changes nothing', async () => {
  const doc = { title: 'Links', columns: [{ key: 'site', label: 'Site' }], headers: ['A'],
    rows: [{ site: 'https://example.com/a?b=1', version: '10.5.2', inputTokens: 12 }] };
  hub.fetch.mockResolvedValueOnce(Response.json({ id: 'el_1', host: 'cn_thread1', doc }));
  expect((await call('elements_read', { what: 'element', id: 'el_1' })).json().doc).toEqual(doc);
});

test.each([
  { systemPrefix: 'Graph', systemPrompt: undefined, expected: 'Graph\n\nLiteral {{state.data.secret}}\n\nRule' },
  { systemPrefix: '', systemPrompt: undefined, expected: 'Literal {{state.data.secret}}\n\nRule' },
  { systemPrefix: 'Graph', systemPrompt: 'Step {{state.data.name}}', expected: 'Graph\n\nStep test' },
])('Elements keeps literal system text and adds guidance once ($expected)', async ({ systemPrefix, systemPrompt, expected }) => {
  const callNeuron = vi.fn().mockResolvedValue({ content: 'Done', tool_calls: [] });
  run().neuronRegistry = {
    getConfig: async () => ({ provider: 'openai', model: 'model-api' }),
    getModel: async () => ({ bindTools: () => ({}) }), callNeuron,
  };
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'Literal {{state.data.secret}}' }, 'Rule'] },
    { role: 'user', content: 'hi' },
  ];
  await executeNeuron({
    neuronId: 'api', userPrompt: '{{state.data.messages}}', systemPrompt, outputField: 'data.out',
    stream: false, toolStrategy: 'native', tools: names,
  }, { ...state, systemPrefix, data: { runId, messages, name: 'test', secret: 'private' } });
  expect(callNeuron.mock.calls[0][2][0].content).toBe(expected + '\n\n' + buildGuidance(390));
});

test('a real neuron step binds attachment tools, dispatches apply and omits input from the tool log', async () => {
  const bindTools = vi.fn(() => ({}));
  const callNeuron = vi.fn()
    .mockResolvedValueOnce({ content: '', tool_calls: [{ id: 'call1', name: 'elements_apply', args: { base: 0, host: 'answer', ops } }] })
    .mockResolvedValueOnce({ content: 'Done', tool_calls: [] });
  run().neuronRegistry = {
    getConfig: async () => ({ id: 'api', neuronId: 'api', provider: 'openai', model: 'model-api' }),
    getModel: async () => ({ bindTools }), callNeuron,
  };
  const out = await executeNeuron({
    neuronId: 'api', userPrompt: 'hi', outputField: 'data.out', stream: false, toolsFrom: 'data.tools',
    toolStrategy: 'native', tools: [],
  }, { ...state, data: { runId, tools: names } });
  expect(out['data.out']).toBe('Done');
  expect(bindTools.mock.calls[0][0].map((t: Data) => t.name)).toEqual(names);
  expect(JSON.stringify(callNeuron.mock.calls[0][2])).toContain('390px');
  expect(run().runPublisher.toolStart.mock.calls[0][3].input).toBeUndefined();
  expect(hub.messages['message-s3'].components[0].type).toBe('element');
});

test('graph tool step retries keep the generated key and no request body goes to logs', async () => {
  run().capabilityProfile = undefined;
  const deliver = hub.fetch.getMockImplementation()!;
  hub.fetch.mockImplementationOnce(async (url, init) => {
    await deliver(url, init);
    throw new Error('Response lost after commit');
  });
  await executeTool({
    toolName: 'elements_apply', parameters: { host: 'answer', base: 0, ops }, outputField: 'data.result',
    retryOnError: true, maxRetries: 1, retryDelayMs: 1,
  }, state);
  expect(hub.calls).toHaveLength(2);
  expect(hub.calls[0].body.key === hub.calls[1].body.key).toBe(true);
  expect(hub.journal.size).toBe(1);
  expect(hub.revisions.get('cn_thread1')).toBe(1);
  expect(run().runPublisher.toolStart.mock.calls[0][3].input).toBeUndefined();
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('Hello');
});

test('every kind an agent can fill itself comes with an example that is accepted as it is', () => {
  const live = ['citations', 'approval', 'feed', 'tail', 'captions', 'screen', 'file', 'audio', 'transcript', 'image', 'sketch'];
  expect(Object.keys(catalog).filter(kind => !worked(kind))).toEqual(live);
  for (const kind of Object.keys(catalog).filter(k => !live.includes(k))) {
    const { ops } = ApplyRequestSchema.parse({ base: 0, key: 'k', ops: worked(kind)!.ops }) as Data;
    const from = literalSource(ops[0].literal, 'lit_1');
    const doc = complete({ ...ops[1].doc, data: { ref: 'lit_1' } }, from);
    expect(() => validateDoc(doc, from), kind).not.toThrow();
  }
});
