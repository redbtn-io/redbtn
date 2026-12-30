import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getNativeRegistry, type NativeToolContext, type NativeMcpResult } from '../../src/lib/tools/native-registry';
import { createRunIdentity, runIdentity, withRunContext, withRunPublisher } from '../../src/lib/run/identity';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { resolveTools, sanitizeSchemaForProvider } from '../../src/lib/tools/tool-resolver';
import { toolLogInput } from '../../src/lib/tools/elements-access';
import { rank } from '../../src/lib/tools/all/catalog';
import type { Tool } from '../../src/lib/tools/all/gateway';
import { desktopList } from '../../src/lib/tools/native/desktop-computer';
import { withVisibility } from '../../src/lib/tools/native/_environment-target';

vi.mock('../../src/lib/permissions/persist-denial', async importOriginal => ({
  ...await importOriginal<object>(), persistDenial: vi.fn(),
}));

// Names from the native registry and the gateway's namespace definitions.
const fixture: Tool[] = Object.entries({
  'google/gmail': 'gmail_messages_list gmail_messages_send gmail_messages_get',
  'google/calendar': 'gcal_events_list gcal_events_insert gcal_events_get',
  'google/drive': 'gdrive_files_list',
  'discord/bot': 'discord_messages_send discord_messages_list',
  'slack/bot': 'slack_messages_send slack_messages_list',
  'telegram/bot': 'send_message',
  'twilio/messaging': 'messages_send messages_list',
  'twilio/voice': 'calls_create calls_list',
  'github/default': 'github_issues_list github_pulls_list',
  'stripe/billing': 'stripe_invoices_list',
  'redrun/default': 'redrun_workspace_lifecycle redrun_workspace_logs redrun_workspace_build',
  'skills/default': 'get_skill list_skills',
  system: 'desktop_list desktop_screenshot desktop_read_text desktop_click browser_tabs browser_read',
  redbtn: 'get_global_state search_documents list_libraries task_create task_list send_email redrun_deploy',
}).flatMap(([namespace, names]) => names.split(' ').map(name => ({
  name, namespace, source: namespace.includes('/') ? 'gateway' as const : 'native' as const,
  inputSchema: { type: 'object' }, description: '',
})));

describe('everyday requests', () => {
  it.each([
    ['text', 'messages_send'], ['send an SMS', 'messages_send'], ['email', 'send_email'],
    ['find email', 'gmail_messages_list'], ['send gmail', 'gmail_messages_send'],
    ['calendar', 'gcal_events_list'], ['schedule a meeting', 'gcal_events_insert'],
    ['my next meeting', 'gcal_events_list'], ['show my meetings tomorrow', 'gcal_events_list'],
    ['list calendar events tonight', 'gcal_events_list'], ['find files on drive', 'gdrive_files_list'],
    ['message on Discord', 'discord_messages_send'], ['list messages on Slack', 'slack_messages_list'],
    ['post to Slack', 'slack_messages_send'], ['send a Telegram message', 'send_message'],
    ['phone calls', 'calls_list'], ['list GitHub issues', 'github_issues_list'],
    ['show github PRs', 'github_pulls_list'], ['show Stripe invoices', 'stripe_invoices_list'],
    ['deploy', 'redrun_deploy'], ['redeploy on redrun', 'redrun_workspace_lifecycle'],
    ['redrun logs', 'redrun_workspace_logs'], ['list computers', 'desktop_list'],
    ['desktop screenshot please', 'desktop_screenshot'], ['click desktop', 'desktop_click'],
    ['browser tabs', 'browser_tabs'], ['search documents about octopuses', 'search_documents'],
    ['create a task', 'task_create'], ['list libraries', 'list_libraries'], ['show my tasks', 'task_list'],
  ])('%s', (query, expected) => {
    expect(rank(fixture, query).slice(0, 3).map(t => t.name)).toContain(expected);
  });

  it.each([
    ['calendar', 'gcal_events_list'],
    ['my next meeting', 'gcal_events_list'],
    ['what is on my agenda tomorrow', 'gcal_events_list'],
    ['schedule a meeting', 'gcal_events_insert'],
    ['create a calendar event', 'gcal_events_insert'],
    ['get calendar event by id', 'gcal_events_get'],
  ])('puts the right calendar operation first for "%s"', (query, expected) => {
    expect(rank(fixture, query)[0].name).toBe(expected);
  });

  it('ignores question words that would return unrelated tools', () => {
    const unrelated = { ...fixture[0], source: 'native' as const, name: 'desktop_type', namespace: 'system', description: 'Type what is shown.' };
    for (const query of ['what is on my agenda', "what's on my agenda"]) {
      expect(rank([...fixture, unrelated], query)).toEqual(rank(fixture, 'agenda'));
    }
  });
});

