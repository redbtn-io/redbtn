import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoNetworkError, MongoServerSelectionError } from 'mongodb';
import { RunPublisher } from '../../src/lib/run/run-publisher';
import { __test__ as runTest } from '../../src/functions/run';

const mongoUpdateOne = vi.fn(async (..._args: unknown[]) => ({ matchedCount: 1, modifiedCount: 1 }));
let origDbDescriptor: PropertyDescriptor | undefined;
let readyStateSpy: ReturnType<typeof vi.spyOn> | null = null;

/** Mock redis that captures conversation + run pub/sub events (ConversationPublisher
 *  uses redis.publish/rpush/expire directly; StreamPublisher uses pipeline). */
function makeRedis() {
  const values = new Map<string, string>();
  const convPublished: any[] = [];
  const convEvents: any[] = [];
  const runEvents: any[] = [];
  const record = (channel: string, raw: string) => {
    const parsed = JSON.parse(raw);
    convPublished.push(parsed);
    if (channel.startsWith('conversation:stream:')) convEvents.push(parsed);
    else if (channel.startsWith('run:stream:')) runEvents.push(parsed);
  };
  const redis: any = {
    get: vi.fn(async (k: string) => values.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => { values.set(k, v); return 'OK'; }),
    del: vi.fn(async (k: string) => { values.delete(k); return 1; }),
    eval: vi.fn(async () => 1),
    publish: vi.fn(async (channel: string, message: string) => { record(channel, message); return 1; }),
    rpush: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    pipeline: vi.fn(() => {
      const ops: Array<() => void> = [];
      const p: any = {
        rpush: () => p,
        expire: () => p,
        publish: (c: string, m: string) => { ops.push(() => record(c, m)); return p; },
        exec: async () => { ops.forEach((o) => o()); return []; },
      };
      return p;
    }),
  };
  return { redis, convPublished, convEvents, runEvents };
}

const starts = (events: any[]) => events.filter((e) => e.type === 'message_start');
const presence = (events: any[]) => events.filter((e) => e.type === 'agent_presence');

function storedMessageWrites() {
  const calls = mongoUpdateOne.mock.calls.map(([filter, update]) => ({
    filter: filter as Record<string, any>,
    update: update as Record<string, any>,
  }));
  const push = calls.find((c) => c.update?.$push?.messages)?.update.$push.messages;
  const contentSet = calls.find((c) => c.update?.$set && 'messages.$.content' in c.update.$set)?.update.$set['messages.$.content'];
  return { push, contentSet, calls };
}

