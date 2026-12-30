/**
 * What a build sees around it: hub, database, Redis, SSH, queues. Everything
 * answers, nothing is real, and every request that leaves the engine is noted in
 * `sent`, with the account it was made for. Two builds that behave alike send
 * the same and answer the same.
 */
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { loadEngine, memoryRedis, replacePackage } from '../run/_real-run';

const nodeRequire = createRequire(import.meta.url);
const NOW = '2026-12-01T00:00:00.000Z';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** Documents of the account `acts`, which is whom a context works for. */
const documents = (acts: string): Record<string, any[]> => {
  const mine = { userId: acts, participants: [{ userId: acts, role: 'owner' }], createdAt: NOW, updatedAt: NOW };
  return {
    environments: [
      { ...mine, environmentId: 'env-ssh', name: 'box', kind: 'self-hosted', host: 'box.test', port: 22, user: 'me', secretRef: 'SSH_KEY', workingDir: '/workspace' },
      { ...mine, environmentId: 'env-desk', name: 'desk', kind: 'desktop-agent', installId: 'install-desk' },
      { ...mine, environmentId: 'env-web', name: 'web', kind: 'browser', installId: 'install-web' },
      { ...mine, environmentId: 'env-dev', name: 'stick', kind: 'device', installId: 'install-dev' },
      { ...mine, environmentId: 'ws_env', name: 'ws', kind: 'self-hosted', host: 'ws.test', port: 22, user: 'me', secretRef: 'SSH_KEY' },
    ],
    agentWorkspaces: [{ ...mine, workspaceId: 'ws_1', environmentId: 'ws_env', name: 'github.com/acme/app@beta', status: 'ready', activeCheckouts: [],
      config: { gitRepoUrl: 'https://github.com/acme/app.git', gitBranch: 'beta' } }],
    user_conversations: [{ ...mine, conversationId: 'conv-1', title: 'T', messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: NOW }] }],
    graphs: [{ ...mine, graphId: 'graph-1', name: 'G', nodes: [], edges: [] }],
    generations: [{ ...mine, generationId: 'run-old', runId: 'run-old', graphId: 'graph-1', status: 'completed', startedAt: NOW }],
    runEvents: [], messages: [], automationruns: [],
  };
};

const matches = (doc: any, query: any): boolean => Object.entries(query ?? {}).every(([key, want]: [string, any]) => {
  if (key === '$or') return want.some((q: any) => matches(doc, q));
  if (key === '$and') return want.every((q: any) => matches(doc, q));
  const have = key.split('.').reduce((v: any, k) => (Array.isArray(v) ? v.map((x) => x?.[k]) : v?.[k]), doc);
  if (want && typeof want === 'object' && !(want instanceof Date)) {
    if ('$in' in want) return want.$in.includes(have);
    if ('$ne' in want) return have !== want.$ne;
    if ('$exists' in want) return (have !== undefined) === want.$exists;
    if ('$regex' in want) return new RegExp(want.$regex, want.$options).test(String(have));
    if ('$elemMatch' in want) return [have].flat().some((x) => matches(x, want.$elemMatch));
    return true;
  }
  return Array.isArray(have) ? have.includes(want) : have === want;
});