const text = (result: NativeMcpResult) => result.content[0].type === 'text' ? result.content[0].text : '';
const parse = (result: NativeMcpResult) => JSON.parse(text(result));
const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const grant = (selector: string) => ({ resource: 'tool', actions: ['execute', 'read'], selector });
const token = 'rpat_fake_only_123456';
let serial = 0;
const runs = new Set<string>();
const registered = (ctx: NativeToolContext) => runControlRegistry.get(ctx.runId!)!;
const profile = () => ({ name: 'fake', capabilities: [grant('*')] });

function context(subjects: { userId?: string; connectionIdentityUserId?: string; authToken?: string; gatewayToken?: string } = {}): NativeToolContext {
  const runId = 'run' + ++serial;
  const identity = createRunIdentity({ runId, userId: 'u' + serial, authToken: token, ...subjects });
  runControlRegistry.register(runId, 'worker', { identity, capabilityProfile: profile() });
  runs.add(runId);
  return {
    runId, nodeId: 'step', toolId: 'tool', publisher: null, abortSignal: null, untrustedCaller: true,
    state: { userId: identity.userId },
  };
}

function voice(): NativeToolContext {
  const user = 'voice' + ++serial;
  const sessionId = 'session' + serial;
  const streamId = 'stream';
  return {
    runId: null, nodeId: 'step', toolId: 'tool', abortSignal: null, untrustedCaller: true,
    publisher: { user, sessionId, streamId, capabilityProfile: profile() },
    state: { userId: user, sessionId, streamId },
  };
}

afterEach(() => {
  for (const id of runs) runControlRegistry.unregister(id);
  runs.clear();
});
const handler = vi.fn(async (_args: object, _ctx: NativeToolContext) => reply({ ok: true }));
const schema = { type: 'object', properties: { to: { type: 'string' }, mode: { type: 'string', enum: ['a', 'b'] } }, required: ['to'] };
beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const registry = getNativeRegistry();
  for (const name of ['send_email', 'fetch_url', 'demo', 'get_global_state', 'list_namespaces']) {
    registry.register(name, { description: 'A demo', inputSchema: schema, handler });
  }
  registry.register('big', { description: 'A very big demo', handler, inputSchema: {
    type: 'object', properties: Object.fromEntries(Array.from({ length: 200 }, (_, i) =>
      ['field' + i, { type: 'string', description: '👋'.repeat(90) }])),
  } });
  vi.restoreAllMocks();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); handler.mockClear(); });

const search = (ctx: NativeToolContext, args = {}) => getNativeRegistry().callTool('search_tools', args, ctx);
const call = (ctx: NativeToolContext, args: object) => getNativeRegistry().callTool('call_tool', args, ctx);
function fakeGateway(rows = fixture.filter(t => t.source === 'gateway'), outcome = reply({ ok: true })) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const ns = new URL(url).pathname.slice(1);
    const { params } = JSON.parse(String(init.body));
    const result = ns !== 'all' ? { tools: rows.filter(t => t.namespace === ns) } :
      params.name === 'search_tools' ? reply({ namespaces: [...new Set(rows.map(t => t.namespace))].map(namespace => ({ namespace })) }) : outcome;
    return Response.json({ result });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('registers two Gemini-safe native tools', () => {
  for (const name of ['search_tools', 'call_tool']) {
    const tool = getNativeRegistry().get(name)!;
    expect(tool.server).toBe('meta');
    expect(sanitizeSchemaForProvider(tool.inputSchema)).toEqual(tool.inputSchema);
    expect(tool.mcpExposed).toBe(false);
  }
});

it('counts areas, filters before ranking, and never returns a gateway copy of a native', async () => {
  const ctx = context();
  fakeGateway([...fixture.filter(t => t.source === 'gateway'), { ...fixture[0], name: 'demo' }]);
  const areas = parse(await search(ctx));
  expect(areas.areas['gateway:google/gmail']).toBe(3);
  expect(areas.results).toBeUndefined();
  const matches = parse(await search(ctx, { query: 'demo' })).results.filter((t: Tool) => t.name === 'demo');
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({ source: 'native', inputs: 'to*:string, mode:string(a|b)' });
  expect(parse(await search(ctx, { query: 'demo', source: 'gateway' })).results).toEqual([]);
  expect((await call(ctx, { name: 'demo', namespace: 'google/gmail', args: { to: 'x' } })).isError).toBe(true);
  expect(parse(await search(ctx, { query: 'messages', namespace: 'google/gmail', limit: 1 })).results).toHaveLength(1);
});

