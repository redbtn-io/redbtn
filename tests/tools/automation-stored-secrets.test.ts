/**
 * The stored secrets of an automation: no tool shows them, and an agent that
 * reads, changes something else and writes back loses and mixes up none.
 *
 * The automation lives in a real MongoDB, behind a stand-in for the web app's
 * routes that stores what it is sent and answers with the whole document.
 *
 * Runs where MONGODB_TEST_URI is set (CI sets it). It never falls back to
 * MONGODB_URI, which may be a live database.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import type { NativeToolContext, NativeToolDefinition } from '../../src/lib/tools/native-registry';
import disableAutomation from '../../src/lib/tools/native/disable-automation';
import enableAutomation from '../../src/lib/tools/native/enable-automation';
import getAutomation from '../../src/lib/tools/native/get-automation';
import listAutomations from '../../src/lib/tools/native/list-automations';
import triggerAutomation from '../../src/lib/tools/native/trigger-automation';
import updateAutomation from '../../src/lib/tools/native/update-automation';

const URI = process.env.MONGODB_TEST_URI;
const ID = `auto-secrets-${process.pid}-${Date.now()}`;
const context = { publisher: null, state: { userId: 'u-1' }, runId: 'r', nodeId: 'n', toolId: 't', abortSignal: null } as unknown as NativeToolContext;

const A = { id: 'trg_a', type: 'webhook', config: { path: '/a', secret: 'first plain words' } };
const B = { id: 'trg_b', type: 'webhook', config: { path: '/b', secret: 'other plain words' }, concurrency: { mode: 'queue', max: 2 } };
const CRON = { id: 'trg_c', type: 'schedule', config: { cron: '0 8 * * *' } };
const SECRETS = ['first plain words', 'other plain words', 'old plain words', 'map plain words'];

describe.skipIf(!URI)('stored secrets of an automation', () => {
  let connection: mongoose.Connection;
  let server: Server;
  let writes: number;
  let readable: boolean;
  let assigned: number;
  const saved = process.env.WEBAPP_URL;
  const automations = () => connection.db!.collection('automations');
  const stored = async () => (await automations().findOne({ automationId: ID }, { projection: { _id: 0 } })) as any;
  const triggers = async () => (await stored()).triggers;

  const call = async (tool: NativeToolDefinition, args: Record<string, unknown> = {}) => {
    const result = await tool.handler({ automationId: ID, ...args }, context);
    const text = result.content[0].text as string;
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    return { failed: result.isError === true, ...JSON.parse(text) };
  };
  const read = async () => (await call(getAutomation)).automation;

  beforeAll(async () => {
    connection = await mongoose.createConnection(URI!, { serverSelectionTimeoutMS: 5000 }).asPromise();
    server = createServer(async (req, res) => {
      let text = '';
      for await (const part of req) text += part;
      const body = text ? JSON.parse(text) : {};
      const answer = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      const path = new URL(req.url!, 'http://local').pathname;
      if (path === '/api/v1/automations') return answer(200, { automations: await automations().find({ automationId: ID }).toArray() });
      if (path.endsWith('/trigger')) return answer(200, { runId: 'run_1', run: { status: 'queued' }, automation: await stored() });
      if (req.method === 'GET' && !readable) return answer(503, { error: 'later' });
      if (req.method !== 'GET') {
        writes++;
        const set = /(en|dis)able$/.test(path) ? { isEnabled: path.endsWith('enable') } : body;
        for (const trigger of set.triggers ?? []) trigger.id ??= `trg_new${++assigned}`;
        await automations().updateOne({ automationId: ID }, { $set: set });
      }
      return answer(200, { success: true, automation: await stored() });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.WEBAPP_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    writes = assigned = 0;
    readable = true;
    await automations().insertOne({
      automationId: ID, name: 'Deploys', description: 'says token: abcdefghijkl123', status: 'active', isEnabled: true, graphId: 'g',
      triggers: [A, B, CRON], secretNames: ['DEPLOY_KEY'], secrets: { DEPLOY_KEY: 'map plain words' },
      trigger: { type: 'webhook', config: { path: '/old', secret: 'old plain words' } }, stats: { runCount: 3 }, lastRunAt: '2026-12-30T10:00:00.000Z',
    });
  });
  afterEach(() => automations().deleteMany({ automationId: ID }));
  afterAll(async () => {
    if (saved === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = saved;
    server?.close();
    await connection?.close();
  });

  it('reading leaves the field out and says that it is set; everything else is untouched', async () => {
    const { secrets: _secrets, ...rest } = await stored();
    expect(await read()).toEqual({
      ...rest,
      triggers: [
        { ...A, config: { path: '/a', hasSecret: true } },
        { ...B, config: { path: '/b', hasSecret: true } },
        CRON,
      ],
      trigger: { type: 'webhook', config: { path: '/old', hasSecret: true } },
      secretsSet: ['secrets'],
    });
  });

  it('a trigger without a secret does not claim one', async () => {
    await automations().updateOne({ automationId: ID }, { $set: { triggers: [{ ...A, config: { path: '/a', secret: '' } }, { ...B, config: { secret: null } }] }, $unset: { secrets: 1 } });
    const automation = await read();
    expect(automation.triggers.map((t: any) => t.config)).toEqual([{ path: '/a' }, {}]);
    expect(automation).not.toHaveProperty('secretsSet');
  });

  it('list_automations answers with what it takes to choose one', async () => {
    expect((await call(listAutomations)).automations).toEqual([{
      automationId: ID, name: 'Deploys', description: 'says token: abcdefghijkl123', status: 'active', isEnabled: true,
      triggerTypes: ['webhook', 'schedule'], lastRunAt: '2026-12-30T10:00:00.000Z',
    }]);
  });

  it('enable, disable and trigger show none', async () => {
    expect(await call(disableAutomation)).toMatchObject({ ok: true, isEnabled: false });
    expect(await call(enableAutomation)).toMatchObject({ ok: true, isEnabled: true });
    expect(await call(triggerAutomation)).toMatchObject({ runId: 'run_1', status: 'queued' });
    expect((await triggers())).toEqual([A, B, CRON]);
  });

  it('read, change something else, write: the answer shows none and every one is still there', async () => {
    const before = await stored();
    const automation = await read();
    automation.triggers[0].config.path = '/a2';
    // Everything that was read, so also what reading adds.
    const answer = await call(updateAutomation, { ...automation, name: 'Renamed' });
    expect(answer.automation.triggers[0].config).toEqual({ path: '/a2', hasSecret: true });
    expect(await stored()).toEqual({ ...before, name: 'Renamed', triggers: [{ ...A, config: { ...A.config, path: '/a2' } }, B, CRON] });
  });

  it('swapped, one removed, one added: each keeps its own', async () => {
    const [a, b, cron] = (await read()).triggers;
    await call(updateAutomation, { triggers: [b, a, cron] });
    expect(await triggers()).toEqual([B, A, CRON]);

    await call(updateAutomation, { triggers: [cron, b] });
    expect(await triggers()).toEqual([CRON, B]);

    // Everything stored is there, so the one without an id is new and has none.
    await call(updateAutomation, { triggers: [{ type: 'webhook', config: { path: '/new' } }, b, cron] });
    expect(await triggers()).toEqual([{ id: 'trg_new1', type: 'webhook', config: { path: '/new' } }, B, CRON]);
  });

  it('a new value replaces, null removes, both without an id too', async () => {
    const [a, b] = (await read()).triggers;
    await call(updateAutomation, { triggers: [{ ...a, config: { ...a.config, secret: 'chosen anew' } }, { ...b, config: { ...b.config, secret: null } }] });
    expect((await triggers()).map((t: any) => t.config)).toEqual([{ path: '/a', secret: 'chosen anew' }, { path: '/b', secret: null }]);
    expect((await read()).triggers[1].config).toEqual({ path: '/b' });

    await call(updateAutomation, { triggers: [{ type: 'webhook', config: { path: '/x', secret: null } }] });
    expect((await triggers()).map((t: any) => t.config)).toEqual([{ path: '/x', secret: null }]);
  });

  it.each([
    ['without an id, next to one that is gone', () => [{ type: 'webhook', config: { path: '/b' } }, A]],
    ['with an id nobody knows', () => [{ ...B, id: 'trg_x', config: { path: '/b' } }, A]],
    ['twice with one id', () => [A, { ...B, config: { path: '/b' } }, { ...B, config: { path: '/b2' } }]],
  ])('%s: refused with a clear sentence, and nothing is written', async (_name, sent) => {
    const answer = await call(updateAutomation, { name: 'Not this', triggers: sent() });
    expect(answer).toMatchObject({ failed: true, code: 'VALIDATION' });
    expect(answer.error).toMatch(/^Nothing was changed: triggers\[\d\] \(webhook\) leaves out its secret.*Give the id/);
    expect(writes).toBe(0);
    expect(await stored()).toMatchObject({ name: 'Deploys', triggers: [A, B, CRON] });
  });

  it('stored without an id: kept if there is only one it can be', async () => {
    const { id: _a, ...old } = A;
    await automations().updateOne({ automationId: ID }, { $set: { triggers: [old, CRON] } });
    await call(updateAutomation, { triggers: (await read()).triggers });
    expect(await triggers()).toEqual([{ ...A, id: 'trg_new1' }, CRON]);

    await automations().updateOne({ automationId: ID }, { $set: { triggers: [old] } });
    expect(await call(updateAutomation, { triggers: [{ id: 'trg_x', type: 'webhook', config: {} }] })).toMatchObject({ failed: true });

    const { id: _b, ...other } = B;
    await automations().updateOne({ automationId: ID }, { $set: { triggers: [old, other] } });
    expect(await call(updateAutomation, { triggers: (await read()).triggers })).toMatchObject({ failed: true });
    expect(await triggers()).toEqual([old, other]);
  });

  it('the old single trigger is kept too, also when it moves into the list', async () => {
    const { trigger } = await read();
    await call(updateAutomation, { trigger: { ...trigger, config: { ...trigger.config, path: '/old2' } } });
    const moved = { type: 'webhook', config: { path: '/old2', secret: 'old plain words' } };
    expect((await stored()).trigger).toEqual(moved);

    await automations().updateOne({ automationId: ID }, { $set: { triggers: [] } });
    await call(updateAutomation, { triggers: [trigger] });
    expect(await triggers()).toEqual([{ ...moved, id: 'trg_new1', config: { ...moved.config, path: '/old' } }]);
  });

  it('if the stored triggers cannot be read, nothing is written', async () => {
    const { triggers: sent } = await read();
    readable = false;
    expect((await call(updateAutomation, { triggers: sent })).error).toMatch(/^Nothing was changed/);
    expect(writes).toBe(0);
  });
});
