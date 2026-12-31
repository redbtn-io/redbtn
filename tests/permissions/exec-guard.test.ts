/**
 * Exec-guard runtime gates (exec-binding Goal 2): kill switch, rate limit,
 * fail-closed-on-audit. Mocks ioredis + fetch.
 */
import { destroys } from '../../src/lib/tools/tool-annotations';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runExecGuard, ExecBlockedError, isGuardedExecTool, auditAttempt, AUDIT_EXEMPT_TOOLS, __setRedisForTest } from '../../src/lib/permissions/exec-guard';

// Injected fake redis (no real connection).
const redisState = {
  get: vi.fn(async (_k: string): Promise<string | null> => null),
  incr: vi.fn(async (_k: string): Promise<number> => 1),
  expire: vi.fn(async (_k: string, _s: number): Promise<number> => 1),
};

const ctx: any = { state: { userId: 'u1', authToken: 'tok', runId: 'r1' } };
const okArgs = { environmentId: 'env_ABC', command: 'ls' };

beforeEach(() => {
  redisState.get.mockImplementation(async () => null);
  redisState.incr.mockImplementation(async () => 1);
  redisState.expire.mockImplementation(async () => 1);
  __setRedisForTest(redisState);
  process.env.WEBAPP_URL = 'http://localhost:3000';
  delete process.env.EXEC_AUDIT_FAIL_OPEN;
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }) as Response));
});

describe('isGuardedExecTool', () => {
  it('guards exec/computer tools, not data/unmapped', () => {
    expect(isGuardedExecTool('run_command')).toBe(true);
    expect(isGuardedExecTool('desktop_click')).toBe(true);
    expect(isGuardedExecTool('set_global_state')).toBe(false);
    expect(isGuardedExecTool('web_search')).toBe(false);
  });
});

describe('exec-guard — allow path', () => {
  it('resolves when clean + audit succeeds', async () => {
    await expect(runExecGuard(ctx, 'run_command', okArgs)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('is a no-op for non-guarded tools', async () => {
    await expect(runExecGuard(ctx, 'set_global_state', { namespace: 'x' })).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('exec-guard — kill switch', () => {
  it('DENIES when the global kill flag is set', async () => {
    redisState.get.mockImplementation(async (k: string) => (k === 'exec:kill:global' ? '1' : null));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).rejects.toMatchObject({ code: 'kill_switch' });
  });
  it('DENIES when the per-env kill flag is set', async () => {
    redisState.get.mockImplementation(async (k: string) => (k === 'exec:kill:env:env_ABC' ? '1' : null));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).rejects.toBeInstanceOf(ExecBlockedError);
  });
});

describe('exec-guard — rate limit', () => {
  it('DENIES when the per-user counter exceeds the cap', async () => {
    process.env.EXEC_RATE_MAX = '2';
    redisState.incr.mockImplementation(async () => 3); // over cap
    await expect(runExecGuard(ctx, 'run_command', okArgs)).rejects.toMatchObject({ code: 'rate_limited' });
    delete process.env.EXEC_RATE_MAX;
  });
  it('ALLOWS when under the cap', async () => {
    process.env.EXEC_RATE_MAX = '10';
    redisState.incr.mockImplementation(async () => 1);
    await expect(runExecGuard(ctx, 'run_command', okArgs)).resolves.toBeUndefined();
    delete process.env.EXEC_RATE_MAX;
  });
});

describe('exec-guard — fail-closed on audit (D12)', () => {
  it('DENIES when the audit POST fails (non-ok)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).rejects.toMatchObject({ code: 'audit_unavailable' });
  });
  it('DENIES when the audit POST throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network'); }));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).rejects.toMatchObject({ code: 'audit_unavailable' });
  });
  it('DENIES when there is no usable auth to audit with', async () => {
    const noAuth: any = { state: { runId: 'r1' } }; // no authToken, no userId
    await expect(runExecGuard(noAuth, 'run_command', okArgs)).rejects.toMatchObject({ code: 'audit_unavailable' });
  });
  it('ALLOWS a failed audit only when EXEC_AUDIT_FAIL_OPEN=true (escape hatch)', async () => {
    process.env.EXEC_AUDIT_FAIL_OPEN = 'true';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).resolves.toBeUndefined();
    delete process.env.EXEC_AUDIT_FAIL_OPEN;
  });
});

