/**
 * The stored secrets of an automation: no tool shows them, and an agent that
 * reads, changes something else and writes back loses and mixes up none.
 *
 * The automation lives in a real MongoDB, behind a stand-in for the web app's
 * routes that treats triggers as the web app does.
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

const made = (name: string, isActive = true) => ({ id: `sec_${name}`, prefix: `pre_${name}`, hash: `hash of ${name}`, label: name, isActive });
const A = { id: 'trg_a', type: 'webhook', config: { path: '/a', secret: 'first plain words' } };
const B = { id: 'trg_b', type: 'webhook', config: { path: '/b', secrets: [made('b1'), made('b2', false)] }, concurrency: { mode: 'queue', max: 2 } };
const CRON = { id: 'trg_c', type: 'schedule', config: { cron: '0 8 * * *' } };
const NEVER_SHOWN = ['first plain words', 'hash of', 'pre_b', 'sec_b'];
const NEW = { type: 'webhook', config: { path: '/new' } };

/** What the web app stores: by id and type, or else by place among the rest of the type. */
function kept(sent: any[], stored: any[]) {
  const rest = [...stored];
  const take = (is: (t: any) => boolean) => { const at = rest.findIndex(is); return at < 0 ? undefined : rest.splice(at, 1)[0]; };
  const own = sent.map((t) => t.id && take((s) => s.id === t.id && s.type === t.type));
  return sent.map((t, i) => {
    const before = (own[i] || take((s) => s.type === t.type))?.config;
    const config = !t.config ? before : t.type !== 'webhook' ? t.config : { ...before, ...t.config, ...(before?.secrets?.length ? { secrets: before.secrets } : {}) };
    return { ...t, config: config ?? {} };
  });
}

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
  const store = (list: unknown[]) => automations().updateOne({ automationId: ID }, { $set: { triggers: list } });

  /** The answer of the routes: hashes stay in the database, the first trigger is there twice. */
  const answered = async () => {
    const doc = await stored();
    for (const { config } of doc.triggers) config.secrets = config.secrets?.map(({ hash: _hash, ...entry }: any) => entry);
    return { ...doc, trigger: doc.triggers[0] };
  };

  const call = async (tool: NativeToolDefinition, args: Record<string, unknown> = {}) => {
    const result = await tool.handler({ automationId: ID, ...args }, context);
    const text = result.content[0].text as string;
    for (const words of NEVER_SHOWN) expect(text).not.toContain(words);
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
      if (path === '/api/v1/automations') return answer(200, { automations: [await answered()] });
      if (path.endsWith('/trigger')) return answer(200, { runId: 'run_1', run: { status: 'queued' }, automation: await answered() });
      if (req.method === 'GET' && !readable) return answer(503, { error: 'later' });
      if (req.method !== 'GET') {
        writes++;
        const { trigger, triggers: list, ...set } = /(en|dis)able$/.test(path) ? { isEnabled: path.endsWith('enable') } as any : body;
        const sent = list?.length ? list : trigger !== undefined ? [trigger] : undefined;
        if (sent) set.triggers = kept(sent, await triggers()).map((t) => ({ ...t, id: t.id || `trg_new${++assigned}` }));
        await automations().updateOne({ automationId: ID }, { $set: set });
      }
      return answer(200, { success: true, automation: await answered() });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.WEBAPP_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    writes = assigned = 0;
    readable = true;
    await automations().insertOne({
      automationId: ID, name: 'Deploys', description: 'says token: abcdefghijkl123', status: 'active', isEnabled: true, graphId: 'g',
      triggers: [A, B, CRON], secretNames: ['DEPLOY_KEY'], stats: { runCount: 3 }, lastRunAt: '2026-12-30T10:00:00.000Z',
    });
  });
  afterEach(() => automations().deleteMany({ automationId: ID }));
  afterAll(async () => {
    if (saved === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = saved;
    server?.close();
    await connection?.close();
  });

  it('reading leaves the fields out and says that there is one; everything else is untouched', async () => {
    const shownA = { ...A, config: { path: '/a', hasSecret: true } };
    expect(await read()).toEqual({ ...(await stored()), triggers: [shownA, { ...B, config: { path: '/b', hasSecret: true } }, CRON], trigger: shownA });
  });

  it('a trigger without a secret, or with revoked ones only, does not claim one', async () => {
    await store([{ ...A, config: { path: '/a', secret: '' } }, { ...B, config: { secret: null, secrets: [made('b2', false)] } }]);
    expect((await read()).triggers.map((t: any) => t.config)).toEqual([{ path: '/a' }, {}]);
  });

  it('list_automations answers with what it takes to choose one', async () => {
    expect((await call(listAutomations)).automations).toEqual([{
      automationId: ID, name: 'Deploys', description: 'says token: abcdefghijkl123', status: 'active', isEnabled: true,
      triggerTypes: ['webhook', 'schedule'], lastRunAt: '2026-12-30T10:00:00.000Z',
    }]);
  });

  it('enable, disable and trigger show none and change none', async () => {
    expect(await call(disableAutomation)).toMatchObject({ ok: true, isEnabled: false });
    expect(await call(enableAutomation)).toMatchObject({ ok: true, isEnabled: true });
    expect(await call(triggerAutomation)).toMatchObject({ runId: 'run_1', status: 'queued' });
    expect(await triggers()).toEqual([A, B, CRON]);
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
    await call(updateAutomation, { triggers: [NEW, b, cron] });
    expect(await triggers()).toEqual([{ ...NEW, id: 'trg_new1' }, B, CRON]);
  });

  it('a trigger sent without its config keeps all of it', async () => {
    await call(updateAutomation, { triggers: [A, B, CRON].map(({ config: _config, ...rest }) => rest) });
    expect(await triggers()).toEqual([A, B, CRON]);
  });

  it('a new value replaces, null removes', async () => {
    const [a, b, cron] = (await read()).triggers;
    await call(updateAutomation, { triggers: [{ ...a, config: { ...a.config, secret: 'chosen anew' } }, b, cron] });
    expect((await triggers())[0].config).toEqual({ path: '/a', secret: 'chosen anew' });

    await call(updateAutomation, { triggers: [{ ...a, config: { ...a.config, secret: null } }, { ...b, config: { ...b.config, secret: null, secrets: null } }, cron] });
    expect((await triggers())[0].config).toEqual({ path: '/a', secret: null });
    expect((await read()).triggers[0].config).toEqual({ path: '/a' });
    // Those made in the web app are only revoked there, and the answer says so.
    expect((await triggers())[1].config.secrets).toEqual(B.config.secrets);
    expect((await read()).triggers[1].config).toEqual({ path: '/b', hasSecret: true });
  });

  const refused = async (sent: unknown[]) => {
    const before = await stored();
    const answer = await call(updateAutomation, { name: 'Not this', triggers: sent });
    expect(answer.failed).toBe(true);
    expect(answer.error).toMatch(/^Nothing was changed: it is not certain which stored trigger triggers\[\d\] \(webhook\) is, .*its id from get_automation/);
    expect(writes).toBe(0);
    expect(await stored()).toEqual(before);
  };

  it.each([
    ['without an id, next to one that is gone', [NEW, B, CRON]],
    ['without an id, next to one with secrets of the web app that is gone', [{ ...NEW, config: { path: '/new', secret: null } }, A, CRON]],
    ['with an id nobody knows', [{ ...A, id: 'trg_x', config: { path: '/a' } }, B]],
    ['with the id of another type', [{ ...NEW, id: 'trg_c' }, B]],
    ['twice with one id', [B, { ...A, config: { path: '/a' } }, { ...A, config: { path: '/a2' } }]],
  ])('%s: refused with a clear sentence, and nothing is written', (_name, sent) => refused(sent));

  it('a new one in place of an old one may say itself what its secret is', async () => {
    await call(updateAutomation, { triggers: [{ ...NEW, config: { path: '/new', secret: 'its own' } }, B, CRON] });
    expect(await triggers()).toEqual([{ ...NEW, id: 'trg_new1', config: { path: '/new', secret: 'its own' } }, B, CRON]);
  });

  it('stored without an id: kept if there is only one it can be', async () => {
    const [{ id: _a, ...oldA }, { id: _b, ...oldB }] = [A, B];
    await store([oldA, CRON]);
    await call(updateAutomation, { triggers: (await read()).triggers });
    expect(await triggers()).toEqual([{ ...A, id: 'trg_new1' }, CRON]);

    writes = 0;
    await store([oldA]);
    await refused([{ ...NEW, id: 'trg_x' }]);
    await store([oldA, oldB]);
    await refused((await read()).triggers);
  });

  it('the single `trigger` is a list of one', async () => {
    await store([A]);
    const { trigger } = await read();
    await call(updateAutomation, { trigger: { ...trigger, config: { ...trigger.config, path: '/a2' } } });
    expect(await triggers()).toEqual([{ ...A, config: { ...A.config, path: '/a2' } }]);
  });

  it('if the stored triggers cannot be read, nothing is written', async () => {
    const { triggers: sent } = await read();
    readable = false;
    expect((await call(updateAutomation, { triggers: sent })).error).toMatch(/^Nothing was changed/);
    expect(writes).toBe(0);
  });
});
