// Manual, Linux, Node 24. Needs mongod and redis-server on PATH; run after `npm run build`.
//
//   node tests/run/outage.cjs
//
// Two (or more) builds of the engine go through the SAME incident: one MongoDB,
// one Redis, one engine process per build. BUILDS="beta=/path/to/beta/dist now=dist".
//
//   SERVICES="mongo redis"  MODES="inflight restart stop pause"  SECONDS_LIST="3 20 45"
//     pause     SIGSTOP, later SIGCONT
//     restart   SIGKILL; the runs are released in the same tick
//     inflight  SIGSTOP, release the runs, SIGKILL once their commands are on the wire
//     stop      SIGTERM (an orderly restart); the runs are released in the same tick
//     healthy   nothing happens to the server (for STOP=)
//   PHASES="start model tool finish answer" (what a run is about to do at the incident)
//   STOP=cancel | shutdown, GRACE=<s> to SIGKILL the engine that long after shutdown()
//   STREAM=1 streaming runs, PRESET=1 connect mongoose with the build's runMongoOptions,
//   WARM=<n> healthy runs first, SERVICES=none for healthy runs only,
//   DELAY=<ms> added to each answer the engines get from a server.
//   REMOTE=1 cancel over Redis once the server is back (runs wait in the model)
//   HUB=1 how long callers in a process without runs wait for a server that is gone.
//
// Nothing is switched off (log sink and archive queue are on) and nothing waits
// before a check: a run is judged the moment run() has returned and the server
// is back. `later` in the output is a second look 5 s after a failed first one.
process.env.GOOGLE_API_KEY = process.env.OPENAI_API_KEY = 'local'; // no call leaves this machine
const fs = require('node:fs'),
  path = require('node:path'),
  net = require('node:net');
const { spawn, fork } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const list = (name, fallback) => (process.env[name] || fallback).split(' ').filter(Boolean);
const PORTS = { mongo: Number(process.env.MONGO_PORT || 28127), redis: Number(process.env.REDIS_PORT || 6812) };
process.env.MONGODB_URI = `mongodb://127.0.0.1:${PORTS.mongo}/probe`;
process.env.REDIS_URL = `redis://127.0.0.1:${PORTS.redis}`;
const DELAY = Number(process.env.DELAY || 0);
if (DELAY && process.env.DIST) {
  process.env.MONGODB_URI = `mongodb://127.0.0.1:${PORTS.mongo + 1}/probe`;
  process.env.REDIS_URL = `redis://127.0.0.1:${PORTS.redis + 1}`;
}

// ------------------------------------------------------- one build, as in the hub
async function hub() {
  const dist = process.env.DIST;
  const { Red, getDatabase } = require(dist);
  const { MemoryManager } = require(dist + '/lib/memory/memory');
  const redisUrl = 'redis://127.0.0.1:1';
  const databaseUrl = 'mongodb://127.0.0.1:1/probe'; // nobody listens
  const red = new Red({ redisUrl, databaseUrl });
  const calls = {
    'getDatabase().connect()': () => getDatabase(databaseUrl).connect(),
    'new MemoryManager().getMetadata()': () => new MemoryManager(redisUrl).getMetadata('c'),
    'red.memory.getMetadata()': () => red.memory.getMetadata('c'),
    'red.redis.get()': () => red.redis.get('k'),
  };
  const waited = {};
  await Promise.all(Object.entries(calls).map(async ([name, call]) => {
    const at = Date.now();
    await call().catch(() => {});
    waited[name] = Date.now() - at;
  }));
  process.send({ waited }, () => process.exit());
}

