import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { run, type RunOptions } from '../../src/functions/run';
import { BrowserSession } from '../../src/lib/environments/BrowserSession';
import { environmentLoans } from '../../src/lib/permissions/environment-loans';
import { __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import { withGraphScope, withRunPublisher } from '../../src/lib/run/identity';
import { prepareRunJob, prepareWorkerRun } from '../../src/lib/run/job';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { RunLock } from '../../src/lib/run/run-lock';
import { NativeToolRegistry } from '../../src/lib/tools/native-registry';
import { BROWSER_TOOLS } from '../../src/lib/tools/native/browser-tools';
import { DEVICE_TOOLS } from '../../src/lib/tools/native/device-tools';
import { desktopBatch, desktopKey } from '../../src/lib/tools/native/desktop-computer';
import readFile from '../../src/lib/tools/native/read-file';

const url = process.env.TEST_REDIS_URL;
const uri = process.env.MONGODB_TEST_URI ?? process.env.TEST_MONGO_URI;
type Bag = Record<string, any>;

describe.runIf(url && uri)('Environment loans through the worker, native registry and Redis relay', () => {
  const redis = new Redis(url!, { lazyConnect: true });
  const relay = redis.duplicate();
  const userId = randomUUID();
  const registry = new NativeToolRegistry();
  const profile = { name: 'owner', capabilities: [{ resource: 'computer', actions: ['control'], selector: '*' }] };
  const machines = ['desktop-agent', 'device', 'browser', 'desktop-agent'].map((kind, i) => ({
    userId, kind, environmentId: 'env_' + randomUUID(), name: 'machine' + i, installId: randomUUID(),
  }));
  const [pc, board, web, spare] = machines.map(m => m.environmentId);
  const channels = machines.map(m => 'desktop:cmd:' + userId + ':' + m.installId);
  const presence = machines.map(m => 'desktop:presence:' + userId + ':' + m.installId);
  const turn = 'environment:turn:desktop:' + pc;
  const messages: Bag[] = [];
  const context = { publisher: null, state: { data: { runId: 'forged', _capabilityScope: 'other' } },
    runId: null, nodeId: null, toolId: null, abortSignal: null };
  const call = (name: string, args: Bag) => registry.callTool(name, args, context);
  const key = (environmentId = pc) => call('desktop_key', { environmentId, keys: ['shift'], opMode: 'down' });
  const reply = (id: string, data: Bag) => redis.publish('desktop:reply:' + id, JSON.stringify({ id, ok: true, ...data }));
  let delayBatch = false;

  async function start(action: () => Promise<void>, options: Partial<RunOptions> = {}, input: Bag = {}) {
    const red = { redis, graphRegistry: { getGraph: async () => ({
      config: { name: 'Agent', capabilities: profile },
      graph: { invoke: async (state: Bag) => {
        expect(state.data.options).not.toHaveProperty('use');
        expect(state.data.input).not.toHaveProperty('use');
        await action();
        return { data: { response: 'done' } };
      } },
    }) } };
    return run(red as any, input, { graphId: 'run-agent', userId, runId: randomUUID(), stream: false, ...options });
  }

  beforeAll(async () => {
    vi.stubEnv('REDIS_URL', url!);
    vi.stubEnv('ARCHIVE_QUEUE_DISABLED', 'true');
    vi.stubEnv('RUN_DISABLE_INTERRUPT_SUBSCRIBER', 'true');
    vi.stubEnv('INTERNAL_SERVICE_KEY', 'test');
    vi.stubEnv('WEBAPP_URL', 'https://hub.invalid');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
    __setRedisForTest(redis);
    await mongoose.connect(uri!, { dbName: 'loans_' + userId });
    await mongoose.connection.db!.collection('environments').insertMany(machines);
    await redis.connect();
    for (const id of presence) await redis.set(id, '1', 'EX', 300);
    registry.register('desktop_key', desktopKey);
    registry.register('desktop_batch', desktopBatch);
    registry.register('read_file', readFile);
    for (const [name, tool] of Object.entries({ ...BROWSER_TOOLS, ...DEVICE_TOOLS })) registry.register(name, tool);
    relay.on('message', (channel, raw) => {
      const msg = JSON.parse(raw);
      messages.push({ channel, ...msg });
      if (delayBatch && (msg.request?.action === 'batch' || msg.kind === 'loan_end')) return;
      if (msg.kind === 'sftp_read') return void reply(msg.id, { result: { contentB64: Buffer.from('document').toString('base64') } });
      if (msg.kind === 'loan_end') return void reply(msg.id, { kind: 'loan_ended' });
      void reply(msg.id, { kind: msg.kind + '_result', result: { method: 'GET',
        requests: [{ method: 'GET', status: 200, requestHeaders: { Cookie: 'secret', AUTHORIZATION: 'secret' },
          responseHeaders: [['Set-Cookie', 'secret']] }] } });
    });
    await relay.subscribe(...channels);
  });
  beforeEach(() => { messages.length = 0; delayBatch = false; });
  afterAll(async () => {
    __setRedisForTest(null);
    await redis.del(...presence);
    relay.disconnect();
    redis.disconnect();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('keeps only the job selection, pins IDs on retry, and leaves later messages and started runs empty', async () => {
    const runId = randomUUID();
    const job = await prepareRunJob(redis, { userId, graphId: 'run-agent', runId, trigger: { type: 'chat' },
      storedInput: { use: [spare] }, runtimeInput: { use: [board] }, use: ['machine0'] });
    const prepared = await prepareWorkerRun(redis, JSON.parse(JSON.stringify(job)));
    expect(job.input).not.toHaveProperty('use');
    expect(prepared.input).not.toHaveProperty('use');
    const seen: unknown[] = [];
    const inspect = async () => { seen.push(environmentLoans()?.targets.map(t => t.environmentId)); };
    await start(async () => {
      await withGraphScope('child', inspect);
      await start(inspect);
    }, { ...prepared.options, stream: false }, prepared.input);
    const rows = mongoose.connection.db!.collection('environments');
    await rows.updateOne({ environmentId: pc }, { $set: { name: 'renamed' } });
    await rows.updateOne({ environmentId: spare }, { $set: { name: 'machine0' } });
    await start(inspect, { runId, use: ['machine0'] });
    const empty = randomUUID();
    await start(inspect, { runId: empty }, { use: [pc], environmentLoans: machines });
    await start(inspect, { runId: empty, use: [pc] });
    await start(inspect, { resumeFromRunId: runId });
    expect(seen).toEqual([[pc], undefined, [pc], undefined, undefined, undefined]);
  });

  it('uses a fresh, pinned file session and refuses requests outside the live subgraph', async () => {
    const results: any[] = [];
    const lifetime = new AbortController();
    const file = () => call('read_file', { environmentId: pc, path: '/allowed/test' });
    await start(async () => {
      await withGraphScope('child', async () => {
        results.push(await file());
        lifetime.abort();
        results.push(await file());
      }, undefined, lifetime.signal);
      results.push(await file());
    }, { use: [pc] });
    expect(JSON.stringify(results[0])).toContain('document');
    expect(results[1].isError).toBe(true);
    expect(JSON.stringify(results[2])).toContain('document');
    expect(messages.map(m => m.kind)).toEqual(['sftp_read', 'sftp_read', 'loan_end']);
    expect(messages.every(m => m.loanId && m.loanId === messages[0].loanId)).toBe(true);
  });

  it('refuses borrowing from inside a run and a standalone tool pass, even for a different machine', async () => {
    const child = vi.fn(async () => {});
    const attempts = async () => {
      for (const id of [pc, spare]) {
        await expect(start(child, { use: [id] })).rejects.toThrow(/direct/);
        await expect(start(child, {}, { use: [id] })).rejects.toThrow(/direct/);
        await expect(prepareRunJob(redis, { userId, graphId: 'run-agent', runId: randomUUID(),
          trigger: { type: 'chat' }, use: [id], runtimeInput: {} })).rejects.toThrow(/direct/);
      }
    };
    expect((await start(attempts, { use: [pc] }) as any).status).toBe('completed');
    registry.register('loan_probe', { description: 'probe', inputSchema: {},
      handler: async () => { await attempts(); return { content: [] }; } });
    await call('loan_probe', {});
    for (const name of ['invoke_graph', 'trigger_automation', 'call_automation', 'workspace_task']) {
      registry.register(name, { description: name, inputSchema: {}, handler: child as any });
      expect((await call(name, { input: { use: [pc] } })).isError).toBe(true);
    }
    expect(child).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'timeout'] as const)('ends held input, recordings and scripts on %s', async mode => {
    const runId = randomUUID();
    if (mode === 'timeout') vi.stubEnv('RUN_CONFIG_TIMEOUT_MS', '500');
    const results: any[] = [];
    const result = await start(async () => {
      results.push(await key());
      for (const command of ['hid.key_down', 'hid.mouse_button']) {
        results.push(await call('device_run', { device: board, command, args: { code: 42 } }));
      }
      results.push(await call('browser_record_start', { environmentId: web }));
      results.push(await call('browser_input_script', { environmentId: web, op: 'start', events: [{ key: 'w', op: 'down' }] }));
      if (mode === 'failure') throw Error('step failed');
      if (mode === 'timeout') await new Promise(() => {});
    }, { runId, use: [pc, web, board] });
    vi.stubEnv('RUN_CONFIG_TIMEOUT_MS', '');
    expect((result as any).status).toBe(mode === 'success' ? 'completed' : 'error');
    expect(results).toHaveLength(5);
    for (const r of results) expect(r.isError, JSON.stringify(r)).toBeFalsy();
    const ends = messages.filter(m => m.kind === 'loan_end');
    expect(ends).toHaveLength(3);
    expect(messages.map(m => m.request?.action ?? m.request?.cmd).slice(0, 5))
      .toEqual(['keyboard', 'key_down', 'mouse_button', 'record_start', 'input_script']);
    expect(ends[0].loanId).toBeTruthy();
    for (const m of messages) expect(m.loanId).toBe(ends[0].loanId);
    expect(ends.every(m => m.runId === runId)).toBe(true);
    expect(await redis.exists(turn)).toBe(0);
  });

  it('holds through cancellation until the action and cleanup finish, including for voice and standing grants', async () => {
    delayBatch = true;
    const runId = randomUUID();
    const conversation = await new RunLock(redis).acquire('desktop:' + pc);
    const first = start(async () => {
      await call('desktop_batch', { environmentId: pc, steps: [{ op: 'type', text: 'test' }] });
    }, { runId, use: [pc] });
    try {
      await vi.waitFor(() => expect(messages[0]?.request.action).toBe('batch'));
      const ttl = await redis.ttl(turn);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
      runControlRegistry.get(runId)!.controller.abort();
      await vi.waitFor(() => expect(messages[1]?.kind).toBe('loan_end'));
      const voice = withRunPublisher({ user: userId, sessionId: 'voice', capabilityProfile: profile }, () => key());
      const standing = start(async () => { await key(); }, { graphId: 'standing' });
      await reply(messages[1].id, { kind: 'loan_ended' });
      await new Promise(resolve => setTimeout(resolve, 550));
      expect(messages).toHaveLength(2);
      expect(await redis.exists(turn)).toBe(1);
      await reply(messages[0].id, { kind: 'computer_result' });
      await Promise.all([first, standing, voice]);
      expect(messages.slice(2).map(m => m.request.action)).toEqual(['keyboard', 'keyboard']);
    } finally { await conversation?.release(); }
  });

  it('makes direct browser sessions respect native turns and keeps raw calls out of loans', async () => {
    const browser = new BrowserSession(machines[2] as any, userId, machines[2].installId);
    await browser.open();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = start(async () => {
      await expect(browser.browser({ action: 'evaluate' })).rejects.toThrow(/permitted tool/);
      await call('browser_snapshot', { environmentId: web });
      await gate;
    }, { use: [web] });
    try {
      await vi.waitFor(() => expect(messages[0]?.request.action).toBe('snapshot'));
      const second = browser.browser({ action: 'read' });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(messages).toHaveLength(1);
      release();
      await Promise.all([first, second]);
      expect(messages.map(m => m.request?.action ?? m.kind)).toEqual(['snapshot', 'loan_end', 'read']);
    } finally {
      release();
      await browser.close();
    }
  });

  it('rejects late calls even in shadow mode and limits network replies to metadata', async () => {
    vi.stubEnv('PERMISSIONS_SHADOW', 'true');
    let late!: typeof key;
    const results: any[] = [];
    await start(async () => {
      late = AsyncLocalStorage.bind(key);
      results.push(await call('browser_network', { environmentId: web, headers: true }));
      results.push(await call('browser_evaluate', { environmentId: web, expression: 'document.cookie' }));
      results.push(await call('browser_input_script', { environmentId: web, events: [{ evaluate: 'document.cookie' }] }));
      results.push(await call('browser_navigate', { environmentId: web, url: 'chrome://password-manager' }));
      results.push(await call('desktop_batch', { environmentId: pc, steps: [{ op: 'settings' }] }));
    }, { use: [pc, web] });
    expect(messages[0].request.headers).toBe(false);
    expect(JSON.stringify(results[0])).toContain('GET');
    expect(JSON.stringify(results[0])).not.toContain('secret');
    expect(results.slice(1).map(r => r.isError)).toEqual([true, true, true, true]);
    for (const id of [pc, spare]) expect((await late(id)).isError).toBe(true);
    expect(messages).toHaveLength(2);
  });
});
