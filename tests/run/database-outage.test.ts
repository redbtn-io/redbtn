import { mongo as mongoRead } from '../../src/lib/run/database-wait';
import { ConversationKeys } from '../../src/lib/conversation/types';
import { MemoryManager } from '../../src/lib/memory/memory';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { AutomationConcurrencyLimiter } from '../../src/lib/run/automation-concurrency';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import Redis from 'ioredis';
import { channelKey } from '../../src/lib/channel';
import { RunLock } from '../../src/lib/run/run-lock';
import { RunConfig } from '../../src/lib/run/types';
import { RedLog } from '@redbtn/redlog';
import { logStorage } from '../../src/lib/run/log-storage';
import { usageStream, appendEvent } from '../../src/lib/run/redis-events';
import { run } from '../../src/functions/run';
import { GraphRegistry } from '../../src/lib/graphs/GraphRegistry';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';
import { Graph } from '../../src/lib/models/Graph';
import Neuron from '../../src/lib/models/Neuron';
import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { executeGraph } from '../../src/lib/nodes/universal/executors/graphExecutor';
import { executeLoop } from '../../src/lib/nodes/universal/executors/loopExecutor';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { RunKeys } from '../../src/lib/run/types';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';

const cliCalls = vi.hoisted(() => vi.fn());

vi.mock('../../src/lib/graphs/compiler', () => ({ compileGraphFromConfig: vi.fn() }));

vi.mock('../../src/lib/nodes/universal/executors/claudeCodeExecutor', async (original) => ({
  ...await original(),
  async runClaudeCodeStep() {
    cliCalls();
    await promisify(execFile)('sleep', [process.env.OUTAGE_CLI_SECONDS || '0.05']);
    return { out: 'done' };
  },
}));