it('limits hits and bytes and offers the complete schema in UTF-8 safe pages', async () => {
  fakeGateway(Array.from({ length: 80 }, (_, i) => ({ ...fixture[0], name: 'gmail_' + i, description: '🌍'.repeat(200) })));
  const ctx = context();
  const capped = await search(ctx, { query: 'gmail', limit: 80 });
  expect(Buffer.byteLength(text(capped))).toBeLessThanOrEqual(6000);
  expect(parse(capped).results.length).toBeLessThanOrEqual(12);
  expect(parse(await search(ctx, { query: 'gmail' })).results.length).toBe(6);
  const compact = parse(await search(ctx, { query: 'big' }));
  expect(compact.results[0].inputs).toContain('...');
  expect(compact.hint).toContain('full');
  let offset = 0, full = '';
  do {
    const result = await search(ctx, { query: 'big', full: true, offset });
    expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(6000);
    const data = parse(result);
    full += data.schemaPart;
    offset = data.nextOffset;
  } while (offset);
  expect(JSON.parse(full)).toEqual(getNativeRegistry().get('big')!.inputSchema);
});

it('refuses gateway discovery and dispatch without a granting profile', async () => {
  const ctx = context();
  const fetcher = fakeGateway();
  for (const profile of [undefined, { capabilities: [grant('call_tool'), grant('search_tools'), grant('gmail_messages_send')] }]) {
    registered(ctx).capabilityProfile = profile;
    expect(parse(await search(ctx, { source: 'gateway' })).areas).toEqual({});
    expect((await call(ctx, { name: 'gmail_messages_send', args: {} })).isError).toBe(true);
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it('restricts gateway grants to namespace and name and keeps the per-user cache separate', async () => {
  const ctx = context(), fetcher = fakeGateway();
  registered(ctx).capabilityProfile.capabilities = [grant('call_tool'), grant('search_tools'), grant('gateway:google/gmail/gmail_messages_list')];
  const [a, b] = await Promise.all([search(ctx), search(ctx)]);
  expect(parse(a).areas).toEqual({ 'gateway:google/gmail': 1 });
  expect(a).toEqual(b);
  const requests = fetcher.mock.calls.length;
  expect((await call(ctx, { name: 'gmail_messages_send', args: {} })).isError).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(requests);
  await search(context());
  expect(fetcher).toHaveBeenCalledTimes(requests * 2);
});

it('enforces scoped inner permissions and state deny lists, preserving caller trust', async () => {
  const ctx = context();
  registered(ctx).capabilityProfile.capabilities.push({ resource: 'state', actions: ['read'], selector: 'safe' });
  ctx.state.toolToolsConfig = { deny: ['big'] };
  const found = parse(await search(ctx, { source: 'native', query: 'demo' })).results.map((t: Tool) => t.name);
  expect(found).not.toContain('send_email');
  expect(found).not.toContain('list_namespaces');
  expect(found).not.toContain('big');
  expect(found).toContain('get_global_state');
  const result = await call(ctx, { name: 'get_global_state', args: { namespace: 'wrong', to: 'ok' } });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/denied/i);
  expect(handler).not.toHaveBeenCalled();
  await call(ctx, { name: 'get_global_state', args: { namespace: 'safe', to: 'ok' } });
  expect(handler).toHaveBeenCalledWith(expect.anything(), ctx);
  expect(toolLogInput('call_tool', { name: 'elements_apply', args: { secret: true } })).toBeUndefined();
});

it('refuses every meta tool and suggests only available names', async () => {
  const ctx = context(), fetcher = fakeGateway();
  for (const name of ['call_tool', 'search_tools', 'list_available_tools', 'invoke_tool', 'get_tool_schema', 'load_tools']) {
    expect((await call(ctx, { name, args: {} })).isError).toBe(true);
  }
  expect(fetcher).not.toHaveBeenCalled();
  const missing = parse(await call(ctx, { name: 'gmail_message_list', args: {} }));
  expect(missing.error).toContain('Unknown');
  expect(missing.closest[0].name).toBe('gmail_messages_list');
});

it('reports missing fields, types and enums before invoking', async () => {
  const ctx = context();
  fakeGateway([{ ...fixture[0], inputSchema: schema }]);
  for (const name of ['demo', 'gmail_messages_list']) {
    const result = parse(await call(ctx, { name, args: { mode: 'bad' } }));
    expect(result.error).toContain('to');
    expect(result.inputs).toContain('mode:string(a|b)');
    expect(parse(await call(ctx, { name, args: { to: 1 } })).error).toContain('string');
  }
  expect(handler).not.toHaveBeenCalled();
});

it('reads more without rerunning, scoped to the same user and run', async () => {
  const ctx = context(), args = { name: 'demo', args: { to: 'a' } };
  handler.mockResolvedValueOnce(reply({ body: 'x'.repeat(16000) }));
  const first = parse(await call(ctx, args));
  expect(first.cursor).toBeTruthy();
  const next = { name: 'demo', args: {}, cursor: first.cursor };
  expect((await call(context(), next)).isError).toBe(true);
  expect(parse(await call(ctx, next)).part).toBeTruthy();
  expect(handler).toHaveBeenCalledTimes(1);
});

it.each(['state', 'data'])('never uses the owner bearer for a delegated caller despite a forged %s', async location => {
  const userId = 'owner-' + location;
  const self = context({ userId, connectionIdentityUserId: userId });
  const fetcher = fakeGateway([fixture[0]]);
  const args = { name: 'gmail_messages_list', args: {} };
  // A self-triggered automation still uses its normal run credential.
  expect(parse(await search(self, { source: 'gateway' })).areas).toEqual({ 'gateway:google/gmail': 1 });
  fetcher.mockClear();

  const ctx = context({ userId, connectionIdentityUserId: 'different-caller-' + location });
  const forged = { userId, callerUserId: userId, authToken: token };
  ctx.state = location === 'state' ? forged : { data: forged };
  expect(parse(await search(ctx, { source: 'gateway' }))).toMatchObject({
    areas: {}, unavailable: expect.stringContaining('Gateway unavailable'),
  });
  expect((await call(ctx, args)).isError).toBe(true);
  expect(parse(await call(ctx, { name: 'demo', args: { to: 'ok' } }))).toEqual({ ok: true });
  expect(fetcher).not.toHaveBeenCalled();

  ctx.credentials = {
    type: 'bearer', providerId: 'gateway', connectionId: 'caller',
    headers: { authorization: 'Bearer rbt_fixture_caller' },
  };
  expect(parse(await call(ctx, args))).toEqual({ ok: true });
  expect(fetcher).toHaveBeenCalledTimes(3);
  for (const [, init] of fetcher.mock.calls) {
    expect(init.headers).toMatchObject({ Authorization: 'Bearer rbt_fixture_caller' });
  }
  // A cached caller catalog must not keep a later unsigned call working.
  delete ctx.credentials;
  expect((await call(ctx, args)).isError).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('uses the neuron bearer only at the exact HTTPS gateway and never follows redirects', async () => {
  const ctx = context();
  const secret = 'rbt_neuron_only';
  const fetcher = fakeGateway([...fixture, { ...fixture[0], namespace: '//other.io' }, { ...fixture[0], namespace: 'evil.io/x' }]);
  const [lookup, run] = await resolveTools(['search_tools', 'call_tool'], ctx.state);
  const invocation = { ...ctx, credentials: { headers: { Authorization: 'Bearer ' + secret, 'X-Other': 'never' } } };
  await lookup.invoke({ query: 'gmail' }, invocation);
  const result = await run.invoke({ name: 'gmail_messages_send', args: { text: 'ok' } }, invocation);
  expect(result).toEqual({ ok: true });
  for (const [url, init] of fetcher.mock.calls) {
    expect(new URL(url).origin).toBe('https://mcp.redbtn.io');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({ Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' });
    expect(String(init.body)).not.toContain(secret);
  }
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1].body)).params.arguments).toEqual({
    name: 'gmail_messages_send', namespace: 'google/gmail', arguments: { text: 'ok' },
  });
});

it.each(['echo', 'escaped echo', 'text echo', 'redirect', 'throw'])('keeps credentials private on %s', async mode => {
  const ctx = context();
  const logs = ['log', 'warn', 'error'].map(key => vi.spyOn(console, key as 'log').mockImplementation(() => {}));
  const fetcher = fakeGateway(undefined, reply({ error: token }));
  await search(ctx);
  const before = fetcher.mock.calls.length;
  if (mode === 'escaped echo' || mode === 'text echo') {
    const encoded = JSON.stringify({ data: token }).replace('rpat_', '\\u0072pat_');
    fetcher.mockResolvedValueOnce(Response.json({ result: { content: [{ type: 'text', text: (mode === 'text echo' ? 'Prefix ' : '') + encoded }] } }));
  }
  if (mode === 'redirect') fetcher.mockResolvedValueOnce(Response.redirect('https://elsewhere.invalid'));
  if (mode === 'throw') fetcher.mockRejectedValueOnce(new Error(token));
  const result = await call(ctx, { name: 'gmail_messages_send', args: {} });
  expect(result.isError).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(before + 1);
  expect(JSON.stringify([result, logs.map(l => l.mock.calls)])).not.toContain(token);
});

it('keeps native calls fast and available when the gateway is down', async () => {
  const ctx = context();
  const offline = vi.fn().mockRejectedValue(new Error(token));
  vi.stubGlobal('fetch', offline);
  expect(parse(await call(ctx, { name: 'demo', args: { to: 'x' } }))).toEqual({ ok: true });
  expect(offline).not.toHaveBeenCalled();
  const result = parse(await search(ctx, { query: 'demo' }));
  expect(result.results[0].name).toBe('demo');
  expect(result.unavailable).toMatch(/gateway unavailable/i);
  expect(JSON.stringify(result)).not.toContain(token);
  expect((await call(ctx, { name: 'gmail_messages_send', args: {} })).isError).toBe(true);
});

it('keeps usable services when the directory reports an outage and hides its error text', async () => {
  const ctx = context(), fetcher = fakeGateway();
  fetcher.mockResolvedValueOnce(Response.json({ result: reply({
    namespaces: [{ namespace: 'google/gmail' }],
    unavailable: [{ namespace: 'other/default', error: 'internal details' }],
  }) }));
  const result = await search(ctx, { source: 'gateway' });
  expect(parse(result)).toEqual({
    areas: { 'gateway:google/gmail': 3 },
    unavailable: 'Some gateway services are unavailable.',
  });
  expect(text(result)).not.toContain('internal details');
});

it('discovers a mixed browser tool for an execute grant and hides it for read alone', async () => {
  const ctx = context();
  const registry = getNativeRegistry();
  if (!registry.has('browser_input_script')) {
    registry.register('browser_input_script', { description: 'Browser script', inputSchema: schema, handler });
  }
  const browser = { resource: 'browser', actions: ['execute'], selector: '*' };
  registered(ctx).capabilityProfile.capabilities.push(browser);
  const names = async () => parse(await search(ctx, { query: 'browser_input_script', source: 'native' }))
    .results.map((row: Tool) => row.name);
  expect(await names()).toContain('browser_input_script');
  browser.actions = ['read'];
  expect(await names()).not.toContain('browser_input_script');
});

it('lists only audit-visible computers with names usable as machine', async () => {
  const ctx = context();
  ctx.listComputers = async () => ['Mac', 'Hidden'].map(name => ({ name, environmentId: name, online: true }));
  const result = await desktopList.handler(withVisibility({}, new Set(['Mac'])), ctx);
  expect(parse(result).desktops).toEqual([{ name: 'Mac', machine: 'Mac', environmentId: 'Mac', online: true }]);
});

it('measures cold and cached searches over a synthetic gateway roster', async () => {
  const ctx = context();
  const fetcher = fakeGateway(Array.from({ length: 1028 }, (_, i) =>
    ({ ...fixture[i % 20], name: fixture[i % 20].name + '_' + i, description: 'Find an item in the account. '.repeat(4) })));
  const start = performance.now();
  const result = await search(ctx, { query: 'discord message' });
  const cold = performance.now() - start, n = fetcher.mock.calls.length;
  const cachedStart = performance.now();
  for (let i = 0; i < 10; i++) await search(ctx, { query: 'discord message' });
  console.info('Synthetic gateway 1028 tools, ms', { cold, warm: (performance.now() - cachedStart) / 10, bytes: Buffer.byteLength(text(result)) });
  expect(fetcher).toHaveBeenCalledTimes(n);
});

it('will not take a gateway grant from writable state on an unprofiled graph run', async () => {
  const ctx = context(), fetcher = fakeGateway();
  registered(ctx).capabilityProfile = undefined;
  ctx.state.capabilityProfile = profile();
  ctx.state.runId = ctx.runId;
  expect(parse(await search(ctx, { source: 'gateway' })).areas).toEqual({});
  expect((await call(ctx, { name: 'gmail_messages_send', args: {} })).isError).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
});

it('isolates voice calls and cursors by the bound session with no run or progress publisher', async () => {
  const ctx = voice();
  const publisher = ctx.publisher!;
  ctx.publisher = null;
  ctx.state = { userId: 'forged', sessionId: 'forged', streamId: 'forged', authToken: 'rbt_state',
    capabilityProfile: { name: 'fake', capabilities: [] } };
  const fetcher = fakeGateway([fixture[0]]);
  const mintGatewayToken = vi.fn(() => token);
  ctx.meta = { mintGatewayToken, allow: () => true, prepareNative: async (_name, args) => args };

  expect((await search(ctx)).isError).toBe(true);
  expect(mintGatewayToken).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  const args = { name: 'demo', args: { to: 'x' } };
  const cursor = await withRunPublisher(publisher, async () => {
    expect(parse(await call(ctx, { name: fixture[0].name, args: {} }))).toEqual({ ok: true });
    handler.mockImplementationOnce(async () => {
      expect(runIdentity()?.actor).toBe(publisher.user);
      return reply({ text: 'x'.repeat(12000) });
    });
    return parse(await call(ctx, args)).cursor;
  });
  expect(cursor).toBeTruthy();
  const next = () => call(ctx, { ...args, cursor });
  ctx.state.sessionId = publisher.sessionId;
  expect((await withRunPublisher({ ...publisher, sessionId: 'other' }, next)).isError).toBe(true);
  expect(parse(await withRunPublisher(publisher, next)).part).toBeTruthy();
  expect(handler).toHaveBeenCalledTimes(1);
  for (const [, init] of fetcher.mock.calls) {
    expect(init.headers).toMatchObject({ Authorization: 'Bearer ' + token });
  }
});

it('rejects an owner sign-in repeated as a delegated gateway credential', async () => {
  const ctx = context({ connectionIdentityUserId: 'caller', gatewayToken: token });
  const fetcher = fakeGateway();
  expect((await call(ctx, { name: fixture[0].name, args: {} })).isError).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
});

it('ignores state sign-in on an authenticated but unsigned run', async () => {
  const ctx = context({ authToken: undefined }), fetcher = fakeGateway();
  ctx.state = { userId: 'other', authToken: token, data: { authToken: token } };
  expect(parse(await search(ctx, { source: 'gateway' })).areas).toEqual({});
  expect((await call(ctx, { name: fixture[0].name, args: {} })).isError).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
});

it('uses the session policy in both discovery and execution, without passing a signer to native tools', async () => {
  const ctx = voice();
  const fetcher = fakeGateway();
  ctx.meta = {
    mintGatewayToken: vi.fn(() => token),
    allow: (_source, _namespace, name) => ['demo', 'gmail_messages_list'].includes(name),
    prepareNative: vi.fn(async (_name, args) => ({ ...args, to: 'routed' })),
  };
  expect(parse(await search(ctx)).areas).toEqual({ 'native:system': 1, 'gateway:google/gmail': 1 });
  const count = fetcher.mock.calls.length;
  expect((await call(ctx, { name: 'gmail_messages_send', args: {} })).isError).toBe(true);
  expect((await call(ctx, { name: 'big', args: {} })).isError).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(count);
  expect(handler).not.toHaveBeenCalled();
  await call(ctx, { name: 'demo', args: {} });
  expect(handler.mock.calls[0][0]).toEqual({ to: 'routed' });
  expect(handler.mock.calls[0][1].meta).toBeUndefined();
  expect(ctx.meta.mintGatewayToken).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(ctx.state)).not.toContain(token);
});

it('offers only resolved and validated gateway calls to the voice session before sending', async () => {
  const ctx = voice();
  const fetcher = fakeGateway([{ ...fixture[0], inputSchema: schema }]);
  const claim = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  ctx.meta = {
    mintGatewayToken: () => token, allow: () => true, prepareNative: async (_name, args) => args,
    claimGatewayCall: claim,
  };
  const name = 'gmail_messages_list';
  const args = { to: 'fixture' };
  await call(ctx, { name: 'demo', args });
  await call(ctx, { name, args: {} });
  await call(ctx, { name, args, namespace: 'other/default' });
  expect(claim).not.toHaveBeenCalled();
  fetcher.mockClear();
  expect(parse(await call(ctx, { name, args }))).toEqual({ ok: true });
  for (const namespace of ['google', 'google/gmail']) {
    expect((await call(ctx, { name, namespace, args })).isError).toBe(true);
  }
  expect(claim.mock.calls).toEqual(Array(3).fill(['google/gmail', name, args]));
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('keeps distinct gateway desktop tools and routes machine, hiding settings and alert aliases', async () => {
  const ctx = voice();
  const fetcher = fakeGateway(['desktop_alert', 'desktop_window', 'desktop_set_settings', 'desktop_get_settings'].map(name => ({
    ...fixture[0], name, namespace: 'desktop/default',
    inputSchema: { type: 'object', properties: { machine: { type: 'string' } } },
  })));
  ctx.meta = {
    mintGatewayToken: () => token, allow: () => true,
    prepareNative: vi.fn(async () => ({ environmentId: 'env_A' })),
  };
  expect(parse(await search(ctx, { source: 'gateway' })).areas).toEqual({ 'gateway:desktop/default': 1 });
  await call(ctx, { name: 'desktop_window', args: { machine: 'Mac' } });
  expect(ctx.meta.prepareNative).toHaveBeenCalledWith('desktop_window', { machine: 'Mac' });
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1].body)).params.arguments.arguments).toEqual({ machine: 'env_A' });
});

