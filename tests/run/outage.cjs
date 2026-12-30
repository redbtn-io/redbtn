// Manual, Linux, Node 24. Run after npm run build with mongod and redis-server on PATH.
// TMPDIR=$PWD/.tmp node tests/run/outage.cjs | grep '^RESULT '
// WARM=25 for the healthy baseline. SERVICES=redis MODES=pause SECONDS_LIST=5
// selects one incident. STOP=cancel or STOP=shutdown exercises local control.
// APPENDFSYNC=everysec for a less disk-sensitive timing control.
// FLUSH=1 journals the fixtures and any pre-fault writes before killing MongoDB.
// These local providers need no credentials. No model or tool makes a network call.
process.env.GOOGLE_API_KEY = process.env.OPENAI_API_KEY = 'local';

const fs = require('node:fs'),
  path = require('node:path'),
  net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const root = fs.mkdtempSync(path.join(process.env.TMPDIR, 'probe-'));
const servers = {};
async function start(name) {
  const mongo = name === 'mongo',
    port = mongo ? 28127 : 6812;
  const probe = net.createServer();
  probe.listen(port, '127.0.0.1');
  await once(probe, 'listening');
  probe.close();
  await once(probe, 'close');
  const child = (servers[name] = spawn(
    mongo ? 'mongod' : 'redis-server',
    [
      '--port',
      String(port),
      ...(mongo
        ? ['--bind_ip', '127.0.0.1', '--dbpath', root, '--wiredTigerCacheSizeGB', '0.25', '--nounixsocket']
        : ['--bind', '127.0.0.1', '--appendonly', 'yes', '--appendfsync', process.env.APPENDFSYNC || 'always', '--dir', root]),
    ],
    { stdio: ['ignore', fs.openSync(path.join(root, name + '.log'), 'a'), 'inherit'] },
  ));
  while (child.exitCode === null) {
    const s = net.connect(port, '127.0.0.1');
    if (
      await once(s, 'connect').then(
        () => true,
        () => false,
      )
    ) {
      s.destroy();
      return;
    }
    await sleep(50);
  }
  throw Error(name + ' failed to start in ' + root);
}
process.env.MONGODB_URI = 'mongodb://127.0.0.1:28127/probe';
process.env.REDIS_URL = 'redis://127.0.0.1:6812';
const mongoose = require('mongoose');
const { Red } = require('../../dist');
const { run } = require('../../dist/functions/run');
const { RunKeys: keys } = require('../../dist/lib/run/types');
const { getNativeRegistry } = require('../../dist/lib/tools/native-registry');
const { ConversationPublisher } = require('../../dist/lib/conversation/conversation-publisher');
const emit = (o) => console.log('RESULT', JSON.stringify(o));
async function main() {
  await start('mongo');
  await start('redis');
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const red = new Red({ redisUrl: process.env.REDIS_URL, databaseUrl: process.env.MONGODB_URI });
  red.redlog = undefined; // isolate the engine from the external log sink
  const r = red.redis;
  await r.ping();
  const userId = String(new mongoose.Types.ObjectId());
  await db.collection('users').insertOne({ _id: new mongoose.Types.ObjectId(userId), accountLevel: 4 });
  let gate,
    seq = 0;
  // Hold three independent runs at their barriers. Start the fourth after
  // the server is down so all four experience the full outage.
  const wait = async (phase, id) => {
    if (gate && gate.ids[phase] === id) {
      gate.reached.add(phase);
      await gate.open.promise;
    }
  };
  const persist = ConversationPublisher.prototype.persistMessage;
  ConversationPublisher.prototype.persistMessage = async function (p) {
    if (p.graphRun) await wait('answer', p.metadata.runId);
    return persist.call(this, p);
  };
  const set = r.set.bind(r);
  r.set = async function (k, v, ...args) {
    if (gate?.service === 'redis' && k === keys.state(gate.ids.answer) && JSON.parse(v).status === 'completed')
      await wait('answer', gate.ids.answer);
    return set(k, v, ...args);
  };
  const calls = {};
  getNativeRegistry().register('measure_tool', {
    description: 'test',
    inputSchema: { type: 'object', properties: {} },
    server: 'test',
    handler: async (_, ctx) => {
      const id = ctx.runId;
      calls[id].tool++;
      await wait('tool', id);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  });
  const slots = [keys.automationConcurrencyTotal('a'), keys.automationConcurrencyTrigger('a', 't')];
  const collections = ['runEvents', 'generations', 'automationruns'];
  async function seed(id) {
    calls[id] = { model: 0, tool: 0 };
    for (const c of collections) await db.collection(c).insertOne({ runId: id, status: 'running' });
    await db.collection('user_conversations').insertOne({ conversationId: id, messages: [] });
    for (const k of slots) await r.zadd(k, Date.now(), id);
    await db.collection('graphs').insertOne({
      graphId: id,
      name: id,
      userId,
      tier: 4,
      nodes: [
        {
          id: 'one',
          type: 'universal',
          config: {
            steps: [
              {
                type: 'neuron',
                config: {
                  neuronId: 'model-1',
                  userPrompt: 'go',
                  outputField: 'data.response',
                  tools: ['mcp:find'],
                  toolStrategy: 'native',
                },
              },
            ],
          },
        },
        {
          id: 'two',
          type: 'universal',
          config: {
            steps: [{ type: 'tool', config: { toolName: 'measure_tool', parameters: {}, outputField: 'data.out' } }],
          },
        },
      ],
      edges: [
        { from: '__start__', to: 'one' },
        { from: 'one', to: 'two' },
        { from: 'two', to: '__end__' },
      ],
    });
  }
  async function go(id) {
    const at = performance.now();
    try {
      const neuronRegistry = {
        getModel: async () => ({ bindTools: () => ({}) }),
        getConfig: async () => ({ model: 'm', provider: 'openai' }),
        callNeuron: async () => {
          calls[id].model++;
          await wait('model', id);
          return {
            content: 'answer-' + id,
            tool_calls: [],
            usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          };
        },
      };
      const result = await run(
        Object.assign(Object.create(red), { neuronRegistry }),
        { message: 'hi' },
        {
          userId,
          graphId: id,
          runId: id,
          conversationId: id,
          messageId: 'msg-' + id,
          automationRunId: id,
          concurrencySlot: { automationId: 'a', triggerId: 't' },
          stream: false,
        },
      );
      return { status: result.status, error: result.error };
    } catch (e) {
      console.error('go error', id, e);
      return { error: e.message };
    } finally {
      calls[id].ms = Math.round(performance.now() - at);
    }
  }
  async function check(id, result) {
    const s = JSON.parse(await r.get(keys.state(id)));
    const { messages } = await db.collection('user_conversations').findOne({ conversationId: id });
    const durable = await Promise.all(
      collections.map(async (c) => (await db.collection(c).findOne({ runId: id })).status),
    );
    const usage = [];
    for (const k of await r.keys('*usage:events'))
      for (const [, fields] of await r.xrange(k, '-', '+')) if (JSON.parse(fields[1]).runId === id) usage.push(fields);
    return {
      id,
      ...result,
      ...calls[id],
      state: s?.status,
      tokens: s?.usage?.totalTokens,
      usage: usage.length,
      kinds: usage.map((fields) => JSON.parse(fields[1]).kind),
      answer:
        messages.length === 1 && messages[0].id === 'msg-' + id && messages[0].content === 'answer-' + id
          ? 'ok'
          : messages.map((m) => [m.id, m.content]),
      durable,
      lock: await r.exists(keys.lock(id)),
      slots: (await Promise.all(slots.map((k) => r.zscore(k, id)))).filter(Boolean).length,
    };
  }
  // Current and total MongoDB connections, then total and current Redis clients.
  const connections = async () => [
    (await db.admin().serverStatus()).connections.current,
    (await db.admin().serverStatus()).connections.totalCreated,
    Number((await r.info('stats')).match(/total_connections_received:(\d+)/)[1]),
    Number((await r.info('clients')).match(/connected_clients:(\d+)/)[1]),
  ];
  for (let i = 0; i < Number(process.env.WARM || 3); i++) {
    const id = 'warm-' + ++seq;
    await seed(id);
    const result = await go(id);
    emit({ ...(await check(id, result)), connections: await connections() });
  }
  for (const service of (process.env.SERVICES || 'mongo redis').split(' ').filter((x) => x !== 'none'))
    for (const mode of (process.env.MODES || 'restart pause').split(' '))
      for (const seconds of (process.env.SECONDS_LIST || '5 20 45').split(' ').map(Number)) {
        const ids = { start: 'start-' + ++seq, model: 'model-' + seq, tool: 'tool-' + seq, answer: 'answer-' + seq };
        gate = { service, ids, reached: new Set(), open: Promise.withResolvers() };
        for (const id of Object.values(ids)) await seed(id);
        const results = Object.values(ids).slice(1).map(go);
        for (let t = 0; t < 4500 && gate.reached.size < 3; t++) await sleep(20);
        if (gate.reached.size !== 3) throw Error('barrier ' + [...gate.reached]);
        if (process.env.FLUSH) await db.admin().command({ fsync: 1 });
        const child = servers[service],
          down = Date.now();
        console.log('INJECT', service, mode, seconds, down);
        if (mode === 'pause') child.kill('SIGSTOP');
        else {
          child.kill('SIGKILL');
          await once(child, 'exit');
        }
        await sleep(100);
        results.unshift(go(ids.start));
        gate.open.resolve();
        if (process.env.STOP) {
          await sleep(150);
          const registry = require('../../dist/lib/run/RunControlRegistry').runControlRegistry;
          const stop = performance.now();
          if (process.env.STOP === 'shutdown') {
            red.nodeId = 'probe';
            red.orphanReaper = new (require('../../dist/lib/run/orphan-reaper').OrphanReaper)({
              redis: r,
              getDb: async () => db,
            });
            red.shutdown().then(
              () => emit({ shutdown: performance.now() - stop }),
              (e) => emit({ shutdownError: e.message }),
            );
          } else {
            for (const id of Object.values(ids)) if (registry.get(id)) registry.cancel(id, 'probe');
          }
          await sleep(400);
          emit({ during: service, stop: process.env.STOP, registered: registry.runIds(), calls });
        }
        await sleep(seconds * 1000);
        if (mode === 'pause') child.kill('SIGCONT');
        else await start(service);
        const outage = Date.now() - down;
        if (process.env.STOP === 'shutdown') return;
        const done = await Promise.all(results);
        await sleep(300);
        for (const [i, phase] of Object.keys(ids).entries())
          emit({ service, mode, seconds, outage, phase, ...(await check(ids[phase], done[i])) });
      }
}
main().finally(async () => {
  await Promise.all(Object.values(servers).map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGCONT');
    child.kill('SIGTERM');
    await once(child, 'exit');
  }));
  fs.rmSync(root, { recursive: true });
}).then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
process.on('SIGTERM', () => process.exit(143));
process.on('SIGINT', () => process.exit(130));
process.on('exit', () => {
  for (const s of Object.values(servers)) {
    s.kill('SIGCONT');
    s.kill('SIGTERM');
  }
});
