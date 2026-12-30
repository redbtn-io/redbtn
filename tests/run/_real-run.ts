/**
 * The real `run()`, real compiler and real nodes of a build, with Redis and the
 * checkpoint store kept in memory. Loads through Node's `require`: the compiler
 * does too, and vitest has no TypeScript loader for that. Needs `npm run build`.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIST = fileURLToPath(new URL('../../dist', import.meta.url));
const nodeRequire = createRequire(import.meta.url);

/** The commands a run needs. Values are strings, as in Redis. */
export function memoryRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const published: Array<{ channel: string; event: any }> = [];
  const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
  const redis: any = {
    kv, hashes, lists, published, status: 'ready',
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: unknown, ...opts: unknown[]) => {
      if (opts.includes('NX') && kv.has(k)) return null;
      kv.set(k, String(v));
      return 'OK';
    },
    del: async (...keys: string[]) => keys.filter((k) => [kv, hashes, lists].map((m) => m.delete(k)).some(Boolean)).length,
    incr: async (k: string) => { const n = Number(kv.get(k) ?? 0) + 1; kv.set(k, String(n)); return n; },
    expire: async () => 1,
    ttl: async () => 60,
    exists: async (k: string) => (kv.has(k) || hashes.has(k) || lists.has(k) ? 1 : 0),
    hset: async (k: string, f: string, v: unknown) => { hash(k).set(f, String(v)); return 1; },
    hget: async (k: string, f: string) => hashes.get(k)?.get(f) ?? null,
    hgetall: async (k: string) => Object.fromEntries(hashes.get(k) ?? []),
    hdel: async (k: string, ...fields: string[]) => fields.filter((f) => hashes.get(k)?.delete(f)).length,
    rpush: async (k: string, ...values: string[]) => { const l = lists.get(k) ?? []; lists.set(k, l); return l.push(...values); },
    lrange: async (k: string, from: number, to: number) => (lists.get(k) ?? []).slice(from, to < 0 ? undefined : to + 1),
    publish: async (channel: string, raw: string) => {
      try { published.push({ channel, event: JSON.parse(raw) }); } catch { published.push({ channel, event: raw }); }
      return 1;
    },
    // Run the append and its receipt together, forwarding the actual
    // fields to the same command handlers as standalone writes.
    eval: async (script: string, n: number, key: string, token: string, ...args: string[]) => {
      if (n === 2 && script.includes("redis.call('xadd'")) {
        if (kv.has(token)) return 0;
        const [kind, ...fields] = args;
        if (kind === 'stream') {
          await redis.xadd(key, ...fields);
        } else {
          const [raw, ttl, channel] = fields;
          await redis.publish(channel, raw);
          await redis.rpush(key, raw);
          await redis.expire(key, ttl);
        }
        kv.set(token, '1');
        return 1;
      }
      // Lock scripts compare a token and then delete or renew the key.
      if (kv.get(key) !== token) return 0;
      if (script.includes('"del"')) kv.delete(key);
      return 1;
    },
    pipeline: () => {
      const queue: Array<() => Promise<unknown>> = [];
      const pipe: any = new Proxy({}, {
        get: (_t, name: string) => name === 'then' ? undefined : name === 'exec'
          ? async () => { const out: unknown[] = []; for (const call of queue) out.push([null, await call()]); return out; }
          : (...args: unknown[]) => { queue.push(() => redis[name](...args)); return pipe; },
      });
      return pipe;
    },
    on: () => redis, quit: async () => 'OK', disconnect: () => {},
  };
  return redis;
}

export type Step = { type: string; config: any; condition?: string };
export const set = (outputField: string, value: unknown): Step => ({ type: 'transform', config: { operation: 'set', outputField, value } });
export const tool = (toolName: string, parameters: object = {}, outputField = 'data.toolOut'): Step =>
  ({ type: 'tool', config: { toolName, parameters, outputField } });

/** One node per list of steps, in a row. A failed step ends the run with its own message. */
export function graph(graphId: string, nodes: Step[][], extra: object = {}): any {
  const ids = nodes.map((_, i) => `n${i + 1}`);
  return {
    graphId, name: graphId, userId: 'owner', tier: 4, isDefault: false, ...extra,
    nodes: [...nodes.map((steps, i) => ({ id: ids[i], type: 'universal', config: { steps } })),
      { id: 'error_handler', type: 'universal', config: { steps: [set('data.failed', true)] } }],
    edges: [...['__start__', ...ids].map((from, i) => ({ from, to: ids[i] ?? '__end__' })), { from: 'error_handler', to: '__end__' }],
  };
}

/** Hand out `exports` when the build asks for this package. */
export function replacePackage(name: string, exports: object, as: any = {}) {
  const real = nodeRequire(name);
  nodeRequire.cache[nodeRequire.resolve(name)]!.exports = Object.assign(as, typeof real === 'function' ? {} : real, exports);
}

/** Nothing may wait for a queue server that is not there. */
replacePackage('bullmq', { Queue: class { on() {} async add() { return {}; } async close() {} } });

export function loadEngine(dist = DIST) {
  const load = (file: string) => nodeRequire(path.join(dist, file));
  process.env.RUN_DISABLE_INTERRUPT_SUBSCRIBER = 'true';
  const { MemorySaver } = nodeRequire('@langchain/langgraph');
  const saver = new MemorySaver();
  const { createMongoCheckpointer } = load('lib/graphs/MongoCheckpointer.js');
  const proto = Object.getPrototypeOf(createMongoCheckpointer());
  // Subgraphs run without a conversation id, which only the Mongo store asks for.
  for (const method of ['getTuple', 'list', 'put', 'putWrites', 'deleteThread']) {
    proto[method] = (...args: unknown[]) => (saver as any)[method](...args);
  }
  load('lib/permissions/exec-guard.js').__setRedisForTest({ get: async () => null, incr: async () => 1, expire: async () => 1 });
  const { run } = load('functions/run.js');
  const { compileGraphFromConfig } = load('lib/graphs/compiler.js');
  const { getNativeRegistry } = load('lib/tools/native-registry.js');
  const { runControlRegistry } = load('lib/run/RunControlRegistry.js');

  return {
    load, saver, runControlRegistry, native: getNativeRegistry(),
    /** A tool that hands its context to `see`. */
    probe(name: string, see: (context: any, args: any) => unknown) {
      getNativeRegistry().register(name, {
        description: 'test', inputSchema: { type: 'object', properties: {} }, server: 'test',
        handler: async (args: any, context: any) => ({ content: [{ type: 'text', text: JSON.stringify((await see(context, args)) ?? 'ok') }] }),
      });
    },
    async run(graphs: any[], options: any = {}, input: any = {}, red: any = {}) {
      const redis = red.redis ?? memoryRedis();
      const find = (id: string) => {
        const config = graphs.find((g) => g.graphId === id);
        if (!config) throw new Error(`Graph ${id} not found`);
        return config;
      };
      const asked: Array<[string, string]> = [];
      const result = await run({
        redis, neuronRegistry: {}, memory: {}, mcpRegistry: {}, callMcpTool: async () => ({ content: [] }),
        graphRegistry: {
          getGraph: async (id: string, userId: string) => { asked.push([id, userId]); return compileGraphFromConfig(structuredClone(find(id))); },
          getConfig: async (id: string) => find(id),
        },
        ...red,
      }, input, { userId: 'owner', graphId: graphs[0].graphId, stream: false, ...options });
      const done = 'completion' in result ? await result.completion : result;
      const events = redis.published.map((p: any) => p.event).filter((e: any) => e?.type);
      return { ...done, redis, asked, events } as any;
    },
  };
}