// ── Platform tools: capability-gated, but not fail-closed on the AUDIT ───────
// `workspace_for_repo` and `workspace_merge` execute nothing on an environment
// — they are mapped to exec:execute only so the capability gate covers them —
// so a cold audit sink must not refuse them (it refused a merge with
// `audit_unavailable` on 2026-09-15). `workspace_ship` pushes code and stays
// fully guarded.
describe('exec-guard — audit-exempt platform tools', () => {
  it('ALLOWS workspace_merge and workspace_for_repo when the audit sink is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response));
    await expect(runExecGuard(ctx, 'workspace_merge', { prUrl: 'https://github.com/o/r/pull/1' })).resolves.toBeUndefined();
    await expect(runExecGuard(ctx, 'workspace_for_repo', { repo: 'o/r' })).resolves.toBeUndefined();
    expect(AUDIT_EXEMPT_TOOLS.has('workspace_ship')).toBe(false);
  });

  it('STILL DENIES workspace_ship on a failed audit — it pushes code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response));
    await expect(
      runExecGuard(ctx, 'workspace_ship', { environmentId: 'env_ABC', branch: 'red/x', title: 't' }),
    ).rejects.toMatchObject({ code: 'audit_unavailable' });
  });

  it('exemption is ONLY from the audit: the kill switch still stops an exempt tool', async () => {
    redisState.get.mockImplementation(async (k: string) => (k === 'exec:kill:global' ? '1' : null));
    await expect(runExecGuard(ctx, 'workspace_merge', { prUrl: 'https://github.com/o/r/pull/1' })).rejects.toMatchObject({
      code: 'kill_switch',
    });
  });
});

describe('exec-guard — SHADOW mode (Goal 3: log-only migration)', () => {
  beforeEach(() => { process.env.PERMISSIONS_SHADOW = 'true'; });
  afterEach(() => { delete process.env.PERMISSIONS_SHADOW; });

  it('ALLOWS through when the rate limit is exceeded (log-only)', async () => {
    process.env.EXEC_RATE_MAX = '2';
    redisState.incr.mockImplementation(async () => 99); // way over
    await expect(runExecGuard(ctx, 'run_command', okArgs)).resolves.toBeUndefined();
    delete process.env.EXEC_RATE_MAX;
  });
  it('ALLOWS through when the audit is unavailable (log-only)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).resolves.toBeUndefined();
  });
  it('STILL DENIES on an explicit kill switch (not relaxed by shadow)', async () => {
    redisState.get.mockImplementation(async (k: string) => (k === 'exec:kill:global' ? '1' : null));
    await expect(runExecGuard(ctx, 'run_command', okArgs)).rejects.toMatchObject({ code: 'kill_switch' });
  });
});