describe('RunPublisher turn-by-turn segmentation', () => {
  const orig = process.env.DISABLE_CONVERSATION_SEGMENTATION;

  beforeAll(() => {
    origDbDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
    readyStateSpy = vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1 as any);
    Object.defineProperty(mongoose.connection, 'db', {
      value: { collection: () => ({ updateOne: mongoUpdateOne }) },
      configurable: true,
      writable: true,
    });
  });

  afterAll(() => {
    readyStateSpy?.mockRestore();
    if (origDbDescriptor) {
      Object.defineProperty(mongoose.connection, 'db', origDbDescriptor);
    } else {
      delete (mongoose.connection as any).db;
    }
  });

  beforeEach(() => {
    process.env.ARCHIVE_QUEUE_DISABLED = 'true';
    mongoUpdateOne.mockClear();
  });

  afterEach(() => {
    if (orig === undefined) delete process.env.DISABLE_CONVERSATION_SEGMENTATION;
    else process.env.DISABLE_CONVERSATION_SEGMENTATION = orig;
    delete process.env.ARCHIVE_QUEUE_DISABLED;
  });

  it('uses the existing database while reconnecting and retries only the guarded answer insert', async () => {
    const { redis, convEvents } = makeRedis();
    const p = new RunPublisher({ redis, runId: 'reconnect', userId: 'u1' });
    await p.init('g', 'G', {}, 'conv-1', undefined, 'msg_answer');
    readyStateSpy!.mockReturnValueOnce(0);
    mongoUpdateOne.mockRejectedValueOnce(new MongoNetworkError('lost reply'));
    await p.complete({ content: 'the answer' });

    const pushes = storedMessageWrites().calls.filter(c => c.update.$push);
    expect(pushes).toHaveLength(2);
    expect(pushes[0]).toEqual(pushes[1]);
    expect(pushes[0].filter).toEqual({ conversationId: 'conv-1', 'messages.id': { $ne: 'msg_answer' } });
    expect(pushes[0].update.$push.messages.content).toBe('the answer');
    expect(convEvents.filter(e => e.type === 'run_complete')).toHaveLength(1);
    expect(convEvents.filter(e => e.type === 'message_stored')).toHaveLength(1);
  });

  it('retries a terminal compare-and-set with the original verdict and timestamp', async () => {
    const { redis, runEvents } = makeRedis();
    const updateOne = vi.fn().mockRejectedValueOnce(new MongoServerSelectionError('down', {} as any))
      .mockResolvedValue({ matchedCount: 0 });
    const p = new RunPublisher({ redis, runId: 'verdict', userId: 'u1', runEventsCollection: { updateOne } });
    await p.init('g', 'G', {});
    await p.complete({ content: 'done' });
    expect(updateOne).toHaveBeenCalledTimes(2);
    expect(updateOne.mock.calls[1].slice(0, 2)).toEqual(updateOne.mock.calls[0].slice(0, 2));
    expect(updateOne.mock.calls[1][0]).toEqual({ runId: 'verdict', status: { $in: ['pending', 'queued', 'running'] } });
    expect(runEvents.filter(e => e.type === 'run_complete')).toHaveLength(1);
  });

  it('does not retry permanent errors or interrupted runs', async () => {
    const { redis } = makeRedis();
    const updateOne = vi.fn().mockRejectedValueOnce(new Error('unauthorized'))
      .mockRejectedValueOnce(new MongoNetworkError('lost reply'));
    for (const status of ['complete', 'interrupt'] as const) {
      const p = new RunPublisher({ redis, runId: status, userId: 'u1', runEventsCollection: { updateOne } });
      await p.init('g', 'G', {});
      await p[status]();
    }
    expect(updateOne).toHaveBeenCalledTimes(2);
  });

  it('emits a message_start per turn (first turn = base id) + presence working on init', async () => {
    delete process.env.DISABLE_CONVERSATION_SEGMENTATION;
    const { redis, convPublished } = makeRedis();
    const p = new RunPublisher({ redis, runId: 'run-seg', userId: 'u1', agentId: 'agent-x' });
    await p.init('any-graph', 'Any', {}, 'conv-1', undefined, 'msg_base');

    // Presence "working" fires on init (decoupled from any message).
    expect(presence(convPublished).map((e) => e.state)).toEqual(['working']);
    expect(presence(convPublished)[0]).toMatchObject({ runId: 'run-seg', agentId: 'agent-x' });

    await p.thinkingChunk('reasoning');               // turn 0 (thinking) → message_start(base)
    await p.chunk('answer');                           // thinking → content → new turn
    await p.toolStart('t1', 'ssh_shell', 'remote');    // content → tool → new turn
    await p.chunk('more');                             // tool → content → new turn

    expect(p.messageForTool('t1')).toBe('msg_base-s2');
    expect(p.messageForTool()).toBe('msg_base-s3');
    const ms = starts(convPublished);
    expect(ms.map((m) => m.messageId)).toEqual(['msg_base', 'msg_base-s1', 'msg_base-s2', 'msg_base-s3']);
    expect(ms.map((m) => m.metadata.kind)).toEqual(['thinking', 'content', 'tool', 'content']);
    expect(ms.map((m) => m.metadata.segmentIndex)).toEqual([0, 1, 2, 3]);
    expect(ms.every((m) => m.metadata.runId === 'run-seg' && m.metadata.agentId === 'agent-x')).toBe(true);
  });

  it('a single-turn graph (content only) produces exactly one message_start', async () => {
    delete process.env.DISABLE_CONVERSATION_SEGMENTATION;
    const { redis, convPublished } = makeRedis();
    const p = new RunPublisher({ redis, runId: 'run-seg2', userId: 'u1' });
    await p.init('any-graph', 'Any', {}, 'conv-1', undefined, 'msg_base');
    await p.chunk('a'); await p.chunk('b'); await p.chunk('c');   // one content turn → message_start(base)
    expect(starts(convPublished).map((m) => m.messageId)).toEqual(['msg_base']);
  });

  it('segmentation is unconditional — there is no env switch to disable it', async () => {
    // Even with the (removed) kill-switch env set, segmentation stays ON.
    process.env.DISABLE_CONVERSATION_SEGMENTATION = '1';
    const { redis, convPublished } = makeRedis();
    const p = new RunPublisher({ redis, runId: 'run-plain', userId: 'u1' });
    await p.init('any-graph', 'Any', {}, 'conv-1', undefined, 'msg_base');
    await p.thinkingChunk('reasoning');
    await p.chunk('answer');
    expect(starts(convPublished).map((m) => m.messageId)).toEqual(['msg_base', 'msg_base-s1']);
  });

  describe('last-segment completion text', () => {
    it('text, tool, text: final event and stored message hold only the last segment text, while run output keeps the whole text', async () => {
      const { redis, convEvents, runEvents } = makeRedis();
      const p = new RunPublisher({ redis, runId: 'run-ttt', userId: 'u1' });
      await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

      await p.chunk('Checking.');
      await p.toolStart('t1', 'read_file', 'native');
      await p.toolComplete('t1', { ok: true });
      await p.chunk(' ');
      await p.chunk('OK');
      // Mirrors functions/run.ts handing the accumulated run content back to complete().
      await p.complete({ content: 'Checking. OK', thinking: '', data: { response: 'OK' } });

      const convComplete = convEvents.find((e) => e.type === 'run_complete');
      expect(convComplete).toMatchObject({ messageId: 'msg_base-s2', finalContent: 'OK' });

      const { push, contentSet } = storedMessageWrites();
      expect(push).toMatchObject({ id: 'msg_base-s2', content: 'OK' });
      expect(contentSet).toBe('OK');

      // Complete run output (automations, subgraphs, webhooks, API) stays intact.
      expect((await p.getState())?.output.content).toBe('Checking. OK');
      const runComplete = runEvents.find((e) => e.type === 'run_complete');
      expect(runComplete?.output?.content).toBe('Checking. OK');
    });

    it('text, tool, text via executeStreaming: RunResult keeps full text while last segment gets only its own text', async () => {
      const { redis, convEvents, runEvents } = makeRedis();
      const p = new RunPublisher({ redis, runId: 'run-exec-ttt', userId: 'u1' });
      await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

      const compiledGraph = {
        config: {},
        graph: {
          async *streamEvents() {
            await p.chunk('Checking.');
            await p.toolStart('t1', 'read_file', 'native');
            await p.toolComplete('t1', { ok: true });
            await p.chunk('OK');
            yield { event: 'on_chain_end', name: 'LangGraph', data: { output: { data: { response: 'OK' } } } };
          },
        },
      };

      const result = await runTest.executeStreaming(
        {} as any,
        compiledGraph,
        { data: { conversationId: 'conv-1', options: {} } },
        p,
        { defaultNeuronId: 'red-neuron' } as any,
      );

      expect(result.content).toBe('Checking.OK');
      expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Checking.OK');

      const convComplete = convEvents.find((e) => e.type === 'run_complete');
      expect(convComplete).toMatchObject({ messageId: 'msg_base-s2', finalContent: 'OK' });

      const { push, contentSet } = storedMessageWrites();
      expect(push).toMatchObject({ id: 'msg_base-s2', content: 'OK' });
      expect(contentSet).toBe('OK');
    });

    it('two rounds: text, tool, text, tool, text keeps only the final segment text on msg_base-s4', async () => {
      const { redis, convEvents, runEvents } = makeRedis();
      const p = new RunPublisher({ redis, runId: 'run-two', userId: 'u1' });
      await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

      await p.chunk('Checking step 1.');
      await p.toolStart('t1', 'read_file', 'native');
      await p.toolComplete('t1', { ok: 1 });
      await p.chunk('Checking step 2.');
      await p.toolStart('t2', 'write_file', 'native');
      await p.toolComplete('t2', { ok: 2 });
      await p.chunk('All set.');
      await p.complete({ content: 'Checking step 1.Checking step 2.All set.' });

      expect(starts(convEvents).map((m) => [m.messageId, m.metadata.kind])).toEqual([
        ['msg_base', 'content'],
        ['msg_base-s1', 'tool'],
        ['msg_base-s2', 'content'],
        ['msg_base-s3', 'tool'],
        ['msg_base-s4', 'content'],
      ]);

      const convComplete = convEvents.find((e) => e.type === 'run_complete');
      expect(convComplete).toMatchObject({ messageId: 'msg_base-s4', finalContent: 'All set.' });

      const { push, contentSet } = storedMessageWrites();
      expect(push).toMatchObject({ id: 'msg_base-s4', content: 'All set.' });
      expect(contentSet).toBe('All set.');

      expect((await p.getState())?.output.content).toBe('Checking step 1.Checking step 2.All set.');
      expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe(
        'Checking step 1.Checking step 2.All set.',
      );
    });

    it('tool first: tool then text delivers the text segment; tool, text, tool, text delivers only the final segment', async () => {
      // Single round starting with a tool
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-tool-first-1', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: true });
        await p.chunk('OK');
        await p.complete({ content: 'OK' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base-s1',
          finalContent: 'OK',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s1', content: 'OK' });
        expect(contentSet).toBe('OK');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('OK');
      }

      // Two rounds starting with a tool
      mongoUpdateOne.mockClear();
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-tool-first-2', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: 1 });
        await p.chunk('Halfway.');
        await p.toolStart('t2', 'write_file', 'native');
        await p.toolComplete('t2', { ok: 2 });
        await p.chunk('Done.');
        await p.complete({ content: 'Halfway.Done.' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base-s3',
          finalContent: 'Done.',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s3', content: 'Done.' });
        expect(contentSet).toBe('Done.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Halfway.Done.');
      }
    });

    it('no streaming: delivers the whole answer at complete() both without tools and after tools', async () => {
      // Plain non-streaming run
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-nostream-1', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');
        await p.complete({ content: 'Whole answer.' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base',
          finalContent: 'Whole answer.',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base', content: 'Whole answer.' });
        expect(contentSet).toBe('Whole answer.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Whole answer.');
      }

      // Non-streaming run that ran a tool and never called chunk()
      mongoUpdateOne.mockClear();
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-nostream-2', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');
        await p.toolStart('t1', 'now', 'native');
        await p.toolComplete('t1', { unix: 123 });
        await p.complete({ content: 'All done.' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base',
          finalContent: 'All done.',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base', content: 'All done.' });
        expect(contentSet).toBe('All done.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('All done.');
      }
    });

    it('a final correction: preserves intentional replaceOutputContent and direct complete() replacement, while resetting before fallback turns', async () => {
      // Explicit replaceOutputContent() after streamed text + tool + draft text
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-fix-1', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.chunk('Checking.');
        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: true });
        await p.chunk('draft');
        await p.replaceOutputContent('Corrected answer.');
        // Mirrors executeStreaming reading cachedState.output.content and passing it to complete().
        await p.complete({ content: 'Corrected answer.' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base-s2',
          finalContent: 'Corrected answer.',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s2', content: 'Corrected answer.' });
        expect(contentSet).toBe('Corrected answer.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Corrected answer.');
      }

      // Direct replacement passed to complete({ content }) without replaceOutputContent()
      mongoUpdateOne.mockClear();
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-fix-2', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.chunk('Checking.');
        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: true });
        await p.chunk('draft');
        await p.complete({ content: 'Authoritative replacement.' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base-s2',
          finalContent: 'Authoritative replacement.',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s2', content: 'Authoritative replacement.' });
        expect(contentSet).toBe('Authoritative replacement.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Authoritative replacement.');
      }

      // Fallback reset via replaceOutputContent('') followed by new segmented turns
      mongoUpdateOne.mockClear();
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-fix-3', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.chunk('primary preamble');
        await p.replaceOutputContent('');
        await p.chunk('Checking.');
        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: true });
        await p.chunk('OK');
        await p.complete({ content: 'Checking.OK' });

        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base-s2',
          finalContent: 'OK',
        });
        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s2', content: 'OK' });
        expect(contentSet).toBe('OK');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Checking.OK');
      }
    });

    it('a run that ends with a tool and no text: tool segment stays empty while run output keeps the earlier text', async () => {
      // Text before tool, then tool, then complete (no text after tool)
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-end-tool-1', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.chunk('Checking.');
        await p.toolStart('t1', 'run_command', 'native');
        await p.toolComplete('t1', { exitCode: 0 });
        await p.complete({ content: 'Checking.' });

        const convComplete = convEvents.find((e) => e.type === 'run_complete');
        expect(convComplete?.messageId).toBe('msg_base-s1');
        expect(convComplete?.finalContent).toBeUndefined();

        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s1', content: '' });
        expect(contentSet).toBeUndefined();

        // Complete run output still preserves the earlier text.
        expect((await p.getState())?.output.content).toBe('Checking.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Checking.');
      }

      // Same path end-to-end through executeStreaming
      mongoUpdateOne.mockClear();
      {
        const { redis, convEvents, runEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-end-tool-2', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        const compiledGraph = {
          config: {},
          graph: {
            async *streamEvents() {
              await p.chunk('Checking.');
              await p.toolStart('t1', 'run_command', 'native');
              await p.toolComplete('t1', { exitCode: 0 });
              yield { event: 'on_chain_end', name: 'LangGraph', data: { output: { data: {} } } };
            },
          },
        };

        const result = await runTest.executeStreaming(
          {} as any,
          compiledGraph,
          { data: { conversationId: 'conv-1', options: {} } },
          p,
          { defaultNeuronId: 'red-neuron' } as any,
        );

        expect(result.content).toBe('Checking.');
        expect(runEvents.find((e) => e.type === 'run_complete')?.output?.content).toBe('Checking.');

        const convComplete = convEvents.find((e) => e.type === 'run_complete');
        expect(convComplete?.messageId).toBe('msg_base-s1');
        expect(convComplete?.finalContent).toBeUndefined();

        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s1', content: '' });
        expect(contentSet).toBeUndefined();
      }
    });

    it('voice audio chunks and interrupt keep segment behavior intact', async () => {
      // Voice audio_chunk forwards to active segment while last segment keeps its own text
      {
        const { redis, convEvents } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-voice', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.chunk('Checking.');
        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: true });
        await p.chunk('OK');
        await p.publish({ type: 'audio_chunk' as any, audio: 'AAAA', index: 0, isFinal: true, format: 'pcm', timestamp: Date.now() });
        await p.complete({ content: 'Checking.OK' });

        expect(convEvents.find((e) => e.type === 'audio_chunk')).toMatchObject({
          messageId: 'msg_base-s2',
          data: 'AAAA',
          mimeType: 'audio/pcm;rate=24000',
        });
        expect(convEvents.find((e) => e.type === 'run_complete')).toMatchObject({
          messageId: 'msg_base-s2',
          finalContent: 'OK',
        });
      }

      // Interrupt after text -> tool -> partial text stores only the last segment's partial text
      mongoUpdateOne.mockClear();
      {
        const { redis } = makeRedis();
        const p = new RunPublisher({ redis, runId: 'run-int', userId: 'u1' });
        await p.init('chat', 'Chat', {}, 'conv-1', undefined, 'msg_base');

        await p.chunk('Checking.');
        await p.toolStart('t1', 'read_file', 'native');
        await p.toolComplete('t1', { ok: true });
        await p.chunk('Half');
        await p.interrupt('User stopped');

        const { push, contentSet } = storedMessageWrites();
        expect(push).toMatchObject({ id: 'msg_base-s2', content: 'Half' });
        expect(contentSet).toBe('Half');
      }
    });
  });
});