// ------------------------------------------------------------------ one build
async function engine() {
  const dist = process.env.DIST;
  const mongoose = require('mongoose');
  const { Red, run, runMongoOptions } = require(dist);
  const { RunKeys: keys } = require(dist + '/lib/run/types');
  const { runControlRegistry: registry } = require(dist + '/lib/run/RunControlRegistry');
  const { ConversationPublisher } = require(dist + '/lib/conversation/conversation-publisher');
  await mongoose.connect(process.env.MONGODB_URI, process.env.PRESET ? runMongoOptions : {});
  const red = new Red({ redisUrl: process.env.REDIS_URL, databaseUrl: process.env.MONGODB_URI });
  await red.load('probe-' + process.env.BUILD);
  const held = new Map(); // runId -> phase it waits in
  const calls = {};
  let open = Promise.withResolvers();
  const wait = async (phase, id) => {
    if (held.get(id) !== phase) return;
    held.delete(id);
    process.send({ reached: id });
    await open.promise;
  };
  const persist = ConversationPublisher.prototype.persistMessage;
  ConversationPublisher.prototype.persistMessage = async function (p) {
    if (p.graphRun) await wait('answer', p.metadata.runId);
    return persist.call(this, p);
  };
  const set = red.redis.set.bind(red.redis);
  red.redis.set = async (key, value, ...rest) => {
    const id = [...held.keys()].find((k) => keys.state(k) === key);
    if (id && JSON.parse(value).status === 'completed') await wait('finish', id);
    return set(key, value, ...rest);
  };
  require(dist + '/lib/tools/native-registry').getNativeRegistry().register('measure_tool', {
    description: 'test',
    inputSchema: { type: 'object', properties: {} },
    server: 'test',
    handler: async (_, { runId }) => {
      calls[runId].tool++;
      await wait('tool', runId);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  });
  async function go({ id, userId, stream }) {
    calls[id] = { model: 0, tool: 0 };
    const neuronRegistry = {
      getModel: async () => ({ bindTools: () => ({}) }),
      getConfig: async () => ({ model: 'm', provider: 'openai' }),
      callNeuron: async () => {
        calls[id].model++;
        calls[id].tier = registry.get(id)?.identity?.accountTier;
        await wait('model', id);
        return {
          content: 'answer-' + id,
          tool_calls: [],
          usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        };
      },
    };
    let result;
    const at = Date.now();
    try {
      result = await run(Object.assign(Object.create(red), { neuronRegistry }), { message: 'hi' }, {
        userId,
        graphId: id,
        runId: id,
        conversationId: id,
        messageId: 'msg-' + id,
        automationRunId: id,
        concurrencySlot: { automationId: 'a', triggerId: 't' },
        stream: !!stream,
      });
      if (result.completion) result = await result.completion;
    } catch (e) {
      result = { status: 'threw', error: e.message };
    }
    process.send({ done: id, status: result.status, error: result.error, at: Date.now(), ms: Date.now() - at, ...calls[id] });
  }
  process.on('message', async (m) => {
    if (m.run) {
      if (m.hold) held.set(m.run.id, m.hold);
      void go(m.run);
    }
    if (m.open) {
      open.resolve();
      open = Promise.withResolvers();
    }
    if (m.count) process.send({ wire: red.redis.commandQueue.length });
    if (m.cancel) for (const id of registry.runIds()) registry.cancel(id, 'probe');
    if (m.shutdown) {
      const at = Date.now();
      const error = await red.shutdown().then(() => undefined, (e) => e.message);
      // The worker exits as soon as shutdown() settles. Whatever has not
      // reached a server by now never will.
      process.send({ down: Date.now() - at, error }, () => process.kill(process.pid, 'SIGKILL'));
    }
  });
  process.send({ ready: true });
}

// ------------------------------------------------------------------- the lab
let root;
const servers = {};
async function start(name) {
  const mongo = name === 'mongo',
    port = PORTS[name];
  const probe = net.createServer().listen(port, '127.0.0.1');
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
        : ['--bind', '127.0.0.1', '--appendonly', 'yes', '--appendfsync', 'always', '--dir', root]),
    ],
    { stdio: ['ignore', fs.openSync(path.join(root, name + '.log'), 'a'), 'inherit'] },
  ));
  while (child.exitCode === null) {
    const s = net.connect(port, '127.0.0.1');
    const ok = await once(s, 'connect').then(() => true, () => false);
    s.destroy();
    if (ok) return;
    await sleep(20);
  }
  throw Error(name + ' failed to start in ' + root);
}