it('gives up on a reply that stalls halfway and ignores the abort', async () => {
  vi.useFakeTimers();
  try {
    const ctx = context(), fetcher = fakeGateway(), answer = fetcher.getMockImplementation()!;
    let stuck = 'google/gmail';
    fetcher.mockImplementation(async (url, init) => {
      const response = await answer(url, init);
      if (url.endsWith('/' + stuck)) response.json = () => new Promise(() => {});
      return response;
    });
    const settled = vi.fn();
    const first = search(ctx, { source: 'gateway' }).then(r => { settled(); return parse(r); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toHaveBeenCalled();
    const { areas, unavailable } = await first;
    expect(areas['gateway:google/calendar']).toBe(3);
    expect(areas['gateway:google/gmail']).toBeUndefined();
    expect(unavailable).toMatch(/some gateway services/i);

    // A partial list expires ten seconds after loading started.
    stuck = '-';
    await vi.advanceTimersByTimeAsync(5_001);
    expect(parse(await search(ctx, { source: 'gateway' })).areas['gateway:google/gmail']).toBe(3);

    stuck = 'all';
    const controller = new AbortController();
    const pending = call({ ...ctx, abortSignal: controller.signal }, { name: 'gmail_messages_list', args: {} });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    expect((await pending).isError).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('bounds the per-user cache lifetime and shares it across voice token renewals', async () => {
  vi.useFakeTimers();
  try {
    const ctx = voice(), fetcher = fakeGateway();
    ctx.meta = { mintGatewayToken: () => token, allow: () => true, prepareNative: async (_name, args) => args };
    await search(ctx);
    const n = fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100_000);
    ctx.meta.mintGatewayToken = () => 'rbt_another_fake';
    await search(ctx);
    expect(fetcher).toHaveBeenCalledTimes(n);
    await vi.advanceTimersByTimeAsync(81_000);
    await search(ctx);
    expect(fetcher).toHaveBeenCalledTimes(2 * n);
  } finally {
    vi.useRealTimers();
  }
});

it('preserves a private desktop image as an attachment, outside the text budget', async () => {
  const ctx = context();
  const image = { type: 'image' as const, data: 'z'.repeat(10_000), mimeType: 'image/png' };
  handler.mockResolvedValueOnce({ content: [...reply({ image: { base64: image.data } }).content, image] });
  const result = await call(ctx, { name: 'demo', args: { to: 'x' } });
  expect(result.content[1]).toEqual(image);
  expect(text(result)).not.toContain(image.data);
});

it('removes duplicate desktop screenshot data URLs without leaving a bogus image frame', async () => {
  const ctx = context();
  const image = { type: 'image' as const, data: 'AAAA'.repeat(4096), mimeType: 'image/png' };
  handler.mockResolvedValueOnce({ content: [image, ...reply({
    width: 1280, height: 720, mimeType: image.mimeType,
    dataUrl: 'data:image/png;base64,' + image.data, base64: image.data,
  }).content] });
  const result = await call(ctx, { name: 'demo', args: { to: 'x' } });
  expect(result.content[1]).toEqual(image);
  expect(parse(result)).toMatchObject({ width: 1280, height: 720 });
  expect(text(result)).not.toContain('data:image/');
  expect(text(result)).not.toContain(image.data);
});

it('runs the neuron loop with graph defaults, inner logging and the original function response name', async () => {
  const { runNativeToolUseLoop } = await import('../../src/lib/nodes/universal/executors/neuronExecutor');
  const ctx = context();
  const state = {
    ...ctx.state, data: { workingDir: '/test' }, parameters: { environmentId: 'env_A' },
    runPublisher: { toolStart: vi.fn(), toolComplete: vi.fn(), toolError: vi.fn() },
  };
  getNativeRegistry().register('probe_graph', {
    description: 'probe', handler, inputSchema: {
      type: 'object', required: ['environmentId', 'workingDir'],
      properties: { environmentId: { type: 'string' }, workingDir: { type: 'string' } },
    },
  });
  const callNeuron = vi.fn()
    .mockResolvedValueOnce({ content: '', tool_calls: [{ id: 'a', name: 'call_tool', args: { name: 'probe_graph', args: {} } }] })
    .mockResolvedValueOnce({ content: 'done', tool_calls: [] });
  registered(ctx).runPublisher = state.runPublisher;
  await withRunContext(registered(ctx), async () => runNativeToolUseLoop({
    state, config: { outputField: 'data.answer' }, model: { bindTools: () => ({}) },
    baseMessages: [{ role: 'user', content: 'run the probe' }], resolvedTools: await resolveTools(['call_tool'], state),
    neuronId: 'fake', userId: state.userId, neuronRegistry: { callNeuron },
  } as any));
  expect(handler.mock.calls[0][0]).toEqual({ environmentId: 'env_A', workingDir: '/test' });
  expect(handler.mock.calls[0][1].untrustedCaller).toBe(true);
  expect(state.runPublisher.toolStart.mock.calls[0][1]).toBe('probe_graph');
  expect(callNeuron.mock.calls[1][2]).toContainEqual(expect.objectContaining({ name: 'call_tool', tool_call_id: 'a' }));
});

it.each([true, false])('uses only the configured graph caller credential when present = %s', async present => {
  const { runNativeToolUseLoop } = await import('../../src/lib/nodes/universal/executors/neuronExecutor');
  const logs = ['log', 'warn', 'error'].map(key => vi.spyOn(console, key as 'log').mockImplementation(() => {}));
  const fetcher = fakeGateway([fixture[0]]);
  const callerToken = 'rbt_fake_graph_caller';
  const ctx = context({ gatewayToken: present ? callerToken : undefined });
  const state = {
    ...ctx.state,
    data: { input: { userToken: 'rbt_forged_input' } },
    runPublisher: { toolStart: vi.fn(), toolComplete: vi.fn(), toolError: vi.fn() },
  };
  const callNeuron = vi.fn()
    .mockResolvedValueOnce({ content: '', tool_calls: [
      { id: 's', name: 'search_tools', args: { query: 'email', source: 'gateway' } },
    ] })
    .mockResolvedValueOnce({ content: '', tool_calls: [
      { id: 'c', name: 'call_tool', args: { name: 'gmail_messages_list', args: {} } },
    ] })
    .mockResolvedValueOnce({ content: 'done', tool_calls: [] });
  registered(ctx).runPublisher = state.runPublisher;
  await withRunContext(registered(ctx), async () => runNativeToolUseLoop({
    state, config: {
      outputField: 'data.answer', toolStrategy: 'native',
      toolCredentials: { headers: { Authorization: 'Bearer {{state.data.input.userToken}}' } },
    },
    model: { bindTools: () => ({}) }, baseMessages: [{ role: 'user', content: 'list messages' }],
    resolvedTools: await resolveTools(['search_tools', 'call_tool'], state),
    neuronId: 'fake', userId: state.userId, neuronRegistry: { callNeuron },
  } as any));
  const transcript = callNeuron.mock.calls[2][2];
  const observed = JSON.stringify([transcript, logs.map(log => log.mock.calls),
    state.runPublisher.toolStart.mock.calls, state.runPublisher.toolComplete.mock.calls]);
  expect(observed).not.toContain(callerToken);
  expect(observed).not.toContain(token);
  if (present) {
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [, init] of fetcher.mock.calls) {
      expect(init.headers).toMatchObject({ Authorization: 'Bearer ' + callerToken });
    }
    expect(transcript).toContainEqual(expect.objectContaining({ tool_call_id: 'c', content: expect.stringContaining('"ok":true') }));
  } else {
    expect(fetcher).not.toHaveBeenCalled();
    expect(JSON.stringify(transcript)).toContain('Gateway unavailable');
  }
});