/** The hub's answer has a field for whatever a tool looks for. */
const hubAnswer = {
  ok: true, success: true, id: 'id-1', exists: true, value: { a: 1, list: [1, 2] }, version: 3, status: 'completed', total: 1, count: 1, name: 'N',
  graphId: 'graph-1', nodeId: 'node-1', runId: 'run-9', streamId: 'stream-1', sessionId: 'session-9', automationId: 'auto-1', documentId: 'doc-1', libraryId: 'lib-1',
  conversationId: 'conv-1', threadConversationId: 'conv-2', messageId: 'm9', environmentId: 'vd_1', expiresAt: NOW, title: 'T', url: 'https://hub.test/f/1', fileId: 'f1', text: 'heard', transcript: 'heard',
  graph: { graphId: 'graph-1', name: 'G', nodes: [], edges: [] }, node: { nodeId: 'node-1' }, neuron: { neuronId: 'neuron-1' }, stream: { streamId: 'stream-1' },
  session: { sessionId: 'session-9', status: 'active' }, automation: { automationId: 'auto-1', graphId: 'graph-1' }, library: { libraryId: 'lib-1' }, document: { documentId: 'doc-1', status: 'ready' },
  conversation: { conversationId: 'conv-1', messages: [] }, record: { recordId: 'rec-1', data: { a: 1 } }, run: { runId: 'run-9', status: 'completed' },
  streams: [{ streamId: 'stream-1', sessions: [{ sessionId: 'session-9' }] }], graphs: [{ graphId: 'graph-1', name: 'G' }], nodes: [{ nodeId: 'node-1' }], automations: [{ automationId: 'auto-1' }], libraries: [{ libraryId: 'lib-1', name: 'L' }], documents: [{ documentId: 'doc-1' }],
  conversations: [{ conversationId: 'conv-1' }], messages: [{ id: 'm1', role: 'user', content: 'hi' }], sessions: [], namespaces: [{ namespace: 'ns-1' }], values: [{ key: 'k-1', value: 1 }], records: [], results: [], events: [], logs: [], threads: [], participants: [], runs: [], tools: [],
  visibleEnvironmentIds: ['env-ssh', 'env-desk', 'env-web', 'env-dev'], data: { ok: true, id: 'id-1' }, result: { ok: true }, audio: 'AAAA', audioBase64: 'AAAA', content: 'page text',
};

/**
 * A clock that stands at the same moment in every case, and dice that always
 * fall the same way. After 20 seconds the clock runs, so nothing waits forever.
 */
const RealDate = Date;
let began = RealDate.now(), seed = 1;
class StillDate extends RealDate {
  constructor(...args: any[]) { super(...((args.length ? args : [StillDate.now()]) as [number])); }
  static now() { return RealDate.parse(NOW) + Math.max(0, RealDate.now() - began - 20_000); }
}
Object.defineProperty(StillDate, 'name', { value: 'Date' }); // schemas ask for it by name
const startOver = () => { began = RealDate.now(); seed = 1; };

