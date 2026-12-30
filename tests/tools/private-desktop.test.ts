import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runControlRegistry, type RunControlContext } from '../../src/lib/run/RunControlRegistry';
import { setSubgraphProfile, clearSubgraphProfile } from '../../src/lib/run/contextLookup';
import { endPrivateDesktopAgents, withPrivateDesktopRun, withPrivateDesktopScope } from '../../src/lib/run/private-desktops';
import { getNativeRegistry, NativeToolRegistry, type NativeToolContext } from '../../src/lib/tools/native-registry';
import privateDesktop from '../../src/lib/tools/native/private-desktop';
import { desktopList } from '../../src/lib/tools/native/desktop-computer';
import { __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import { enforceToolCapability } from '../../src/lib/permissions/enforce';

const profile = { name: 'guest', capabilities: [
  { resource: 'computer', actions: ['control'], selector: 'private-desktop' },
] };
const target = '/api/internal/private-desktops/agent';
const audit = '/api/v1/permissions/exec-attempts';
const identity = { kind: 'run', runId: 'run', graphId: 'graph', agentId: 'agent' };
const guest = { ok: true, status: 'ready', environmentId: 'vd_1', name: 'Guest', expiresAt: '2026-12-25T21:00:00Z' };
const image = { width: 1280, height: 800, mimeType: 'image/png', base64: 'aW1hZ2U=' };
const registry = new NativeToolRegistry();
registry.register('private_desktop', privateDesktop);
let run: RunControlContext;
let context: NativeToolContext;
let requests: { path: string; raw: string; body: any; headers: Headers; signal?: AbortSignal | null }[];
let agentReply: (body: any) => Response;
let auditReply: () => Response;
const posts = () => requests.filter(x => x.path === target).map(x => x.body);
function call(args: Record<string, unknown>, ctx = context) {
  const execute = () => registry.callTool('private_desktop', args, ctx);
  return ctx.privateDesktopStream ? execute() : withPrivateDesktopRun(run, execute);
}
const stream = (sessionId = 'session'): NativeToolContext => ({
  ...context, publisher: { user: 'owner' }, runId: null, privateDesktopAgentId: undefined,
  state: { userId: 'owner', capabilityProfile: profile, streamId: 'stream', sessionId },
  privateDesktopStream: { streamId: 'stream', sessionId, agentId: 'voice' },
});

beforeEach(() => {
  vi.stubEnv('WEBAPP_URL', 'https://hub.invalid');
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'internal-test-key');
  __setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 });
  run = runControlRegistry.register('run', 'worker', {
    privateDesktop: { userId: 'owner', graphId: 'graph', agents: new Set() },
    capabilityProfile: profile,
  });
  context = {
    publisher: null, nodeId: 'node', toolId: 'tool', runId: 'run', abortSignal: null,
    privateDesktopAgentId: 'agent',
    state: { runId: 'run', userId: 'author', graphId: 'untrusted', agentId: 'untrusted',
      authToken: 'untrusted', data: { environmentId: 'personal', userId: 'untrusted', agentId: 'other' } },
  };
  requests = [];
  auditReply = () => Response.json({ ok: true });
  agentReply = ({ op }) => Response.json(op === 'end'
    ? { ok: true, status: 'ended' }
    : { ...guest, result: { ok: true, image, ignoredSecret: true } });
  vi.stubGlobal('fetch', vi.fn(async (url: URL | string, options: RequestInit) => {
    const { origin, pathname: path } = new URL(url);
    if (origin !== 'https://hub.invalid') throw new Error('unexpected host');
    const body = JSON.parse(String(options.body));
    requests.push({ path, raw: String(options.body), body, headers: new Headers(options.headers), signal: options.signal });
    return path === target ? agentReply(body) : path === audit ? auditReply() : Response.json({});
  }));
});