async function lab() {
  root = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'probe-'));
  const Redis = require('ioredis');
  const { MongoClient, ObjectId } = require('mongodb');
  const keys = { state: (id) => `run:${id}` };
  await start('mongo');
  await start('redis');
  if (DELAY)
    for (const port of Object.values(PORTS))
      net.createServer((a) => {
        const b = net.connect(port, '127.0.0.1');
        a.setNoDelay().on('error', () => b.destroy()).on('close', () => b.destroy()).pipe(b.setNoDelay());
        b.on('error', () => a.destroy()).on('close', () => a.destroy());
        b.on('data', (d) => setTimeout(() => a.writable && a.write(d), DELAY));
      }).listen(port + 1, '127.0.0.1');
  const client = new MongoClient(process.env.MONGODB_URI);
  const db = client.db();
  const userId = new ObjectId();
  await db.collection('users').insertOne({ _id: userId, accountLevel: 1 });
  const collections = ['runEvents', 'generations', 'automationruns'];
  const builds = list('BUILDS', `now=${path.join(__dirname, '../../dist')}`).map((b) => {
    const [name, dist] = b.split('=');
    return { name, dist: path.resolve(dist) };
  });
  Object.assign(keys, require(builds.at(-1).dist + '/lib/run/types').RunKeys);
  const slots = [keys.automationConcurrencyTotal('a'), keys.automationConcurrencyTrigger('a', 't')];
  const phases = list('PHASES', 'start model tool finish answer');
  const rows = [];

  async function boot(build) {
    const log = fs.openSync(path.join(process.env.LOG_DIR || root, build.name + '.engine.log'), 'a');
    const p = (build.p = fork(__filename, {
      env: { ...process.env, DIST: build.dist, BUILD: build.name },
      stdio: ['ignore', log, log, 'ipc'],
    }));
    build.runs = {};
    build.reached = new Set();
    p.on('message', (m) => {
      if (m.reached) build.reached.add(m.reached);
      if (m.done) build.runs[m.done] = m;
      if ('wire' in m) build.wire = m.wire;
      if ('down' in m) build.down = m;
    });
    const [m] = await once(p, 'message');
    if (!m.ready) throw Error('engine ' + build.name);
  }
  if (process.env.HUB) {
    const waited = await Promise.all(builds.map(async (b) => {
      const p = fork(__filename, { env: { ...process.env, DIST: b.dist }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      return (await once(p, 'message'))[0].waited;
    }));
    console.log(`| waits for a server that is gone | ${builds.map((b) => b.name).join(' | ')} |\n|---|${builds.map(() => '---|').join('')}`);
    for (const name of Object.keys(waited[0])) console.log(`| ${name} | ${waited.map((w) => (w[name] / 1000).toFixed(1) + ' s').join(' | ')} |`);
    return client.close();
  }
  for (const b of builds) await boot(b);

  async function seed(id) {
    const r = new Redis(process.env.REDIS_URL);
    for (const c of collections) await db.collection(c).insertOne({ runId: id, status: 'running' });
    await db.collection('user_conversations').insertOne({ conversationId: id, messages: [] });
    for (const k of slots) await r.zadd(k, Date.now(), id);
    const step = (type, config) => ({ type: 'universal', config: { steps: [{ type, config }] } });
    await db.collection('graphs').insertOne({
      graphId: id,
      name: id,
      userId: String(userId),
      tier: 4,
      nodes: [
        { id: 'one', ...step('neuron', { neuronId: 'model-1', userPrompt: 'go', outputField: 'data.response', tools: ['mcp:find'], toolStrategy: 'native' }) },
        { id: 'two', ...step('tool', { toolName: 'measure_tool', parameters: {}, outputField: 'data.out' }) },
      ],
      edges: [
        { from: '__start__', to: 'one' },
        { from: 'one', to: 'two' },
        { from: 'two', to: '__end__' },
      ],
    });
    r.disconnect();
  }

  // What both databases say about a run, and what is wrong with it.
  async function look(id, expected) {
    const r = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
    try {
      const s = JSON.parse(await r.get(keys.state(id)));
      const { messages } = await db.collection('user_conversations').findOne({ conversationId: id });
      const durable = await Promise.all(collections.map(async (c) => (await db.collection(c).findOne({ runId: id })).status));
      let usage = 0;
      for (const k of await r.keys('*usage:events'))
        for (const [, f] of await r.xrange(k, '-', '+')) if (JSON.parse(f[1]).runId === id) usage++;
      const events = (await r.lrange(keys.events(id), 0, -1)).map((e) => JSON.parse(e).type);
      const answer =
        messages.length === 1 && messages[0].id.startsWith('msg-' + id) && messages[0].content === 'answer-' + id
          ? 'ok'
          : messages.length ? messages.map((m) => m.content || '(empty)').join('|') : 'none';
      const seen = {
        state: s?.status ?? 'none',
        durable: [...new Set(durable)].join('/'),
        answer,
        usage,
        end: events.filter((t) => /^run_(complete|error|interrupted)$/.test(t)).join('/'),
        lock: await r.exists(keys.lock(id)),
        slots: (await Promise.all(slots.map((k) => r.zscore(k, id)))).filter(Boolean).length,
      };
      const flaws = [];
      const stopped = expected === 'stopped';
      const completed = seen.state === 'completed';
      if (stopped ? !['completed', 'interrupted'].includes(seen.state) : !completed) flaws.push('state ' + seen.state);
      if (seen.durable !== seen.state) flaws.push('mongo ' + seen.durable);
      if ((completed || !stopped) && answer !== 'ok') flaws.push('answer ' + answer);
      if (!stopped && usage !== 4) flaws.push('usage ' + usage);
      if (!stopped && seen.end !== 'run_complete') flaws.push('events ' + (seen.end || 'none'));
      if (seen.lock) flaws.push('lock');
      if (seen.slots) flaws.push('slots ' + seen.slots);
      return { ...seen, flaws };
    } finally {
      r.disconnect();
    }
  }
  const record = (row) => {
    rows.push(row);
    console.log('RESULT', JSON.stringify(row));
  };

  let seq = 0;
  for (const b of builds) {
    const ms = [];
    let bad = 0;
    for (let i = 0; i < Number(process.env.WARM || 3); i++) {
      const id = `${b.name}-warm-${++seq}`;
      await seed(id);
      b.p.send({ run: { id, userId: String(userId), stream: process.env.STREAM } });
      while (!b.runs[id]) await sleep(2);
      const { flaws } = await look(id);
      ms.push(b.runs[id].ms);
      if (flaws.length || b.runs[id].status !== 'completed') bad++, console.log('WARM', id, b.runs[id], flaws);
    }
    ms.sort((x, y) => x - y);
    const r = new Redis(process.env.REDIS_URL);
    const clients = Number((await r.info('clients')).match(/connected_clients:(\d+)/)[1]);
    r.disconnect();
    record({ healthy: b.name, runs: ms.length, bad, p50: ms[ms.length >> 1], p95: ms[Math.floor(ms.length * 0.95)], clients });
  }

  for (const service of list('SERVICES', 'mongo redis').filter((s) => s !== 'none'))
    for (const mode of list('MODES', 'inflight pause'))
      for (const seconds of list('SECONDS_LIST', '3 20 45').map(Number)) {
        const n = ++seq;
        const name = (b, phase) => `${b.name}-${phase}-${n}`;
        for (const b of builds) {
          if (b.p.exitCode !== null || b.p.signalCode !== null) await boot(b);
          b.down = b.wire = undefined;
          for (const phase of phases) {
            await seed(name(b, phase));
            if (phase !== 'start') b.p.send({ run: { id: name(b, phase), userId: String(userId), stream: process.env.STREAM }, hold: phase });
          }
        }
        for (const b of builds)
          for (const phase of phases.filter((p) => p !== 'start'))
            for (let t = 0; !b.reached.has(name(b, phase)); t++) {
              if (t > 3000) throw Error('never reached ' + name(b, phase));
              await sleep(10);
            }
        await db.admin().command({ fsync: 1 }); // the fixtures must survive a SIGKILL
        const child = servers[service];
        const alive = mode === 'pause' || mode === 'healthy';
        const exited = alive ? null : once(child, 'exit');
        const release = () => {
          for (const b of builds) {
            if (!process.env.REMOTE) b.p.send({ open: true });
            if (phases.includes('start')) b.p.send({ run: { id: name(b, 'start'), userId: String(userId), stream: process.env.STREAM }, hold: process.env.REMOTE && 'model' });
          }
        };
        const down = Date.now();
        child.kill({ healthy: 0, pause: 'SIGSTOP', inflight: 'SIGSTOP', restart: 'SIGKILL', stop: 'SIGTERM' }[mode]);
        release();
        if (mode === 'inflight') {
          await sleep(60);
          for (const b of builds) b.p.send({ count: true });
          while (builds.some((b) => b.wire === undefined)) await sleep(1);
          child.kill('SIGKILL');
        }
        await exited;
        let stopAt;
        if (process.env.STOP) {
          await sleep(Math.max(0, down + 200 - Date.now()));
          stopAt = Date.now();
          for (const b of builds) b.p.send({ [process.env.STOP]: true });
          if (process.env.GRACE)
            for (const { p } of builds) setTimeout(() => p.kill('SIGKILL'), Number(process.env.GRACE) * 1000).unref();
        }
        await sleep(Math.max(0, down + seconds * 1000 - Date.now()));
        if (alive) child.kill('SIGCONT');
        else await start(service);
        const up = Date.now();
        if (process.env.REMOTE) {
          const sub = new Redis(process.env.REDIS_URL);
          const pub = new Redis(process.env.REDIS_URL);
          const ids = builds.flatMap((b) => phases.map((phase) => ({ b, phase, id: name(b, phase) })));
          for (const { b, id } of ids) for (let t = 0; t < 600 && !b.reached.has(id); t++) await sleep(100);
          const acks = {};
          sub.on('message', (channel) => (acks[channel] = Date.now()));
          await sub.subscribe(...ids.map(({ id }) => keys.interruptAck(id)));
          const at = Date.now();
          for (const { id } of ids) await pub.publish(keys.interrupt(id), JSON.stringify({ reason: 'probe' }));
          await sleep(5000);
          for (const { b, phase, id } of ids) {
            const { flaws } = await look(id, 'stopped');
            const ack = acks[keys.interruptAck(id)];
            if (!ack) flaws.push('no ACK');
            if (!b.runs[id]) flaws.push('still running');
            record({ case: `${service} ${mode} ${seconds}s, then remote cancel`, phase, build: b.name, run: b.runs[id]?.status ?? 'hung', stopMs: b.runs[id] && b.runs[id].at - at, state: 'interrupted', flaws });
            b.p.send({ open: true });
          }
          sub.disconnect();
          pub.disconnect();
          continue;
        }
        const gone = (b) => b.p.exitCode !== null || b.p.signalCode !== null;
        await Promise.all(
          builds.flatMap((b) =>
            phases.map(async (phase) => {
              const id = name(b, phase);
              const over = () => (process.env.STOP === 'shutdown' ? gone(b) : b.runs[id]);
              while (!over() && Date.now() < up + Number(process.env.HUNG || 180) * 1000) await sleep(5);
              const run = b.runs[id];
              const expected = process.env.STOP ? 'stopped' : undefined;
              const first = await look(id, expected);
              if (run?.tier > 1) first.flaws.push('account tier 1 ran as ' + run.tier);
              const bad = first.flaws.length || (!expected && run?.status !== 'completed');
              const later = bad ? (await sleep(5000), [...(await look(id, expected)).flaws, ...first.flaws.filter((f) => f.startsWith('account'))]) : undefined;
              record({
                case: `${service} ${mode} ${seconds}s`,
                phase,
                build: b.name,
                run: run ? run.status : over() ? 'gone' : 'hung',
                error: run?.error,
                // seconds between the server's return and run()'s return; for a stop, ms since the stop
                ...(process.env.STOP === 'cancel' ? { stopMs: run && run.at - stopAt } : { after: run && (run.at - up) / 1000 }),
                ...(process.env.STOP === 'shutdown' ? { shutdownMs: b.down?.down, shutdownError: b.down?.error } : {}),
                wire: b.wire,
                ...first,
                later: later && (later.length ? later : 'ok'),
              });
            }),
          ),
        );
      }

  // One line per incident and phase, one column per build.
  const cell = (r) => {
    const time = r.stopMs !== undefined ? `${r.stopMs} ms` : r.shutdownMs !== undefined ? `${r.shutdownMs} ms` : r.after !== undefined ? `${r.after > 0 ? '+' : ''}${r.after.toFixed(1)} s` : '';
    const flaws = [...(r.shutdownError ? ['rejects: ' + r.shutdownError] : []), ...r.flaws];
    const healed = r.later === 'ok' ? ' (ok 5 s later)' : '';
    return `${flaws.length || (!process.env.STOP && !process.env.REMOTE && r.run !== 'completed') ? `**${r.run}**: ${flaws.join(', ')}${healed}` : r.run === 'completed' ? 'ok' : `ok (${r.state})`} ${time}`;
  };
  const cases = Map.groupBy(rows.filter((r) => r.case), (r) => `${r.case} | ${r.phase}`);
  console.log(`\n| case | phase | ${builds.map((b) => b.name).join(' | ')} |\n|---|---|${builds.map(() => '---|').join('')}`);
  for (const [k, rs] of cases) console.log(`| ${k} | ${builds.map((b) => cell(rs.find((r) => r.build === b.name))).join(' | ')} |`);
  for (const b of builds) b.p.kill('SIGKILL');
  await client.close();
}

if (process.env.DIST) {
  process.on('disconnect', () => process.exit());
  void (process.env.HUB ? hub() : engine());
} else {
  const stopAll = () => {
    for (const s of Object.values(servers)) {
      s.kill('SIGCONT');
      s.kill('SIGKILL');
    }
  };
  process.on('exit', () => {
    stopAll();
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  process.on('SIGTERM', () => process.exit(143));
  process.on('SIGINT', () => process.exit(130));
  lab().then(
    () => process.exit(0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