export function openWorld(dist: string) {
  process.env.TZ = 'UTC';
  globalThis.Date = StillDate as any;
  Math.random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  let sent: any[] = [];
  let docs = documents('u-1');
  const note = (...entry: unknown[]) => { sent.push(entry); };

  // ── Redis ────────────────────────────────────────────────────────────────
  let store = new Map<string, any>();
  const listeners = new Set<any>();
  class Client extends EventEmitter {
    status = 'ready'; channels: string[] = [];
    constructor(..._args: unknown[]) {
      super();
      return new Proxy(this, { get: (me: any, name) => (name in me || typeof name === 'symbol' || name === 'then' ? me[name] : async (...a: unknown[]) => { note('redis', name, ...a); return null; }) });
    }
    async get(k: string) { note('redis', 'get', k); return store.get(k) ?? null; }
    async set(k: string, v: unknown, ...o: unknown[]) { note('redis', 'set', k, v, ...o); store.set(k, v); return 'OK'; }
    async exists(k: string) { note('redis', 'exists', k); return 1; }
    async scan(_c: string, _m: string, pattern: string) { note('redis', 'scan', pattern); return ['0', ['desk', 'web', 'dev'].map((i) => pattern.replace('*', 'install-' + i))]; }
    incr() { return 1; }
    async expire(..._args: unknown[]) { return 1; }
    async hget(k: string, f: string) { note('redis', 'hget', k, f); return JSON.stringify({ jobId: f, command: 'x', status: 'running', pid: 4242, startedAt: NOW }); }
    async hgetall() { return {}; }
    async llen() { return 1; }
    async sadd(..._args: unknown[]) { return 1; }
    async smembers() { return []; }
    async lrange(key: string, from: number, to: number) { return (store.get(key) ?? []).slice(from, to < 0 ? undefined : to + 1); }
    async rpush(key: string, ...values: string[]) {
      note('redis', 'rpush', key, ...values);
      const list = store.get(key) ?? [];
      store.set(key, list);
      return list.push(...values);
    }
    async ltrim(key: string, from: number, to: number) { store.set(key, await this.lrange(key, from, to)); return 'OK'; }
    async keys() { return []; }
    async subscribe(...names: string[]) { this.channels.push(...names); listeners.add(this); return names.length; }
    async unsubscribe() { listeners.delete(this); return 0; }
    async quit() { listeners.delete(this); return 'OK'; }
    disconnect() { listeners.delete(this); }
    async publish(channel: string, raw: string) {
      const message = JSON.parse(raw);
      note('redis', 'publish', channel, message);
      // A connected computer, browser or device answers at once.
      if (channel.startsWith('desktop:cmd:')) {
        const reply = JSON.stringify({ kind: message.kind + '_result', id: message.id, ok: true, image: { base64: PNG, mimeType: 'image/png', width: 100, height: 100 }, text: 'found', stdout: 'out',
          result: { install: { state: 'failed', err: 'x' }, running: { name: 'base', slot: 1 }, ok: true, exitCode: 0, stdout: 'out', stderr: '', text: 'found', tabs: [] }, matches: [{ text: 'found', x: 5, y: 5, w: 10, h: 10, cx: 10, cy: 10, score: 1, bounds: { x: 5, y: 5, w: 10, h: 10 } }],
          displays: [{ id: 0, width: 100, height: 100, primary: true }], windows: [], settings: {}, data: {} });
        for (const l of listeners) for (const c of l.channels) if (c === 'desktop:reply:' + message.id) setImmediate(() => l.emit('message', c, reply));
      }
      return 1;
    }
    pipeline() { const pipe: any = new Proxy({}, { get: (_t, n) => (n === 'then' ? undefined : n === 'exec' ? async () => [] : (...a: unknown[]) => { note('redis', n, ...a); return pipe; }) }); return pipe; }
    multi() { return this.pipeline(); }
    // The recorder observes commands inside EVAL too. The message script
    // scans the hot list (even on an index hit) before appending and trimming.
    async eval(script: string, n: number, key: string, ids: string, ...args: string[]) {
      if (n === 2 && script.includes("redis.call('publish'")) {
        if (store.has(ids)) return 0;
        const [, raw, ttl, channel] = args;
        await this.publish(channel, raw);
        await this.rpush(key, raw);
        await this.expire(key, ttl);
        store.set(ids, '1');
        return 1;
      }
      if (n === 2 && script.includes("redis.call('incr'")) {
        if (store.has(ids)) return store.get(ids);
        const seq = this.incr();
        store.set(ids, seq);
        return seq;
      }
      if (n === 2 && script.includes("redis.call('lrange'")) {
        const [id, raw, ttl, limit] = args;
        await this.sadd(ids, id);
        await this.expire(ids, ttl);
        const messages = await this.lrange(key, 0, -1);
        if (messages.some((entry: string) => JSON.parse(entry).id === id)) return 0;
        await this.rpush(key, raw);
        await this.ltrim(key, -Number(limit), -1);
      }
      return 1;
    }
    duplicate() { return new Client(); }
  }
  replacePackage('ioredis', { default: Client, Redis: Client }, Client);

  // ── Queues, SSH, secrets, mail ───────────────────────────────────────────
  replacePackage('bullmq', { Queue: class { constructor(public name: string) {} on() {} async close() {} async add(job: string, data: any) { note('queue', this.name, job, /archive/.test(this.name) ? { ...data, event: data?.event?.type } : data); return { id: 'job-1', getState: async () => 'completed', returnvalue: { merged: true }, isCompleted: async () => true, isFailed: async () => false }; } } });
  class Ssh extends EventEmitter {
    connect(c: any) { note('ssh', 'connect', c.host, c.username, String(c.privateKey ?? c.password ?? '')); setImmediate(() => this.emit('ready')); return this; }
    exec(command: string, ...rest: any[]) {
      note('ssh', 'exec', command);
      const stream: any = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), stdin: { write() {}, end() {} }, write() {}, end() {}, signal() {}, close() {}, setWindow() {}, resume() {}, pause() {}, destroy() {} });
      rest.at(-1)(undefined, stream);
      const out = command.includes('echo $!') || command.includes('nohup') ? '4242\n' : command.includes('realpath') ? '/workspace\0/workspace/a.txt\0file' : 'line one\n';
      setImmediate(() => { stream.emit('data', Buffer.from(out)); stream.emit('exit', 0); stream.emit('close', 0); });
      return true;
    }
    sftp(cb: any) {
      const file = Buffer.from('alpha\nbeta\n');
      const stats = { size: file.length, mtime: 1, mode: 0o100644, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      const answers: Record<string, unknown> = { stat: stats, lstat: stats, readFile: file, readdir: [{ filename: 'a.txt', longname: '-rw', attrs: stats }] };
      cb(undefined, new Proxy(new EventEmitter(), { get: (me: any, name: string) => {
        if (name in me || name === 'then') return me[name];
        if (name === 'createWriteStream') return (p: string) => { note('sftp', name, p); const w: any = new EventEmitter(); w.write = () => true; w.end = () => setImmediate(() => { w.emit('finish'); w.emit('close'); }); w.destroy = () => {}; return w; };
        return (...a: any[]) => { const done = a.pop(); if (name === 'readFile') answers.readFile = /png$/.test(a[0]) ? Buffer.from(PNG, 'base64') : file; note('sftp', name, ...a.map((x) => (Buffer.isBuffer(x) ? x.toString() : x))); if (typeof done === 'function') setImmediate(() => done(undefined, answers[name])); };
      } }));
    }
    end() { this.emit('close'); return this; }
    destroy() {}
    setNoDelay() {}
  }
  replacePackage('ssh2', { Client: Ssh });
  replacePackage('@redbtn/redsecrets', { repository: { resolve: async (_db: unknown, input: any) => {
    note('secrets', input);
    return Object.fromEntries((input.names ?? [input.name]).map((n: string) => [n, `${n} of ${input.userId}`]));
  } } });
  replacePackage('nodemailer', { default: { createTransport: () => ({ sendMail: async (mail: unknown) => { note('mail', mail); return { messageId: 'mail-1', accepted: [] }; }, close() {} }) }, createTransport: () => ({ sendMail: async (mail: unknown) => { note('mail', mail); return { messageId: 'mail-1', accepted: [] }; }, close() {} }) });

  // ── Database ─────────────────────────────────────────────────────────────
  const mongoose = nodeRequire('mongoose');
  mongoose.set('bufferCommands', false);
  const collection = (name: string) => {
    const find = (q: any) => (docs[name] ?? []).filter((d) => matches(d, q)).map((d) => structuredClone(d));
    const cursor = (q: any) => { const c: any = { toArray: async () => find(q), next: async () => find(q)[0] ?? null, async *[Symbol.asyncIterator]() { yield* find(q); } }; for (const m of ['sort', 'limit', 'skip', 'project', 'maxTimeMS', 'hint']) c[m] = () => c; return c; };
    return new Proxy({}, { get: (_t, op: string) => op === 'then' ? undefined : (q: any, ...rest: any[]) => {
      note('db', name, op, q, ...rest);
      if (op === 'find') return cursor(q);
      if (op === 'aggregate') return { toArray: async () => [] };
      if (op === 'findOne') return Promise.resolve(find(q)[0] ?? null);
      if (op === 'findOneAndUpdate') return Promise.resolve(find(q)[0] ?? null);
      return Promise.resolve({ acknowledged: true, matchedCount: 1, modifiedCount: 1, deletedCount: 1, insertedId: 'new-1' });
    } });
  };
  const db = { databaseName: 'redbtn', collection };
  for (const [key, value] of Object.entries({ db, readyState: 1, useDb: () => ({ collection }) })) Object.defineProperty(mongoose.connection, key, { configurable: true, get: () => value });

  // ── Hub and web ──────────────────────────────────────────────────────────
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input?.url ?? input);
    const headers = Object.fromEntries([...new Headers(init.headers)].filter(([k]) => /^(authorization|x-)/.test(k) && !/nonce|signature|timestamp/.test(k)));
    let body: any = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* plain text */ } } else if (body) body = body instanceof FormData ? [...body.keys()] : `<${body.constructor?.name}>`;
    note('http', init.method ?? 'GET', url, headers, body);
    if (/example\.com\/page/.test(url)) return new Response('<html><title>T</title><body><p>Hello page</p></body></html>', { headers: { 'content-type': 'text/html' } });
    if (/\/tts|speech/.test(url)) return new Response(Buffer.from('RIFFaudio'), { headers: { 'content-type': 'audio/wav' } });
    if (/\/api\/invoke\//.test(url)) return new Response('no such function', { status: 404 });
    if (/private-desktops/.test(url)) return Response.json({ ok: true, status: 'ready', environmentId: 'vd_1', name: 'Guest', expiresAt: NOW });
    if (/agent-tasks/.test(url)) return Response.json({ ok: true, exists: true, value: { tasks: [{ taskId: 'task-1', subject: 'S', status: 'pending', createdAt: NOW, updatedAt: NOW }] } });
    return Response.json(hubAnswer);
  }) as any;

  Object.assign(process.env, { WEBAPP_URL: 'http://hub.test', INTERNAL_SERVICE_KEY: 'service-key', REDIS_URL: 'redis://nowhere', REDRUN_API_URL: 'http://redrun.test', REDRUN_API_KEY: 'rk', REDRUN_URL: 'http://redrun.test',
    TTS_URL: 'http://tts.test', STT_URL: 'http://stt.test', GOOGLE_API_KEY: 'gk', EMAIL_HOST: 'smtp.test', EMAIL_USER: 'm', EMAIL_PASS: 'p', EMAIL_FROM: 'm@example.com' });
  const engine = loadEngine(dist);
  engine.load('lib/net/ssrf-guard.js').__setSsrfLookupForTests(async () => [{ address: '203.0.113.10', family: 4 }]);

  // The run's own Redis. Usage events go to the first one a process sees, so there is one.
  const redis = memoryRedis();
  // 0.0.354 drew one value from the world's seeded generator for the
  // lock token. UUID lock owners now use a separate source of randomness.
  // Keep subsequent generated run, thread and log IDs on the same sequence.
  const set = redis.set;
  redis.set = (key: string, value: string, ...opts: string[]) => {
    if (key.startsWith('run:lock:') && opts.includes('NX') && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(value)) Math.random();
    return set(key, value, ...opts);
  };
  redis.xadd = async (...entry: any[]) => { note('usage', entry[0], JSON.parse(entry.at(-1))); return '1-0'; };

  return {
    engine, PNG, note, redis,
    /** Run `act` as `acts`, and hand back its answer with everything it sent. */
    async watch(acts: string, act: () => Promise<unknown>, hurry = false): Promise<{ answer: any; sent: any[] }> {
      docs = documents(acts);
      store = new Map();
      for (const part of [redis.kv, redis.hashes, redis.lists]) part.clear();
      redis.published.length = 0;
      startOver();
      sent = [];
      const { environmentManager } = engine.load('lib/environments/EnvironmentManager.js');
      let answer: any;
      const { setTimeout: wait } = globalThis;
      // Pauses between two looks at a slow job.
      if (hurry) globalThis.setTimeout = ((fn: any, ms: number, ...a: any[]) => wait(fn, [3000, 5000, 10_000].includes(ms) ? 1 : ms, ...a)) as any;
      try { answer = await act(); } catch (err: any) { answer = { threw: String(err?.message ?? err) }; } finally { globalThis.setTimeout = wait; }
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      const seen = sent;
      await environmentManager?.closeAll?.();
      return { answer, sent: seen };
    },
  };
}

/** Values that differ from run to run, replaced by what they are. */
export function steady(value: unknown): any {
  const names = new Map<string, string>();
  const text = (JSON.stringify(value) ?? 'null')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, (id) => names.get(id) ?? names.set(id, `<uuid${names.size + 1}>`).get(id)!)
    .replace(/\b2\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|\+00:00)/g, '<time>')
    .replace(/\b(task|cmp|job|tool|msg|art|resp|ws)_[A-Za-z0-9_-]{8,}/g, '$1_<id>')
    .replace(/([:[,])\d{13}(?=[,}\]])/g, '$10')
    .replace(/\bx\d{13}\b/g, 'x<ms>')
    .replace(/\b\d{13}(_[a-z0-9]{4,14})?\b/g, (_m, tail) => (tail ? '<ms>_<id>' : '<ms>'))
    .replace(/"(\w*(?:duration|elapsed|latency|took|hours)\w*)":[\d.e-]+/gi, '"$1":0');
  return JSON.parse(text);
}