afterEach(() => {
  runControlRegistry.unregister('run');
  __setRedisForTest(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('private desktop identity and lifecycle', () => {
  it('audits the reserved address before dispatch and uses only the effective registry owner', async () => {
    const result = await call({ action: 'start' });
    expect(result.isError).toBeFalsy();
    expect(requests.map(r => r.path)).toEqual([audit, target]);
    for (const r of requests) {
      expect(r.headers.get('X-User-Id')).toBe('owner');
      expect(r.headers.get('X-Internal-Key')).toBe('internal-test-key');
      expect(r.headers.has('Authorization')).toBe(false);
    }
    expect(requests[0].body).toMatchObject({ toolName: 'private_desktop', resource: 'computer',
      action: 'control', address: 'private-desktop', graphId: 'graph', agentId: 'agent', runId: 'run' });
    expect(posts()).toEqual([{ op: 'start', identity }]);
    expect(JSON.parse((result.content[0] as any).text)).toEqual({
      status: 'ready', environmentId: 'vd_1', name: 'Guest', expiresAt: guest.expiresAt,
      path: '/connections/environments/desktops?desktop=vd_1',
    });
  });

  it('signs each operation, including cleanup, with a fresh nonce and timestamp over its exact bytes', async () => {
    await call({ action: 'start' });
    await call({ action: 'type', text: 'Line 1\nLine 2 ✓' });
    await endPrivateDesktopAgents(run);
    const nonces = new Set<string>();
    for (const { path, raw, headers } of requests) {
      if (path !== target) {
        expect(headers.has('X-Private-Desktop-Signature')).toBe(false);
        continue;
      }
      const timestamp = headers.get('X-Private-Desktop-Timestamp')!;
      const nonce = headers.get('X-Private-Desktop-Nonce')!;
      expect(Math.abs(Number(timestamp) - Date.now())).toBeLessThan(60_000);
      expect(nonce).toMatch(/^[a-f0-9-]{36}$/);
      nonces.add(nonce);
      const signature = createHmac('sha256', 'internal-test-key')
        .update(`private-desktop-v1\nowner\n${timestamp}\n${nonce}\n${raw}`).digest('hex');
      expect(headers.get('X-Private-Desktop-Signature')).toBe(signature);
    }
    expect(nonces.size).toBe(3);
  });

  it('does not trust a registry ID outside its active graph invocation', async () => {
    const execute = () => registry.callTool('private_desktop', { action: 'start' }, context);
    expect((await execute()).isError).toBe(true);
    const other = runControlRegistry.register('other', 'worker', {
      privateDesktop: { userId: 'other', graphId: 'other', agents: new Set() },
      capabilityProfile: profile,
    });
    try {
      expect((await withPrivateDesktopRun(other, execute)).isError).toBe(true);
      expect((await withPrivateDesktopRun(run, () => call({ action: 'start' }, stream()))).isError).toBe(true);
      expect(requests).toEqual([]);
    } finally {
      runControlRegistry.unregister('other');
    }
  });

  it('matches the active subgraph grant, whatever the state says, and rejects an expired scope', async () => {
    run.capabilityProfile = null;
    setSubgraphProfile('trusted', profile);
    const execute = () => registry.callTool('private_desktop', { action: 'start' }, context);
    const invoke = () => withPrivateDesktopRun(run, () => withPrivateDesktopScope('trusted', execute));
    try {
      context.state.data._capabilityScope = 'trusted';
      expect((await call({ action: 'start' })).isError).toBe(true);
      expect(posts()).toEqual([]);
      context.state.data._capabilityScope = 'other';
      expect((await invoke()).isError).toBeFalsy();
    } finally {
      clearSubgraphProfile('trusted');
    }
    expect((await invoke()).isError).toBe(true);
    expect(posts().length).toBe(1);
  });

  it('separates concurrent agents and ends only their own assignments, even on cancellation', async () => {
    await Promise.all(['agent', 'agent-2'].map(privateDesktopAgentId => call({ action: 'start' }, { ...context, privateDesktopAgentId })));
    await endPrivateDesktopAgents(run, 'agent');
    expect([...run.privateDesktop!.agents]).toEqual(['agent-2']);
    run.controller.abort();
    expect((await call({ action: 'status' })).isError).toBe(true);
    await endPrivateDesktopAgents(run);
    await endPrivateDesktopAgents(run);
    expect(posts().filter(r => r.op === 'end')).toEqual([
      { op: 'end', identity }, { op: 'end', identity: { ...identity, agentId: 'agent-2' } },
    ]);
    expect(requests.at(-1)?.signal?.aborted).toBe(false);
  });

  it('binds explicit graph steps to their node and forgets a released assignment', async () => {
    context.privateDesktopAgentId = undefined;
    await call({ action: 'start' });
    await call({ action: 'end' });
    await endPrivateDesktopAgents(run);
    expect(posts().map(x => x.identity.agentId)).toEqual(['node-node', 'node-node']);
  });

  it('scopes streams by trusted session and preserves image input for voice', async () => {
    for (const sessionId of ['session', 'other']) {
      const result = await call({ action: 'screenshot' }, { ...stream(sessionId), publisher: sessionId === 'session' ? null : stream().publisher });
      expect(posts().at(-1)?.identity).toEqual({ kind: 'stream', streamId: 'stream', sessionId, agentId: 'voice' });
      expect(JSON.parse((result.content[0] as any).text).image).toEqual(image);
    }
  });

  it('rejects absent, mismatched and stale identities before any network operation', async () => {
    const s = stream();
    const invalid = [
      { ...s, privateDesktopStream: undefined }, { ...s, runId: 'run' }, { ...s, privateDesktopAgentId: 'other' },
      { ...s, state: { ...s.state, sessionId: 'other' } }, { ...s, state: { ...s.state, streamId: 'other' } },
      { ...s, publisher: null, state: { ...s.state, userId: undefined } }, { ...s, state: { ...s.state, data: { runId: 'run' } } },
      { ...context, privateDesktopAgentId: undefined, nodeId: null }, { ...context, runId: null },
      { ...context, runId: 'other' },
      { ...context, abortSignal: AbortSignal.abort() },
    ];
    for (const ctx of invalid) expect((await call({ action: 'start' }, ctx)).isError).toBe(true);
    runControlRegistry.unregister('run');
    expect((await call({ action: 'start' })).isError).toBe(true);
    vi.stubEnv('INTERNAL_SERVICE_KEY', '');
    expect((await call({ action: 'start' }, stream())).isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it('rejects direct invocation without the registry and its policy gates', async () => {
    const result = await privateDesktop.handler({ action: 'start' }, context);
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
    expect(registry.get('private_desktop')?.mcpExposed).toBe(false);
  });
});

describe('private desktop security gates', () => {
  it('denies missing grants even with shadow and cannot inherit a profile from graph state', async () => {
    vi.stubEnv('PERMISSIONS_SHADOW', 'true');
    context.state.capabilityProfile = profile;
    for (const capabilityProfile of [undefined, { ...profile, capabilities: [] }]) {
      run.capabilityProfile = capabilityProfile;
      expect((await call({ action: 'start' })).isError).toBe(true);
    }
    expect(posts()).toEqual([]);
  });

  it('does not authorize any personal desktop including one named after the grant', () => {
    for (const machine of [undefined, 'private-desktop', 'personal']) {
      expect(() => enforceToolCapability(profile as any, 'desktop_screenshot', { machine })).toThrow();
      expect(() => enforceToolCapability(profile as any, 'desktop_click', { environmentId: machine })).toThrow();
    }
  });

  it('requires a positive audit even with legacy fail-open switches', async () => {
    vi.stubEnv('PERMISSIONS_SHADOW', 'true');
    vi.stubEnv('EXEC_AUDIT_FAIL_OPEN', 'true');
    for (const reply of [() => Response.json({}), () => Response.json({ ok: false }),
      () => new Response('bad json'), () => Response.json({ ok: true }, { status: 503 }),
      () => Response.json({ error: { message: 'blocked' } }, { status: 403 })]) {
      auditReply = reply;
      expect((await call({ action: 'start' })).isError).toBe(true);
    }
    expect(posts()).toEqual([]);
  });

  it('enforces kill switches, rate limits and unavailable guard state', async () => {
    vi.stubEnv('PERMISSIONS_SHADOW', 'true');
    for (const redis of [null,
      { get: async () => '1', incr: async () => 1, expire: async () => 1 },
      { get: async () => null, incr: async () => 999, expire: async () => 1 },
      { get: async () => { throw new Error('offline'); }, incr: async () => 1, expire: async () => 1 },
    ]) {
      __setRedisForTest(redis);
      expect((await call({ action: 'start' })).isError).toBe(true);
    }
    expect(posts()).toEqual([]);
  });
});

describe('private desktop protocol', () => {
  it('translates only a bounded set of actions and returns graph images as image blocks', async () => {
    const screenshot = await call({ action: 'screenshot' });
    expect(screenshot.content[1]).toEqual({ type: 'image', mimeType: image.mimeType, data: image.base64 });
    expect(JSON.parse((screenshot.content[0] as any).text).image).toEqual({ width: 1280, height: 800, mimeType: image.mimeType });
    await call({ action: 'click', x: 1279, y: 799, double: true });
    await call({ action: 'move', x: 0, y: 0 });
    await call({ action: 'scroll', dy: -2000 });
    await call({ action: 'type', text: 'Hello' });
    await call({ action: 'key', keys: ['Control', 'L'] });
    expect(posts().map(r => r.request)).toEqual([
      { action: 'screenshot', format: 'png' },
      { action: 'mouse', op: 'click', x: 1279, y: 799, button: 'left', double: true },
      { action: 'mouse', op: 'move', x: 0, y: 0 },
      { action: 'mouse', op: 'scroll', dx: 0, dy: -2000 },
      { action: 'keyboard', op: 'type', text: 'Hello' },
      { action: 'keyboard', op: 'tap', keys: ['Control', 'L'] },
    ]);
    expect(posts().every(r => r.op === 'request')).toBe(true);
  });

  it('rejects identities, personal targets, unsupported actions and out-of-bounds parameters', async () => {
    for (const args of [
      { action: 'start', identity }, { action: 'end', environmentId: 'vd_2' },
      { action: 'screenshot', machine: 'personal' }, { action: 'exec' },
      { action: 'move', x: 1.5, y: 0 }, { action: 'click', x: 1280, y: 10 },
      { action: 'click', x: 0, y: 800 }, { action: 'click', x: 1, y: 1, button: 'bad' },
      { action: 'scroll', dy: 2001 }, { action: 'key', keys: [] }, { action: 'key', keys: [''] },
      { action: 'key', keys: ['a'.repeat(33)] }, { action: 'key', keys: Array(7).fill('A') },
      { action: 'type', text: 'x'.repeat(2001) },
    ]) expect((await call(args)).isError).toBe(true);
    expect(posts()).toEqual([]);
  });

  it('never retries input, starts implicitly, or exposes diagnostic details', async () => {
    for (const reply of [
      () => Response.json({ error: { code: 'not_started', message: 'private' } }, { status: 409 }),
      () => Response.json({ ...guest, status: 'paused' }), () => Response.json({ ...guest, environmentId: 'personal' }),
      () => Response.json({ ...guest, result: { ok: false } }), () => { throw new Error('diagnostic'); },
    ]) {
      agentReply = reply;
      const count = posts().length;
      const result = await call({ action: 'type', text: 'hello' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('diagnostic');
      expect(posts().slice(count).map(r => r.op)).toEqual(['request']);
    }
  });

  it('does not turn invalid results into trusted screenshots', async () => {
    for (const bad of [undefined, { ...image, base64: '??' }, { ...image, mimeType: 'text/html' }, { ...image, width: -1 }]) {
      agentReply = () => Response.json({ ...guest, result: { ok: true, image: bad } });
      expect((await call({ action: 'screenshot' })).isError).toBe(true);
    }
  });
});

it.each(['desktop_list', 'call_tool'])('audits the voice computer list and filters machine names through %s', async outer => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const ctx = stream();
    ctx.untrustedCaller = true;
    ctx.state.capabilityProfile = { name: 'voice', capabilities: [
      { resource: 'tool', actions: ['execute'], selector: '*' },
      { resource: 'computer', actions: ['read'], selector: '*' },
    ] };
    ctx.listComputers = vi.fn(async () => [
      { environmentId: 'env_1', name: 'Mac', online: true },
      { environmentId: 'env_2', name: 'Hidden', online: true },
    ]);
    const registry = getNativeRegistry();
    registry.register('desktop_list', desktopList);
    const args = outer === 'call_tool' ? { name: 'desktop_list', args: {} } : {};
    auditReply = () => Response.json({ ok: true, visibleEnvironmentIds: ['env_1'] });
    const result = await registry.callTool(outer, args, ctx);
    expect(result.isError).toBeFalsy();
    expect(requests.map(r => r.path)).toEqual([audit]);
    expect(requests[0].body).toMatchObject({ toolName: 'desktop_list', action: 'read', resource: 'computer' });
    expect(requests[0].headers.get('X-User-Id')).toBe('owner');
    expect(JSON.parse((result.content[0] as any).text)).toEqual({
      ok: true, desktops: [{ environmentId: 'env_1', name: 'Mac', machine: 'Mac', online: true }],
    });

    // An unavailable audit sink must block the lookup before it sees names.
    auditReply = () => new Response(null, { status: 503 });
    const denied = await registry.callTool(outer, args, ctx);
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('Mac');
    expect(ctx.listComputers).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
  }
});

it('call_tool preserves the verified voice identity and real private desktop gates', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const ctx = stream();
    ctx.state.capabilityProfile = { name: 'voice', capabilities: [
      ...profile.capabilities, { resource: 'tool', actions: ['execute'], selector: '*' },
    ] };
    const shared = getNativeRegistry();
    shared.register('private_desktop', privateDesktop);
    const result = await shared.callTool('call_tool', { name: 'private_desktop', args: { action: 'screenshot' } }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content[1]).toEqual({ type: 'image', mimeType: image.mimeType, data: image.base64 });
    expect(requests.map(r => r.path)).toEqual([audit, target]);
    expect(posts()[0].identity).toEqual({ kind: 'stream', ...ctx.privateDesktopStream });
  } finally {
    vi.restoreAllMocks();
  }
});