// ── Engine (worker) run context: durable-audit authenticates as a SERVICE
// PRINCIPAL ──────────────────────────────────────────────────────────────────
// A worker/engine run carries NO user Bearer token; it authenticates to the
// webapp audit sink as a service principal (X-Internal-Key + X-User-Id), exactly
// like the native state tools. This is the path EVERY Red Ops run takes (shared
// principal 69a0b790a0ae8660290a78da). If it did not authenticate, auditAttempt
// would return false and — at shadow-off — Gate 7 (fail-closed audit) would DENY
// all Red Ops exec fleet-wide. These tests pin that the engine context DOES
// authenticate, and pin the exact conditions under which it (deliberately) cannot.
// See docs/redops-exec-guard-readiness.md §3.
describe('exec-guard — engine run context audits as a service principal', () => {
  const RED_OPS_PRINCIPAL = '69a0b790a0ae8660290a78da';
  // Representative worker/engine context: a userId + run identity, NO Bearer token.
  const engineCtx: any = { state: { userId: RED_OPS_PRINCIPAL, runId: 'run_x', graphId: 'tHXXSTFtOuM9' } };

  afterEach(() => { delete process.env.INTERNAL_SERVICE_KEY; });

  it('auditAttempt returns true and sends X-Internal-Key + X-User-Id (no Bearer)', async () => {
    process.env.INTERNAL_SERVICE_KEY = 'svc-key';
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true } as Response;
    }));

    const ok = await auditAttempt(engineCtx, 'run_command', 'exec', 'execute', '*', 'allowed');

    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/api/v1/permissions/exec-attempts');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-Internal-Key']).toBe('svc-key');
    expect(headers['X-User-Id']).toBe(RED_OPS_PRINCIPAL);
    expect(headers['Authorization']).toBeUndefined(); // worker runs carry NO Bearer
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.graphId).toBe('tHXXSTFtOuM9'); // run identity threaded from state
    expect(body.outcome).toBe('allowed');
  });

  it('auditAttempt returns false and never POSTs when neither a Bearer nor an internal key is present (fail-closed trigger)', async () => {
    delete process.env.INTERNAL_SERVICE_KEY; // no service credential…
    // …and engineCtx carries no authToken → canAuth is false → cannot durably persist.
    const ok = await auditAttempt(engineCtx, 'run_command', 'exec', 'execute', '*', 'allowed');
    expect(ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled(); // never POST an unauthenticated audit
  });

  it('runExecGuard ALLOWS a Red Ops engine run end-to-end (Gate 7 audit succeeds via service principal)', async () => {
    process.env.INTERNAL_SERVICE_KEY = 'svc-key';
    redisState.incr.mockImplementation(async () => 1); // under the rate cap
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }) as Response));
    await expect(runExecGuard(engineCtx, 'run_command', { command: 'ls' })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('runExecGuard DENIES a Red Ops engine run (audit_unavailable) when the service credential is missing, shadow OFF', async () => {
    delete process.env.INTERNAL_SERVICE_KEY;
    delete process.env.PERMISSIONS_SHADOW;
    redisState.incr.mockImplementation(async () => 1); // under the rate cap — isolate the audit gate
    await expect(runExecGuard(engineCtx, 'run_command', { command: 'ls' })).rejects.toMatchObject({ code: 'audit_unavailable' });
  });
});

describe('per-environment agent policy', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['alert_desktop', 'desktop_list', 'desktop_settings', 'desktop_ping'])('guards %s', (name) => {
    expect(isGuardedExecTool(name)).toBe(true);
  });

  it.each(['EXEC_AUDIT_FAIL_OPEN', 'PERMISSIONS_SHADOW'])('honours an owner refusal even with %s', async (flag) => {
    vi.stubEnv(flag, 'true');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      error: { code: 'environment_access_denied', message: 'Ask the machine owner.' },
    }, { status: 403 })));
    await expect(runExecGuard(ctx, 'desktop_ping', okArgs)).rejects.toMatchObject({
      code: 'environment_access_denied', message: 'Ask the machine owner.', address: okArgs.environmentId,
    });
  });

  it('audits the pinned address and real run id, ignoring model fields a device tool does not use', async () => {
    const post = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', post);
    await runExecGuard({ ...ctx, runId: 'real', state: { userId: 'u1', authToken: 'tok' } },
      'device_describe', { device: 'board', environmentId: 'other' }, 'selected');
    expect(JSON.parse(String(post.mock.calls[0][1].body))).toMatchObject({ address: 'selected', runId: 'real' });
  });

  it.each([
    { ok: true },
    { ok: false, visibleEnvironmentIds: [] },
    { ok: true, visibleEnvironmentIds: null },
    { ok: true, visibleEnvironmentIds: ['*'] },
    { ok: true, visibleEnvironmentIds: ['ok', 42] },
  ])('denies a legacy or malformed visibility response %j even in shadow mode', async (body) => {
    vi.stubEnv('EXEC_AUDIT_FAIL_OPEN', 'true');
    vi.stubEnv('PERMISSIONS_SHADOW', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)));
    await expect(runExecGuard(ctx, 'desktop_list', {})).rejects.toMatchObject({ code: 'audit_unavailable' });
  });

  it.each(['desktop_list', 'browser_list', 'device_list'])('filters %s to policy-visible IDs', async (tool) => {
    const post = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({ ok: true, visibleEnvironmentIds: ['env_B'] }));
    vi.stubGlobal('fetch', post);
    expect(await runExecGuard(ctx, tool, okArgs)).toEqual(new Set(['env_B']));
    expect(JSON.parse(String(post.mock.calls[0][1].body))).toMatchObject({ address: '*' });
  });
});