// Only signal children we started. Never pause a developer's server.
function installed(binary: string) {
  try {
    execFileSync(binary, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function freePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

describe.skipIf(!installed('mongod') || !installed('redis-server'))('run database outages', () => {
  let dir: string;
  let mongo: ChildProcess;
  let cache: ChildProcess;
  let redis: Redis;
  let redlog: RedLog;
  let mongoPort: number;
  let redisPort: number;
  const userId = 'outage-user';
  const startMongo = () => spawn('mongod', ['--port', String(mongoPort), '--dbpath', dir,
    '--bind_ip', '127.0.0.1'], { stdio: 'ignore' });
  const startRedis = () => spawn('redis-server', ['--port', String(redisPort), '--dir', dir,
    '--bind', '127.0.0.1', '--appendonly', 'yes', '--appendfsync', 'always'], { stdio: 'ignore' });

  beforeAll(async () => {
    vi.stubEnv('ARCHIVE_QUEUE_DISABLED', 'true');
    vi.stubEnv('RUN_CONFIG_TIMEOUT_MS', '0');
    vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '5000');
    dir = mkdtempSync(join(tmpdir(), 'run-outage-'));
    mongoPort = await freePort();
    mongo = startMongo();
    redisPort = await freePort();
    cache = startRedis();
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:' + redisPort);
    redis = new Redis(redisPort, '127.0.0.1', { maxRetriesPerRequest: 2, commandTimeout: 400 });
    redis.on('error', () => {});
    await vi.waitFor(() => redis.ping(), { timeout: 4000 });
    const uri = `mongodb://127.0.0.1:${mongoPort}/outage`;
    const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
    try {
      await client.connect();
    } finally {
      await client.close();
    }
    await mongoose.connect(uri, {
      autoIndex: false, serverSelectionTimeoutMS: 300, socketTimeoutMS: 300, heartbeatFrequencyMS: 500, connectTimeoutMS: 250,
    });
    redlog = RedLog.create({ ...logStorage(redis, uri), console: false, flushIntervalMs: 50 });
    await Neuron.collection.insertMany(['cli', 'api', 'inner'].map(neuronId => ({
      neuronId, userId, provider: neuronId === 'cli' ? 'claude-code' : 'openai', model: 'gpt-4o',
    })));
    await Graph.collection.insertOne({ userId, graphId: 'inner', name: 'child', nodes: [], edges: [] });
    getNativeRegistry().register('count_once', {
      description: 'count', inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        tools++;
        fault('tool');
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await redlog?.shutdown();
    redis?.disconnect();
    await mongoose.disconnect();
    for (const child of [mongo, cache]) {
      if (child?.kill()) await new Promise(resolve => child.once('exit', resolve));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  let tools: number;
  let fault: (stage: string) => void;
  async function exercise(stage: string, outage: 'mongo' | 'redis' | 'restart' | 'redis-restart', duration = 700, control?: 'cancel' | 'timeout' | 'deadline') {
    if (control === 'deadline') vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '350');
    if (control === 'timeout') vi.stubEnv('RUN_CONFIG_TIMEOUT_MS', '400');
    cliCalls.mockClear();
    const log = vi.spyOn(redlog, 'log');
    const renew = vi.spyOn(RunLock.prototype, 'renew');
    const normalInterval = RunConfig.LOCK_RENEWAL_INTERVAL_MS;
    const commandTimeout = redis.options.commandTimeout;
    if (outage === 'redis' && control === 'deadline') redis.options.commandTimeout = undefined;
    Object.assign(RunConfig, { LOCK_RENEWAL_INTERVAL_MS: 150 });
    const runId = 'test_' + crypto.randomUUID();
    let recovery: Promise<void> | undefined;
    let restored = false;
    let turns = 0;
    tools = 0;
    fault = where => {
      if (where !== stage || recovery) return;
      if (control === 'cancel') setTimeout(() => runControlRegistry.cancel(runId, 'requested'), 300);
      const child = outage.startsWith('redis') ? cache : mongo;
      // Wait for the old process to relinquish the port and AOF. A
      // fixed delay alone is not a readiness barrier on a loaded worker.
      const exited = outage.endsWith('restart') ? once(child, 'exit') : undefined;
      child.kill(exited ? 'SIGKILL' : 'SIGSTOP');
      recovery = sleep(Number(process.env.OUTAGE_DOWN || duration)).then(async () => {
        await exited;
        restored = true;
        if (outage === 'restart') mongo = startMongo();
        else if (outage === 'redis-restart') cache = startRedis();
        else child.kill('SIGCONT');
      });
    };

    const registry = new NeuronRegistry({});
    const neuronRegistry = {
      getConfig: registry.getConfig.bind(registry),
      async getModel(id: string) {
        await registry.getConfig(id, userId);
        return { bindTools: () => ({}) };
      },
      async callNeuron() {
        turns++;
        return {
          content: 'answer',
          usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          tool_calls: turns === 1 ? [{ name: 'count_once', args: {}, id: 'first' }] : [],
        };
      },
    };
    const graphs = new GraphRegistry({});
    const graphRegistry = {
      async getGraph(id: string) {
        const config = id === 'inner' ? await graphs.getConfig(id, userId) : { name: id, nodes: [] };
        return { config, graph: { async invoke(state: any) {
          const step = { userPrompt: 'act', outputField: 'out', tools: ['count_once'], toolStrategy: 'native', stream: false };
          if (id === 'inner') return executeNeuron({ ...step, neuronId: id } as any, state);
          if (stage === 'cli') setTimeout(() => fault('cli'), 10);
          await executeNeuron({ neuronId: 'cli', userPrompt: 'start', outputField: 'out' } as any, state);
          fault('api');
          await executeLoop({ maxIterations: 2, exitCondition: 'false', onMaxIterations: 'continue', steps: [
            { type: 'neuron', config: { ...step, neuronId: 'api' } },
          ] } as any, state);
          fault('subgraph');
          await executeGraph({ graphId: 'inner', outputField: 'sub' }, state);
          return { response: 'ok', data: {} };
        } } };
      },
    };
    try {
      const result = await run({ redis, redlog, graphRegistry, neuronRegistry } as any, {}, {
        graphId: 'outer', runId, userId, stream: false,
      });
      expect(recovery).toBeDefined();
      expect(cliCalls).toHaveBeenCalledOnce();
      if (control) {
        // Read the local result while the socket is still stalled.
        expect(restored).toBe(false);
        expect([turns, tools]).toEqual([0, 0]);
        if (control === 'cancel') expect(result.status).toBe('interrupted');
        else expect(result).toMatchObject({ status: 'error', error: expect.stringContaining(
          control === 'timeout' ? 'configured timeout' : outage === 'redis' ? 'Redis unavailable' : 'MongoDB unavailable',
        ) });
        return;
      }
      expect(result).toMatchObject({ status: 'completed', content: 'ok' });
      // The command that resumed the graph may have used a different
      // connection. Wait for the observer before checking its streams.
      await vi.waitFor(() => redis.ping(), { timeout: 5000 });
      expect([turns, tools]).toEqual([4, 1]);
      if (outage === 'mongo') expect(renew).toHaveBeenCalled();
      await vi.waitFor(async () => {
        const samples = await redis.xrange(channelKey('usage:events'), '-', '+');
        const calls = samples.map(([, fields]) => JSON.parse(fields[1]))
          .filter(sample => sample.runId === runId && sample.kind === 'neuron');
        expect(calls).toHaveLength(4);
        expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(4);
        for (const call of calls) {
          expect(call.payload).toMatchObject({ inputTokens: 10, outputTokens: 2 });
        }
      }, { timeout: Number(process.env.OUTAGE_LIMIT || 5000) });
      await Promise.all(log.mock.results.map(result => result.value));
      await vi.waitFor(async () => {
        const logs = await mongoose.connection.db!.collection('redlogs').find({ generationId: runId }).toArray();
        // The logger is shared by the suite. Late detached log calls from
        // a preceding aborted run must not count towards this run's batch.
        const expected = log.mock.calls
          .map(([entry]) => entry)
          .filter(entry => entry.scope?.generationId === runId)
          .map(entry => entry.message).sort();
        expect(expected.length).toBeGreaterThan(1);
        expect(logs.map(doc => doc.message).sort()).toEqual(expected);
        expect(new Set(logs.map(doc => doc.logId)).size).toBe(logs.length);
      }, { timeout: Number(process.env.OUTAGE_LIMIT || 5000) });
      const events = await redis.lrange(RunKeys.events(runId), 0, -1);
      expect(events.map(e => JSON.parse(e).type).filter(t => t === 'run_complete')).toHaveLength(1);
    } finally {
      log.mockRestore();
      renew.mockRestore();
      Object.assign(RunConfig, { LOCK_RENEWAL_INTERVAL_MS: normalInterval });
      await recovery;
      if (outage.startsWith('redis')) await vi.waitFor(() => redis.ping(), { timeout: 5000 });
      redis.options.commandTimeout = commandTimeout;
      vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '5000');
      vi.stubEnv('RUN_CONFIG_TIMEOUT_MS', '0');
    }
  }

  // For the wall-clock reproduction set OUTAGE_CLI_SECONDS=60, OUTAGE_DOWN
  // in milliseconds and OUTAGE_LIMIT=120000. Filter by stage with vitest -t.
  it('handles the CLI freeze', () => exercise('cli', 'mongo', 100));
  it('waits for MongoDB on a cold neuron lookup', () => exercise('api', 'mongo'));
  it('waits for MongoDB on a subgraph lookup', () => exercise('subgraph', 'mongo'));
  it('survives a MongoDB restart', () => exercise('tool', 'restart', 300));
  it('cancels during a read', () => exercise('api', 'mongo', 1100, 'cancel'));
  it('counts time spent waiting', () => exercise('api', 'mongo', 1200, 'timeout'));
  it('names MongoDB at the deadline', () => exercise('api', 'mongo', 1100, 'deadline'));
  it('names Redis at the deadline', () => exercise('api', 'redis', 1100, 'deadline'));
  it('returns a startup error within one budget on a silent Redis socket and frees its token', async () => {
    const runId = 'startup_' + crypto.randomUUID();
    const stalled = new Redis(redisPort, '127.0.0.1', { maxRetriesPerRequest: null });
    await stalled.ping();
    vi.stubEnv('RUN_DB_WAIT_MS', '350');
    cache.kill('SIGSTOP');
    try {
      const started = Date.now();
      await expect(run({
        redis: stalled, graphRegistry: { getGraph: async () => ({ config: { name: 'start', nodes: [] }, graph: {} }) },
      } as any, {}, { userId, runId, graphId: 'start', stream: false })).rejects.toThrow(/Redis unavailable/);
      expect(Date.now() - started).toBeLessThan(700);
    } finally {
      cache.kill('SIGCONT');
      vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '5000');
      await stalled.ping();
      stalled.disconnect();
    }
    await vi.waitFor(async () => expect(await redis.get(RunKeys.lock(runId))).toBeNull());
  });

  it('recovers an automation slot in both scopes after a restart during release', async () => {
    const slot = { automationId: 'auto-outage', triggerId: 'trigger', runId: 'held' };
    const keys = [RunKeys.automationConcurrencyTotal(slot.automationId),
      RunKeys.automationConcurrencyTrigger(slot.automationId, slot.triggerId)];
    for (const key of keys) await redis.zadd(key, Date.now(), slot.runId);
    const exited = once(cache, 'exit');
    cache.kill('SIGKILL');
    await exited;
    const reconnect = sleep(1500).then(() => { cache = startRedis(); });
    try {
      await new AutomationConcurrencyLimiter(redis).release(slot);
    } finally {
      await reconnect;
    }
    for (const key of keys) expect(await redis.zscore(key, slot.runId)).toBeNull();
  });

  it('appends in turn order before refreshing the hot list from MongoDB', async () => {
    const conversationId = 'conv_' + crypto.randomUUID();
    const conversations = mongoose.connection.db!.collection('user_conversations');
    await conversations.insertOne({ conversationId, messages: [] });
    const memory = new MemoryManager(process.env.REDIS_URL!);
    const key = 'conversations:' + conversationId + ':messages';
    const first = { id: 'first', role: 'user' as const, content: 'hello', timestamp: Date.now() };
    const second = { ...first, id: 'second', content: 'again' };
    try {
      await memory.addMessage(conversationId, first);
      // The refresh can repair a missing append. Inspect both stores before it runs.
      const read = memory.getMessages.bind(memory);
      vi.spyOn(memory, 'getMessages').mockImplementationOnce(async id => {
        const stored = await conversations.findOne({ conversationId: id });
        expect(stored!.messages.map((message: any) => message.id)).toEqual([first.id, second.id]);
        const cached = await redis.lrange(key, 0, -1);
        expect(cached.map(raw => JSON.parse(raw).id)).toEqual([first.id, second.id]);
        return read(id);
      });
      await memory.addMessage(conversationId, second);
      expect(memory.getMessages).toHaveBeenCalledOnce();
    } finally {
      await memory.close();
    }
  });

  it('repairs a lost SADD acknowledgement and atomically caches one message on replay', async () => {
    const conversationId = 'conv_' + crypto.randomUUID();
    const conversations = mongoose.connection.db!.collection('user_conversations');
    await conversations.insertOne({ conversationId, messages: [] });
    const memory = new MemoryManager(process.env.REDIS_URL!);
    const client = Reflect.get(memory, 'redis') as Redis;
    const key = 'conversations:' + conversationId + ':messages';
    const message = { id: 'msg_lost', role: 'user' as const, content: 'hello', timestamp: Date.now() };
    try {
      await redis.sadd(key + ':ids', message.id);
      const execute = client.eval.bind(client);
      vi.spyOn(client, 'eval').mockImplementationOnce(async (...args: any[]) => {
        await (execute as any)(...args);
        throw Object.assign(new Error('lost reply'), { code: 'ECONNRESET' });
      });
      await Promise.all([memory.addMessage(conversationId, message), memory.addMessage(conversationId, message)]);
      const stored = await conversations.findOne({ conversationId });
      expect(stored!.messages.map((m: any) => m.id)).toEqual([message.id]);
      expect(await redis.llen(key)).toBe(1);
    } finally {
      await memory.close();
    }
  });

  it('emits the timeout in the run and conversation during the original MongoDB outage', async () => {
    const runId = 'chat_' + crypto.randomUUID();
    const conversationId = 'conv_' + crypto.randomUUID();
    const messageId = 'msg_' + crypto.randomUUID();
    const graphRegistry = { getGraph: async () => ({
      config: { name: 'read', nodes: [] },
      graph: { invoke: async () => {
        mongo.kill('SIGSTOP');
        await mongoRead(() => mongoose.connection.db!.collection('graphs').findOne({ userId }));
        throw new Error('unexpected recovery');
      } },
    }) };
    vi.stubEnv('RUN_DB_WAIT_MS', '500');
    try {
      const result = await run({ redis, graphRegistry } as any, {}, {
        graphId: 'read', runId, userId, conversationId, messageId, stream: false,
      });
      expect(result).toMatchObject({ status: 'error', error: expect.stringContaining('MongoDB unavailable') });
      await vi.waitFor(async () => {
        const events = await redis.lrange(RunKeys.events(runId), 0, -1);
        const errors = events.map(e => JSON.parse(e)).filter(event => event.type === 'run_error');
        expect(errors).toHaveLength(1);
        expect(errors[0].error).toContain('MongoDB unavailable');
        const history = await redis.lrange(ConversationKeys.events(conversationId), 0, -1);
        const replies = history.map(e => JSON.parse(e)).filter(event => event.type === 'run_error');
        expect(replies).toMatchObject([{ messageId, error: expect.stringContaining('MongoDB unavailable') }]);
      }, { timeout: 400 });
    } finally {
      mongo.kill('SIGCONT');
      // The driver's heartbeat can take longer than serverSelectionTimeoutMS.
      await vi.waitFor(() => mongoose.connection.db!.admin().ping(), { timeout: 5000 });
      vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '5000');
    }
  });

  it('stores the assistant answer once even with a silent Redis at completion', async () => {
    const conversationId = 'conv_' + crypto.randomUUID();
    const runId = 'answer_' + crypto.randomUUID();
    const conversations = mongoose.connection.db!.collection('user_conversations');
    await conversations.insertOne({ conversationId, messages: [] });
    const publisher = new RunPublisher({ redis, runId, userId });
    await publisher.init('outer', 'outer', {}, conversationId, undefined, 'msg_final');
    vi.stubEnv('RUN_DB_WAIT_MS', '800');
    const previous = redis.options.commandTimeout;
    redis.options.commandTimeout = undefined;
    cache.kill('SIGSTOP');
    try {
      const started = Date.now();
      const pending = publisher.complete({ content: 'stored answer' });
      await vi.waitFor(async () => {
        const doc = await conversations.findOne({ conversationId });
        expect(doc!.messages).toMatchObject([{ id: 'msg_final', content: 'stored answer' }]);
      }, { timeout: 500 });
      await pending;
      expect(Date.now() - started).toBeLessThan(1400);
    } finally {
      cache.kill('SIGCONT');
      redis.options.commandTimeout = previous;
      vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '5000');
    }
    await vi.waitFor(() => redis.ping(), { timeout: 5000 });
  });

  it('publishes the final event and preserves the graph result if MongoDB stalls at completion', async () => {
    const runId = 'finish_' + crypto.randomUUID();
    const complete = RunPublisher.prototype.complete;
    const events = RunKeys.events(runId);
    const terminal = vi.spyOn(RunPublisher.prototype, 'complete').mockImplementationOnce(async function (
      this: RunPublisher, ...args: Parameters<RunPublisher['complete']>
    ) {
      mongo.kill('SIGSTOP');
      await complete.apply(this, args);
    });
    const graphRegistry = { getGraph: async () => ({
      config: { name: 'finish', nodes: [] },
      graph: { invoke: async () => ({ response: 'done', data: {} }) },
    }) };
    vi.stubEnv('RUN_DB_WAIT_MS', '800');
    try {
      const result = run({ redis, graphRegistry } as any, {}, {
        graphId: 'finish', runId, userId, stream: false,
      });
      await vi.waitFor(() => expect(terminal).toHaveBeenCalledOnce());
      const started = Date.now();
      await vi.waitFor(async () => {
        const replies = await redis.lrange(events, 0, -1);
        expect(replies.map(json => JSON.parse(json).type).filter(t => t === 'run_complete')).toHaveLength(1);
      }, { timeout: 500 });
      expect(await result).toMatchObject({ status: 'completed', content: 'done' });
      expect(Date.now() - started).toBeLessThan(1400);
    } finally {
      mongo.kill('SIGCONT');
      terminal.mockRestore();
      await vi.waitFor(() => mongoose.connection.db!.admin().ping(), { timeout: 5000 });
      vi.stubEnv('RUN_DB_WAIT_MS', process.env.OUTAGE_LIMIT || '5000');
    }
  });

  it('journals the log batch before acknowledgement and replays a lost reply by log id', async () => {
    const name = 'OutageJournal';
    const storage = logStorage(redis, `mongodb://127.0.0.1:${mongoPort}/outage`);
    const writer = storage.mongoose.model(name, new mongoose.Schema({ logId: String }));
    const collection = mongoose.models[name].collection;
    const execute = collection.bulkWrite.bind(collection);
    const batch = vi.spyOn(collection, 'bulkWrite').mockImplementationOnce(async (...args: any[]) => {
      await (execute as any)(...args);
      throw Object.assign(new Error('lost write reply'), { code: 'ECONNRESET' });
    });
    try {
      const logId = crypto.randomUUID();
      await writer.insertMany([{ logId, timestamp: new Date() }]);
      expect(batch).toHaveBeenCalledTimes(2);
      for (const [, options] of batch.mock.calls) {
        expect(options).toMatchObject({ writeConcern: { j: true } });
      }
      expect(await collection.countDocuments({ logId })).toBe(1);
    } finally {
      batch.mockRestore();
    }
  });

  it('deduplicates lost acknowledgements but preserves equal emissions', async () => {
    const execute = redis.eval.bind(redis);
    const lostReply = () => vi.spyOn(redis, 'eval').mockImplementationOnce(async (...args: any[]) => {
      await (execute as any)(...args);
      throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    });
    try {
      lostReply();
      await appendEvent(redis, 'replay', 'live', 'chunk', 60);
      await appendEvent(redis, 'replay', 'live', 'chunk', 60);
      expect(await redis.lrange('replay', 0, -1)).toEqual(['chunk', 'chunk']);
      lostReply();
      await usageStream(redis).xadd('meter-test', '*', 'data', 'sample');
      expect(await redis.xlen('meter-test')).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
  it('continues after Redis drops every connection', () => exercise('tool', 'redis-restart', 400));
  it('waits for Redis after the tool', () => exercise('tool', 'redis'));
});
