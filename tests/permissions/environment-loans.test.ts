import { withRunContext } from '../../src/lib/run/identity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveLoans, startLoans, EnvironmentLoans, environmentLoans } from '../../src/lib/permissions/environment-loans';
import { loanConnector } from '../../src/lib/environments/loan-connector';
import { loadAndResolveEnvironment } from '../../src/lib/environments/loadAndResolveEnvironment';
import { EnvironmentTurns } from '../../src/lib/run/environment-turns';
import { RunLock } from '../../src/lib/run/run-lock';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { getCapabilityProfile } from '../../src/lib/run/contextLookup';
import { __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import { NativeToolRegistry } from '../../src/lib/tools/native-registry';
import { DEVICE_TOOLS } from '../../src/lib/tools/native/device-tools';
import { copyFile, COPY_LIMIT, workspaceCopy } from '../../src/lib/tools/native/workspace-copy';
import { addDerivedGrant, recordWorkspaceCheckout, RUN_SCOPE } from '../../src/lib/permissions/workspace-grants';

vi.mock('mongoose', () => {
  const connection = { db: { collection: () => ({
    findOneAndUpdate: async (_key: any, update: any) => update.$setOnInsert,
    findOne: async ({ environmentId }: any) => environmentId === 'checkout'
      ? { ...cli, environmentId, installId: 'ws_checkout' } : rows.find(r => r.environmentId === environmentId),
    find: (q: any) => {
      const cursor = { sort: () => cursor, toArray: async () => rows.filter(r => !q.kind || q.kind === r.kind) };
      return cursor;
    },
  }) } };
  return { connection, default: { connection } };
});
vi.mock('ioredis', () => ({ default: class { async exists() { return 1; } disconnect() {} } }));
vi.mock('../../src/lib/tools/native/desktop-request', () => ({ requestDesktopRaw: vi.fn(async () => ({ ok: true })) }));

const userId = 'owner';
const runId = 'loan-test';
const state = { userId, runId, data: { environmentId: 'checkout', input: {} }, authToken: 'token' };
const context = { state, runId, nodeId: 'run', toolId: null, publisher: null, abortSignal: null };
const pc = { name: 'Alpha', environmentId: 'pc', kind: 'desktop-agent', userId, installId: 'i1' };
const chrome = { ...pc, name: 'Web', environmentId: 'chrome', kind: 'browser', installId: 'i2' };
const board = { ...pc, name: 'Core', environmentId: 'board', kind: 'device', installId: 'i3' };
const cli = { ...pc, name: 'Linux', environmentId: 'cli', kind: 'cli', installId: 'i4' };
const rows = [pc, chrome, board, cli];
const profile = { name: 'run-agent', capabilities: [] };
const online = async () => 1;

function locks() {
  const keys = new Map<string, string>();
  return new RunLock({
    set: async (key: string, token: string) => {
      if (keys.has(key)) return null;
      keys.set(key, token);
      return 'OK';
    },
    get: async (key: string) => keys.get(key) ?? null,
    eval: async (script: string, _: number, key: string, token: string) => {
      if (keys.get(key) !== token) return 0;
      if (script.includes('"del"')) keys.delete(key);
      return 1;
    },
  } as any, 'environment');
}
function register() {
  return runControlRegistry.register(runId, 'worker', {
    runPublisher: { user: userId, authToken: 'token' }, capabilityProfile: profile, privateDesktop: { userId, graphId: 'run-agent', agents: new Set() },
  });
}
async function setup() {
  const run = register();
  const turns = new EnvironmentTurns(locks(), run.controller.signal, vi.fn());
  const targets = await resolveLoans(userId, ['alpha', 'pc', 'Web', 'board', 'cli'], rows, online);
  run.environmentLoans = new EnvironmentLoans(run, targets, turns);
  return { run, loans: run.environmentLoans };
}
beforeEach(() => {
  __setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
});
afterEach(async () => {
  await runControlRegistry.get(runId)?.environmentLoans?.turns.close();
  vi.clearAllMocks();
  runControlRegistry.unregister(runId);
  __setRedisForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it('requires live, owned, unambiguous exact choices across kinds and fails the entire list', async () => {
  const all = [...rows, { ...board, name: 'Alpha', environmentId: 'second', installId: 'off' },
    { ...pc, userId: 'other', name: 'Private', environmentId: 'foreign', isPublic: true },
    { ...pc, environmentId: 'ssh', kind: 'self-hosted', installId: undefined },
    { ...cli, name: 'Workspace', environmentId: 'internal', installId: 'ws_ws_other_chk' },
    { ...cli, name: 'Old', environmentId: 'old', archivedAt: new Date() }];
  const presence = vi.fn(async (key: string) => key.endsWith(':off') ? 0 : 1);
  const select = (use: unknown) => resolveLoans(userId, use, all, presence);
  expect((await select(['pc', 'WEB', 'Web'])).map(t => t.environmentId)).toEqual(['pc', 'chrome']);
  expect(presence).toHaveBeenCalledWith('desktop:presence:owner:i2');
  for (const invalid of [['pc', 'foreign'], ['old'], ['internal'], ['Alp'], ['*'], [42], 'pc', null]) {
    await expect(select(invalid)).rejects.toThrow(/Connected choices are Alpha \[pc\], Web \[chrome\]/);
  }
  await expect(select(['alpha'])).rejects.toThrow(/ambiguous/);
  await expect(select(['second'])).rejects.toThrow(/offline/);
  await expect(select(['ssh'])).rejects.toThrow(/redbtn connect or redAgent/);
  await expect(resolveLoans(userId, ['pc'], rows, async () => { throw Error(); })).rejects.toThrow(/none/);
  await expect(resolveLoans(userId, ['Alpha'], [{ ...pc, environmentId: '*' }], online)).rejects.toThrow();
});

it('rejects child, automation, override, model-driven and delegated inputs before looking anything up', async () => {
  const run = register();
  const turns = new EnvironmentTurns(locks(), run.controller.signal, vi.fn());
  for (const input of [{ parentRunId: 'p' }, { _modelDrivenArgs: true }, { _trigger: { type: 'subgraph' } },
    { _trigger: { type: 'webhook' } }]) {
    await expect(startLoans(run, ['pc'], { userId }, input, online, turns)).rejects.toThrow(/direct/);
  }
  for (const opts of [{ connectionIdentityUserId: 'other' }, { automationRunId: 'auto' }]) {
    await expect(startLoans(run, ['pc'], { userId, ...opts }, {}, online, turns)).rejects.toThrow(/direct/);
  }
  run.capabilityProfileIsOverride = true;
  await expect(startLoans(run, ['pc'], { userId }, {}, online, turns)).rejects.toThrow(/direct/);
  expect(run.environmentLoans).toBeUndefined();
});

it('narrows the tools and schemas by type and advertised capability', async () => {
  const { loans } = await setup();
  expect(loans.targets).toHaveLength(4);
  expect(loans.schema('desktop_click', {}).properties.environmentId.enum).toEqual(['pc']);
  expect(loans.schema('run_command', {}, 'checkout').properties.environmentId.enum).toEqual(['checkout', 'pc', 'cli']);
  expect(loans.schema('browser_click', {}).properties.environmentId.enum).toEqual(['chrome']);
  expect(loans.schema('device_key', {}).properties.device.enum).toEqual(['board']);
  expect(loans.schema('device_key', {}).required).toEqual(['device']);
  expect(loans.tools).not.toContain('desktop_settings');
  expect(loans.tools).not.toContain('device_install');
  expect(loans.prompt()).toMatch(/Bluetooth-connected computer or phone/);
  expect(loans.prompt()).toContain('never enter passwords');
  const [headless] = await resolveLoans(userId, ['pc'], [{ ...pc, capabilities: ['exec'] }], online);
  expect(headless.tools).not.toContain('desktop_screenshot');
});

it('dispatches only matching tools and exact IDs, even in shadow mode, and never changes the parent profile', async () => {
  vi.stubEnv('PERMISSIONS_SHADOW', 'true');
  const { run, loans } = await setup();
  const registry = new NativeToolRegistry();
  const handler = vi.fn(async () => ({ content: [] }));
  const call = (name: string, args: any) => {
    registry.register(name, { description: name, inputSchema: {}, handler });
    return registry.callTool(name, args, context);
  };
  await withRunContext(run, async () => {
    expect(getCapabilityProfile(state)).toEqual(profile);
    expect(environmentLoans()).toBe(loans);

    expect((await call('run_command', { environmentId: 'pc' })).isError).toBeFalsy();
    expect((await call('desktop_click', { environmentId: 'pc' })).isError).toBeFalsy();
    expect((await call('browser_evaluate', { environmentId: 'chrome' })).isError).toBe(true);
    expect((await call('browser_click', { environmentId: 'chrome' })).isError).toBeFalsy();
    expect((await call('device_run', { device: 'board', command: 'hid.move' })).isError).toBeFalsy();
    for (const [name, args] of [
      ['run_command', {}], ['run_command', { environmentId: 'board' }], ['desktop_settings', { environmentId: 'pc' }],
      ['desktop_click', { environmentId: 'cli' }], ['browser_click', { environmentId: 'pc', browser: 'chrome' }],
      ['browser_list', {}], ['browser_click', { browser: 'chrome' }], ['ssh_run_async', { environmentId: 'pc' }],
      ['device_install', { device: 'board' }], ['device_type', {}], ['run_command', { environmentId: 'another' }],
      ['device_run', { device: 'Core', command: 'hid.click' }],
    ] as const) expect((await call(name, args)).isError, name).toBe(true);
    for (const command of ['sys.describe', 'sys.functions', 'sys.status', 'sys.install', 'sys.confirm',
      'sys.ota_confirm', 'sys.restart', 'sys.release', 'wifi.set', 'HID.MOVE', 'hid.move\nsys.install']) {
      expect((await call('device_run', { device: 'board', command })).isError, command).toBe(true);
    }
    expect(handler).toHaveBeenCalledTimes(4);
    expect(loans.report()).toContainEqual({ environment: 'Core [board]', operations: ['device_run hid.move'] });
    expect(profile.capabilities).toEqual([]);
    run.controller.abort();
    expect((await call('run_command', { environmentId: 'pc' })).isError).toBe(true);
    await loans.turns.close();
    runControlRegistry.unregister(runId);
    register();
    expect(environmentLoans()).toBeUndefined();
  });
});

it('keeps credentials and live device probes out of passive details', async () => {
  const run = register();
  const turns = new EnvironmentTurns(locks(), run.controller.signal, vi.fn());
  await startLoans(run, ['Core'], { userId }, {}, online, turns);
  const loans = run.environmentLoans!;
  const signal = run.controller.signal;
  const target = loans.targets.find(t => t.kind === 'device')!;
  const secretsResolver = vi.fn();
  await loanConnector.run({ target, signal, loanId: loans.loanId }, async () => {
    await expect(loadAndResolveEnvironment('board', userId, {
      findEnvironment: async () => ({ ...board, kind: 'self-hosted', secretRef: 'key' }), secretsResolver,
    })).rejects.toThrow(/changed/);
    expect(secretsResolver).not.toHaveBeenCalled();
  });
  const { requestDesktopRaw } = await import('../../src/lib/tools/native/desktop-request');
  const registry = new NativeToolRegistry();
  registry.register('device_describe', DEVICE_TOOLS.device_describe);
  registry.register('device_key', DEVICE_TOOLS.device_key);
  await withRunContext(run, async () => {
    const reply = await registry.callTool('device_describe', { device: 'board' }, context);
    expect(reply.content[0]).toMatchObject({ text: expect.stringContaining('"passive":true') });
    expect(requestDesktopRaw).not.toHaveBeenCalled();
    await registry.callTool('device_key', { device: 'board', keys: ['enter'] }, context);
    expect(vi.mocked(requestDesktopRaw).mock.calls.map(([args]) => args.payload?.request.cmd)).toEqual(['key_down', 'key_up']);
  });
});

it('never promotes a state claim and preserves the existing checkout grant without use', async () => {
  const run = register();
  const forged = { ...state, data: { ...state.data, input: { use: ['pc'] }, environmentLoans: rows } };
  addDerivedGrant(runId, RUN_SCOPE, { resource: 'exec', actions: ['execute'], selector: 'checkout' });
  recordWorkspaceCheckout(runId, { workspaceId: 'ws', environmentId: 'checkout', scopeKey: RUN_SCOPE, aliases: [], repo: null, baseBranch: null });
  const registry = new NativeToolRegistry();
  const handler = vi.fn(async () => ({ content: [] }));
  registry.register('run_command', { description: '', inputSchema: {}, handler });
  await withRunContext(run, async () => {
    expect(environmentLoans()).toBeUndefined();
    expect((await registry.callTool('run_command', {}, { ...context, state: forged })).isError).toBeFalsy();
    expect((await registry.callTool('run_command', { environmentId: 'pc' }, context)).isError).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  });
});

it('holds one interactive turn until cancellation, waits visibly, and limits command concurrency separately', async () => {
  vi.useFakeTimers();
  const redis = locks();
  const a = new AbortController();
  const b = new AbortController();
  const status = vi.fn(async () => {});
  const one = new EnvironmentTurns(redis, a.signal, status, 1000);
  const two = new EnvironmentTurns(redis, b.signal, status, 1000);
  const work = async () => true;
  await one.use('pc', 'Alpha', true, work);
  await one.use('pc', 'Alpha', true, work);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const first = one.use('pc', 'Alpha', false, () => gate);
  const second = two.use('pc', 'Alpha', false, () => gate);
  await vi.advanceTimersByTimeAsync(5);
  const third = expect(two.use('pc', 'Alpha', false, work)).rejects.toThrow(/both command slots/);
  await vi.advanceTimersByTimeAsync(1000);
  await third;
  finish();
  await Promise.all([first, second]);
  const next = two.use('pc', 'Alpha', true, work);
  await vi.advanceTimersByTimeAsync(5);
  expect(status).toHaveBeenCalledWith(expect.stringMatching(/Alpha.*screen and input.*1 second/));
  a.abort();
  await vi.advanceTimersByTimeAsync(500);
  expect(await next).toBe(true);
  await two.close();
});

it('checks the live checkout and transfers in both directions through the registry without returning bytes', async () => {
  const { run } = await setup();
  const { environmentManager } = await import('../../src/lib/environments/EnvironmentManager');
  const registry = new NativeToolRegistry();
  registry.register('workspace_copy', workspaceCopy);
  const writes: string[] = [];
  const bytes = Buffer.from('binary content');
  const session = vi.spyOn(environmentManager, 'acquire').mockImplementation(async env => ({
    sftpStat: async () => ({ isFile: true, size: bytes.length }),
    sftpRead: async () => {
      expect(loanConnector.getStore()?.target.environmentId).toBe(env.environmentId === 'pc' ? 'pc' : undefined);
      return bytes;
    },
    sftpWrite: async (path: string, data: Buffer) => {
      expect(loanConnector.getStore()?.target.environmentId).toBe(env.environmentId === 'pc' ? 'pc' : undefined);
      expect(data).toEqual(bytes);
      writes.push(env.environmentId + path);
    },
  } as any));
  const transfer = (direction: string) => registry.callTool('workspace_copy', {
    environmentId: 'pc', workspacePath: '/workspace/artifact', machinePath: '/out', direction,
  }, context);
  await withRunContext(run, async () => {
    expect((await transfer('to_machine')).isError).toBe(true);
    expect(session).not.toHaveBeenCalled();
    addDerivedGrant(runId, RUN_SCOPE, { resource: 'exec', actions: ['execute'], selector: 'checkout' });
    recordWorkspaceCheckout(runId, { workspaceId: 'ws', environmentId: 'checkout', scopeKey: RUN_SCOPE, aliases: [], repo: null, baseBranch: null });
    for (const direction of ['to_machine', 'to_workspace']) {
      const reply = await transfer(direction);
      expect(reply.content).toEqual([{ type: 'text', text: JSON.stringify({ bytes: bytes.length }) }]);
    }
    expect(writes).toEqual(['pc/out', 'checkout/workspace/artifact']);
  });
});

it('does not act after a lost turn and releases command slots on thrown errors', async () => {
  const redis = locks();
  const turns = new EnvironmentTurns(redis, new AbortController().signal, vi.fn(), 0);
  try {
    const fail = async () => { throw Error('connector failed'); };
    for (let i = 0; i < 3; i++) await expect(turns.use('pc', 'PC', false, fail)).rejects.toThrow('connector failed');
    const action = vi.fn(async () => true);
    await turns.use('pc', 'PC', true, action);
    vi.spyOn(redis, 'renew').mockResolvedValue(false);
    await expect(turns.use('pc', 'PC', true, action)).rejects.toThrow('Lost the turn');
    expect(action).toHaveBeenCalledOnce();
  } finally {
    await turns.close();
  }
});

it('bounds both sides of a binary copy and never returns content', async () => {
  const bytes = Buffer.from([0, 255, 11]);
  const signal = new AbortController().signal;
  const stat = { isFile: true, size: bytes.length };
  const from: any = { sftpStat: async () => stat, sftpRead: vi.fn(async () => bytes) };
  const to: any = { sftpWrite: vi.fn() };
  expect(await copyFile(from, 'in', to, 'out', signal)).toEqual(3);
  expect(to.sftpWrite).toHaveBeenCalledWith('out', bytes);
  stat.size = COPY_LIMIT + 1;
  await expect(copyFile(from, 'in', to, 'out', signal)).rejects.toThrow(/8 MiB/);
  expect(from.sftpRead).toHaveBeenCalledOnce();
  stat.size = 2;
  await expect(copyFile(from, 'in', to, 'out', signal)).rejects.toThrow(/changed/);
  expect(to.sftpWrite).toHaveBeenCalledOnce();
});

it('allows another attempt after a timeout, a Redis error and a lost lease', async () => {
  const redis = locks();
  const turns = new EnvironmentTurns(redis, new AbortController().signal, vi.fn(), 0);
  const action = vi.fn(async () => 'done');
  const use = () => turns.use('pc', 'PC', true, action);
  const busy = await redis.acquire('desktop:pc', { holderKind: 'voice' });
  try {
    await expect(use()).rejects.toThrow(/voice since .*Z/);
    await busy!.release();
    vi.spyOn(redis, 'acquire').mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(use()).rejects.toThrow('Redis unavailable');
    expect(await use()).toBe('done');
    vi.spyOn(redis, 'renew').mockResolvedValueOnce(false);
    await expect(use()).rejects.toThrow('Lost the turn');
    expect(await use()).toBe('done');
    expect(action).toHaveBeenCalledTimes(2);
  } finally {
    await busy!.release();
    await turns.close();
  }
});

it('gives unresponsive connectors one shared ten-second deadline and logs the failed cleanup', async () => {
  vi.useFakeTimers();
  const redis = locks();
  const warn = vi.fn(async () => {});
  const turns = new EnvironmentTurns(redis, new AbortController().signal, vi.fn(), 0, 'run', warn);
  for (const id of ['pc', 'board']) {
    await turns.use(id, id, true, async () => true);
    turns.onClose(id, () => new Promise(() => {}));
  }
  const done = turns.close();
  await vi.advanceTimersByTimeAsync(9999);
  expect(await redis.isLocked('desktop:pc')).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/pc.*board.*10 second/));
  expect(await redis.isLocked('desktop:pc')).toBe(false);
});

it('bounds a stalled acquire and releases a grant that arrives after timeout', async () => {
  vi.useFakeTimers();
  const redis = locks();
  const turns = new EnvironmentTurns(redis, new AbortController().signal, vi.fn(), 50);
  let respond!: () => void;
  const acquire = redis.acquire.bind(redis);
  vi.spyOn(redis, 'acquire').mockImplementationOnce((...args) => new Promise(resolve => {
    respond = () => resolve(acquire(...args));
  }));
  const action = vi.fn(async () => true);
  const timedOut = expect(turns.use('pc', 'PC', true, action)).rejects.toThrow(/Timed out/);
  await vi.advanceTimersByTimeAsync(50);
  await timedOut;
  respond();
  await vi.advanceTimersByTimeAsync(1);
  expect(await redis.isLocked('desktop:pc')).toBe(false);
  await turns.use('pc', 'PC', true, action);
  expect(action).toHaveBeenCalledOnce();
  await turns.close();
});