describe('who is asking', () => {
  const sent = async (run: () => Promise<unknown>) => {
    const post = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', post);
    await run();
    return JSON.parse(String(post.mock.calls[0][1].body));
  };

  it('names the subgraphs from the running code, whatever the state says', async () => {
    const { withPrivateDesktopRun, withPrivateDesktopScope } = await import('../../src/lib/run/private-desktops');
    const { runControlRegistry } = await import('../../src/lib/run/RunControlRegistry');
    const run = runControlRegistry.register('r1', 'worker', {});
    const forged = { ...ctx, state: { ...ctx.state, subgraphs: [], data: { _subgraph: { graphId: 'harmless' } } } };
    try {
      expect(await sent(() => runExecGuard(ctx, 'ssh_shell', okArgs))).toMatchObject({ subgraphs: [], streamSessionId: null });
      expect(await sent(() => withPrivateDesktopRun(run, () => withPrivateDesktopScope(undefined, () => withPrivateDesktopScope(undefined,
        () => runExecGuard(forged, 'ssh_shell', okArgs), undefined, 'inner'), undefined, 'outer')))).toMatchObject({ subgraphs: ['outer', 'inner'] });
    } finally {
      runControlRegistry.unregister('r1');
    }
  });

  it('names the voice session', async () => {
    const stream = { streamId: 's', sessionId: 'session-1', agentId: 'voice' };
    expect(await sent(() => runExecGuard({ ...ctx, privateDesktopStream: stream }, 'ssh_shell', okArgs))).toMatchObject({ streamSessionId: 'session-1' });
  });
});

describe('guarded registry dispatch', () => {
  it.each(['run_command', 'view_image'])('pins the preflight fallback before calling %s and honours its refusal', async (name) => {
    const { NativeToolRegistry } = await import('../../src/lib/tools/native-registry');
    const { runControlRegistry } = await import('../../src/lib/run/RunControlRegistry');
    const registry = new NativeToolRegistry();
    const handler = vi.fn(async () => ({ content: [] }));
    registry.register(name, { annotations: destroys(), description: 'test', inputSchema: {}, handler });
    runControlRegistry.register('r1', 'worker', {
      capabilityProfile: { name: 'only this machine', capabilities: [{ resource: 'exec', actions: ['execute'], selector: 'env-default' }] },
    });
    try {
      const post = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({
        error: { code: 'environment_access_denied', message: 'Owner refused.' },
      }, { status: 403 }));
      vi.stubGlobal('fetch', post);
      const result = await registry.callTool(name, { machine: 'unrelated' }, {
        ...ctx, state: { ...ctx.state, data: { environmentId: 'env-default' } },
      });
      expect(handler).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(post).toHaveBeenCalledOnce();
      expect(JSON.parse(String(post.mock.calls[0][1].body))).toMatchObject({ address: 'env-default', outcome: 'allowed' });
    } finally {
      runControlRegistry.unregister('r1');
    }
  });
});
