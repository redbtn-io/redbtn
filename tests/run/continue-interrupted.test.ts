/**
 * A message that comes during an answer stops the run; the next run goes on
 * with the whole context: every message and picture of the person, what the
 * tools had returned, and what the agent had written.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('ioredis', () => {
  class Redis {
    on() { return this; }
    async get() { return null; }
    pipeline() { const p: Any = { exec: async () => [] }; for (const k of ['del', 'rpush', 'sadd', 'expire']) p[k] = () => p; return p; }
  }
  return { default: Redis, Redis };
});

import {
  allText, count, hub, hubFetch, image, looked, openChat, picturesIn, picture, pixels, textOf, useChatWorld, whileLooking, type Any, type Chat, type Turn,
} from './_chat-world';
import { INTERRUPT_NOTICE_TAG, INTERRUPTED_TOOL_RESULT, loadStepResume, NOT_STARTED_TOOL_RESULT, noticeFor } from '../../src/lib/run/step-resume';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';
import { DIST, graph, loadEngine, memoryRedis } from './_real-run';

useChatWorld();

const TASK = 'Describe everything that can be seen on this photo, one thing after the other, in a long text.';
const WRITTEN = 'On the photo there is a cat. It sits on a red sofa and looks out of the window. '.repeat(8).trim(); // 640 characters
const TOOLS = { tools: ['view_image', 'look_up'], streamToolTurns: true };
const ANSWER: Turn[] = [{ text: 'Black.' }];
const lookUp = (q: string) => ({ name: 'look_up', args: { q } });
const url = (id: string) => pixels(id).image_url.url;
/** The request without its system message. */
const chatOf = (messages: Any[]) => messages.slice(1);

/** The person says something, and the run is steered, the way the linked chats do it. */
const interrupt = (chat: Chat, runId: string, ...said: Array<[string, Any[]?]>) => () => {
  for (const [text, files] of said) chat.say(text, files);
  chat.steer(runId);
};

for (const inOrder of [false, true]) {
  describe(`history ${inOrder ? 'with the stopped answer before the message that stopped it' : 'as it is stored today'}`, () => {
    describe.each([['a long text', TASK], ['no text', '']])('photo with %s, an agent with tools', (_name, task) => {
      it('stopped while a tool runs: its result and the picture are there', async () => {
        const chat = openChat(inOrder);
        chat.say(task, [image('att_cat')]);
        whileLooking(interrupt(chat, 'run_1', ['Which colour?']));
        const first = await chat.run([{ text: 'I look.', calls: [lookUp('cats')] }], { config: TOOLS });
        whileLooking(undefined);
        expect(first.stopped).toBe(true);
        expect(first.sent).toHaveLength(1); // the model is not asked again

        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
        expect(picturesIn(request)).toEqual([url('att_cat')]);
        // Byte for byte what the stopped run had sent, and then its own work.
        expect(JSON.stringify(request.slice(0, 2))).toBe(JSON.stringify(first.sent[0]));
        expect(request[2]).toMatchObject({ role: 'assistant', content: 'I look.', tool_calls: [{ name: 'look_up', args: { q: 'cats' } }] });
        expect(request[3]).toMatchObject({ role: 'tool', content: 'found cats' });
        expect(request[4].content.endsWith('\nWhich colour?')).toBe(true);
        expect(request).toHaveLength(5);
        expect(allText(request)).not.toContain('omitted');
      });

      it('stopped while the model writes: its text is there once, as unfinished', async () => {
        const chat = openChat(inOrder);
        chat.say(task, [image('att_cat')]);
        const first = await chat.run([{ text: WRITTEN, hang: interrupt(chat, 'run_1', ['Which colour?']) }], { config: TOOLS });
        expect(first.output).toBe(WRITTEN); // the person has seen it

        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
        expect(JSON.stringify(request.slice(0, 2))).toBe(JSON.stringify(first.sent[0]));
        expect(request[2].role).toBe('assistant');
        expect(request[2].content).toMatch(/^On the photo[\s\S]+\[Unfinished: [^\]]+\]$/);
        expect(count(allText(request), WRITTEN)).toBe(1);
        expect(count(allText(request), 'Which colour?')).toBe(1);
      });

      it('stopped before a word was said: the messages follow each other, there is nothing to give notice of', async () => {
        const chat = openChat(inOrder);
        chat.say(task, [image('att_cat')]);
        const first = await chat.run([{ hang: interrupt(chat, 'run_1', ['Which colour?']) }], { config: TOOLS });
        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
        expect(chatOf(request)).toEqual([{ ...first.sent[0][1], content: [...first.sent[0][1].content, { type: 'text', text: `${task ? '\n\n' : ''}Which colour?` }] }]);
      });

      it('a step with retries is not begun again while the run is stopped', async () => {
        const config = { ...TOOLS, errorHandling: { retry: 2, retryDelay: 5, onError: 'fallback', fallbackValue: 'Sorry.' } };
        const chat = openChat(inOrder);
        chat.say(task, [image('att_cat')]);
        const first = await chat.run([{ calls: [lookUp('cats')] }, { text: WRITTEN, hang: interrupt(chat, 'run_1', ['Which colour?']) }], { config });
        expect(first.sent).toHaveLength(2);
        expect(first.answer).toBeUndefined();
        const { sent: [request] } = await chat.run(ANSWER, { config, previous: 'run_1' });
        expect(picturesIn(request)).toEqual([url('att_cat')]);
        expect(allText(request)).toContain('found cats');
        expect(allText(request)).toContain(WRITTEN);
      });
    });

    describe('several interruptions in a row', () => {
      it('two: all messages in order, all results, all pictures, each once; every request begins with the one before', async () => {
        const chat = openChat(inOrder);
        chat.say(TASK, [image('att_cat')]);
        const one = await chat.run([{ calls: [lookUp('cats')] }, { text: WRITTEN, hang: interrupt(chat, 'run_1', ['And this one?', [image('att_dog')]]) }], { config: TOOLS });
        const two = await chat.run([{ calls: [lookUp('dogs')] }, { text: 'A dog, and', hang: interrupt(chat, 'run_2', ['Which is older?']) }], { config: TOOLS, previous: 'run_1' });
        const three = await chat.run(ANSWER, { config: TOOLS, previous: 'run_2' });

        const request = three.sent[0];
        const text = allText(request);
        const parts = [TASK, 'found cats', WRITTEN, 'And this one?', 'found dogs', 'A dog, and', 'Which is older?'];
        expect(parts.map((part) => count(text, part))).toEqual(parts.map(() => 1));
        expect([...parts].sort((a, b) => text.indexOf(a) - text.indexOf(b))).toEqual(parts);
        expect(picturesIn(request)).toEqual([url('att_cat'), url('att_dog')]);
        for (const [before, after] of [[one, two], [two, three]]) {
          const last = before.sent.at(-1)!;
          expect(JSON.stringify(after.sent[0].slice(0, last.length))).toBe(JSON.stringify(last));
        }
        expect(looked).toEqual(['cats', 'dogs']); // nothing done twice
      });

      it('three, the first two before anything was said', async () => {
        const chat = openChat(inOrder);
        chat.say(TASK, [image('att_cat')]);
        await chat.run([{ hang: interrupt(chat, 'run_1', ['', [image('att_dog')]]) }], { config: TOOLS });
        await chat.run([{ hang: interrupt(chat, 'run_2', ['Compare them.']) }], { config: TOOLS, previous: 'run_1' });
        await chat.run([{ calls: [lookUp('pets')] }, { hang: interrupt(chat, 'run_3', ['Briefly.']) }], { config: TOOLS, previous: 'run_2' });
        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_3' });
        expect(chatOf(request).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
        expect(textOf(request[1])).toBe(`<image_url>${TASK}<image_url>\n\nCompare them.`.replace('\n\nCompare', 'Compare'));
        expect(picturesIn(request)).toEqual([url('att_cat'), url('att_dog')]);
        expect(textOf(request[4]).endsWith('\nBriefly.')).toBe(true);
      });

      it('a run that was stopped before it got to its step loses nothing', async () => {
        const chat = openChat(inOrder);
        chat.say(TASK, [image('att_cat')]);
        whileLooking(interrupt(chat, 'run_1', ['Which colour?']));
        await chat.run([{ calls: [lookUp('cats')] }], { config: TOOLS });
        whileLooking(undefined);
        await chat.begin('run_never', 'run_1');
        chat.say('And how old?');
        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_never' });
        expect(picturesIn(request)).toEqual([url('att_cat')]);
        expect(allText(request)).toContain('found cats');
        expect(textOf(request.at(-1)).endsWith('\nWhich colour?\n\nAnd how old?')).toBe(true);
        expect(count(allText(request), 'Which colour?')).toBe(1);
      });

      it('the next message was already stored when the second run read the history', async () => {
        const chat = openChat(inOrder);
        chat.say(TASK, [image('att_cat')]);
        whileLooking(interrupt(chat, 'run_1', ['Which colour?'], ['And how old?']));
        await chat.run([{ calls: [lookUp('cats')] }], { config: TOOLS });
        whileLooking(undefined);
        await chat.run([{ hang: () => chat.steer('run_2') }], { config: TOOLS, previous: 'run_1' });
        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_2' });
        for (const said of ['Which colour?', 'And how old?']) expect(count(allText(request), said)).toBe(1);
      });

      it('the same words twice are two messages', async () => {
        const chat = openChat(inOrder);
        chat.say('Hello?');
        await chat.run([{ hang: interrupt(chat, 'run_1', ['Hello?']) }], { config: TOOLS });
        const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
        expect(chatOf(request).map(textOf)).toEqual(['Hello?\n\nHello?']);
      });
    });

    it('an earlier conversation stays as it was, and only the new message is added', async () => {
      const chat = openChat(inOrder);
      chat.say('Hi', [image('att_old')]);
      await chat.run([{ text: 'Hello.' }], { config: TOOLS });
      chat.say(TASK, [image('att_cat')]);
      const first = await chat.run([{ calls: [lookUp('cats')] }, { hang: interrupt(chat, 'run_2', ['Which colour?']) }], { config: TOOLS });
      const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_2' });
      expect(JSON.stringify(request.slice(0, 6))).toBe(JSON.stringify(first.sent[1]));
      expect(request).toHaveLength(7);
      expect(picturesIn(request)).toEqual([url('att_old'), url('att_cat')]);
    });
  });
}

describe('what a stopped turn leaves behind', () => {
  it('a tool call that had not begun is not made, and the next run knows that', async () => {
    const chat = openChat();
    chat.say('Look both up');
    whileLooking(interrupt(chat, 'run_1', ['Stop']));
    await chat.run([{ calls: [lookUp('one'), lookUp('two')] }], { config: TOOLS });
    whileLooking(undefined);
    expect(looked).toEqual(['one']);
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
    expect(request.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['found one', NOT_STARTED_TOOL_RESULT]);
  });

  it('a tool that fails while the run is stopped does not take the rest along', async () => {
    const chat = openChat();
    chat.say('Look it up');
    whileLooking((q) => { if (q === 'two') { interrupt(chat, 'run_1', ['Stop'])(); throw new Error('the site is down'); } });
    await chat.run([{ calls: [lookUp('one')] }, { calls: [lookUp('two')] }], { config: TOOLS });
    whileLooking(undefined);
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
    const results = request.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(results[0]).toBe('found one');
    expect(results[1]).toContain('the site is down');
  });

  it('a tool that does not end holds nothing up: what was finished before it is saved', async () => {
    const chat = openChat();
    chat.say('Look it up');
    let reached = () => {};
    const slow = new Promise<void>((resolve) => { reached = resolve; });
    whileLooking((q) => { if (q === 'two') { reached(); return new Promise<void>(() => {}); } });
    void chat.run([{ calls: [lookUp('one')] }, { calls: [lookUp('two')] }], { config: TOOLS }, 'run_stuck');
    await slow;
    chat.say('Never mind');
    chat.cancel('run_stuck');
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_stuck' });
    expect(request.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['found one', INTERRUPTED_TOOL_RESULT]);
  });

  it('a stream that ends without an error when it is cancelled is unfinished all the same', async () => {
    const chat = openChat(true);
    chat.say(TASK);
    const first = await chat.run([{ text: WRITTEN, hang: interrupt(chat, 'run_1', ['Go on']), quiet: true, calls: [lookUp('half a word')] }], { config: TOOLS });
    expect([first.stopped, looked]).toEqual([true, []]);
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
    expect(chatOf(request).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(request[2].tool_calls).toBeUndefined();
    expect(request[2].content).toMatch(/\[Unfinished: /);
  });

  it('nothing but white space is no answer: no empty message', async () => {
    const chat = openChat(true);
    chat.say(TASK);
    await chat.run([{ calls: [lookUp('cats')] }, { text: ' \n', hang: interrupt(chat, 'run_1', ['Go on']) }], { config: TOOLS });
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
    expect(request.filter((m) => !textOf(m).trim() && !m.tool_calls)).toEqual([]);
    expect(chatOf(request).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
  });

  it('what the agent said along with a tool call is kept', async () => {
    const chat = openChat();
    chat.say(TASK);
    whileLooking(interrupt(chat, 'run_1', ['Stop']));
    const first = await chat.run([{ calls: [{ name: 'look_up', args: { q: 'cats', message_user: 'I am looking for cats.' } }] }], { config: TOOLS });
    whileLooking(undefined);
    expect(first.output).toBe('I am looking for cats.');
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_1' });
    expect(JSON.stringify(request)).toContain('I am looking for cats.');
  });

  it('a second try of the new run still has it, a finished step leaves nothing', async () => {
    const config = { ...TOOLS, errorHandling: { retry: 1, retryDelay: 5 } };
    const chat = openChat();
    chat.say(TASK, [image('att_cat')]);
    whileLooking(interrupt(chat, 'run_1', ['Which colour?']));
    await chat.run([{ calls: [lookUp('cats')] }], { config });
    whileLooking(undefined);
    const second = await chat.run([{ fail: new Error('overloaded') }, ...ANSWER], { config, previous: 'run_1' });
    expect(second.answer).toBe('Black.');
    expect(second.sent[1]).toEqual(second.sent[0]);
    for (const runId of ['run_1', 'run_2']) expect(await loadStepResume(chat.redis, runId, 'respond#0')).toBeNull();
  });
});

describe('pictures of a saved transcript', () => {
  /** Two photos with an answer between them; stopped at work on the second. */
  const stopped = async (config: Any = TOOLS) => {
    const chat = openChat();
    chat.say('one', [image('att_1')]);
    await chat.run([{ text: 'Nice.' }], { config });
    chat.say('two', [image('att_2')]);
    whileLooking(interrupt(chat, 'run_2', ['Which colour?']));
    await chat.run([{ calls: [lookUp('cats')] }], { config });
    whileLooking(undefined);
    return chat;
  };

  it('historyImages holds for them, too', async () => {
    const { sent: [request] } = await (await stopped()).run(ANSWER, { config: { ...TOOLS, historyImages: 1 }, previous: 'run_2' });
    expect(picturesIn(request)).toEqual([url('att_2')]);
    expect(textOf(request[1])).toContain('attachmentId att_1, not shown here; view_image opens it');
  });

  it('and historyImageBytes', async () => {
    const size = picture('att_2').length;
    const { sent: [request] } = await (await stopped()).run(ANSWER, { config: { ...TOOLS, historyImageBytes: size + 1 }, previous: 'run_2' });
    expect(picturesIn(request)).toEqual([url('att_2')]);
  });

  it('a deleted one is a line', async () => {
    const chat = await stopped();
    hub.gone.add('att_2');
    const { sent: [request] } = await chat.run(ANSWER, { config: TOOLS, previous: 'run_2' });
    expect(picturesIn(request)).toEqual([url('att_1')]);
    expect(allText(request)).toContain('attachmentId att_2, not shown here');
  });

  it('each is asked for once, and none is kept in Redis', async () => {
    const chat = await stopped();
    expect(JSON.stringify([...chat.redis.hashes.values()].map((h: Any) => [...h]))).not.toContain('base64');
    hub.asked.length = 0;
    await chat.run(ANSWER, { config: TOOLS, previous: 'run_2' });
    expect(hub.asked.sort()).toEqual(['att_1', 'att_2']);
  });

  it('a photo the agent had opened itself is shown again', async () => {
    const chat = openChat();
    chat.say('What is on att_far?');
    const config = { ...TOOLS, historyImages: 5 };
    const first = await chat.run([
      { calls: [{ name: 'view_image', args: { attachmentId: 'att_far' } }] }, { hang: interrupt(chat, 'run_1', ['Briefly.']) },
    ], { config });
    expect(picturesIn(first.sent[1])).toEqual([url('att_far')]);
    const { sent: [request] } = await chat.run(ANSWER, { config, previous: 'run_1' });
    expect(JSON.stringify(request.slice(0, 5))).toBe(JSON.stringify(first.sent[1]));
  });
});

it('a step whose prompt is one text, not the history: the photo of the stopped run is there as well', async () => {
  const config = { ...TOOLS, userPrompt: 'Task: {{state.data.input.message}}' };
  const chat = openChat();
  chat.say(TASK, [image('att_cat')]);
  whileLooking(interrupt(chat, 'run_1', ['Which colour?']));
  const first = await chat.run([{ calls: [lookUp('cats')] }], { config });
  whileLooking(undefined);
  const { sent: [request] } = await chat.run(ANSWER, { config, previous: 'run_1' });
  expect(picturesIn(request)).toEqual([url('att_cat')]);
  expect(JSON.stringify(request.slice(0, 2))).toBe(JSON.stringify(first.sent[0]));
  expect(textOf(request.at(-1)).endsWith('\nTask: Which colour?')).toBe(true);
});

describe('an agent without tools goes on from the history', () => {
  it.each([['a long text', TASK], ['no text', '']])('photo with %s: the picture, and all that was written', async (_name, task) => {
    const chat = openChat(true);
    chat.say(task, [image('att_cat')]);
    const first = await chat.run([{ text: WRITTEN, hang: interrupt(chat, 'run_1', ['Which colour?']) }]);
    expect(first.stored).toMatchObject([{ content: WRITTEN, metadata: { kind: 'interrupted' } }]);
    const { sent: [request] } = await chat.run(ANSWER, { previous: 'run_1' });
    expect(JSON.stringify(request.slice(0, 2))).toBe(JSON.stringify(first.sent[0]));
    expect(chatOf(request).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(request[2].content).toMatch(/^\[Note: This turn was interrupted/);
    expect(request[2].content).toContain(WRITTEN);
    expect(request[3].content).toBe('Which colour?');
  });

  it('stopped before a word was said: no empty message', async () => {
    const chat = openChat(true);
    chat.say(TASK);
    await chat.run([{ hang: interrupt(chat, 'run_1', ['Which colour?']) }]);
    const { sent: [request] } = await chat.run(ANSWER, { previous: 'run_1' });
    expect(request[2].content).toBe('[Note: This turn was interrupted by the user while executing. Nothing was written or finished before that. ]');
  });
});

describe('the notice', () => {
  it('says that the newest message decides, and what can happen with the task', () => {
    const notice = noticeFor('One word only.');
    expect(notice).toMatch(/newest message decides[^.]*unfinished task: go on with it, change it or drop it/);
    expect(notice).toMatch(/decides how you answer/);
    expect(notice).not.toMatch(/say what is left/); // the newest message may not want that
    expect(notice.startsWith(INTERRUPT_NOTICE_TAG)).toBe(true);
    expect(notice.length).toBeLessThan(460);
  });
});

// ── On the wire ──────────────────────────────────────────────────────────────

/** A tool call, as each provider answers it. */
const TOOL_CALL: Record<string, Any> = {
  openai: { id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: 'I look.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look_up', arguments: '{"q":"cats"}' } }] } }] },
  anthropic: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'I look.' }, { type: 'tool_use', id: 'toolu_1', name: 'look_up', input: { q: 'cats' } }] },
  google: { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'I look.' }, { functionCall: { name: 'look_up', args: { q: 'cats' } }, thoughtSignature: 'c2lnbmVk' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } },
};

describe('on the wire', () => {
  it.each([
    ['openai', { provider: 'openai', model: 'gpt-5.2' }], ['openai', { provider: 'custom', model: 'some-model', endpoint: 'http://models.test/v1' }],
    ['anthropic', { provider: 'anthropic', model: 'claude-sonnet-4-5' }], ['google', { provider: 'google', model: 'gemini-2.5-flash' }],
  ])('%s, %o: the new request begins with the last one of the stopped run', async (shape, neuron) => {
    const chat = openChat();
    const config = { tools: ['view_image', 'look_up'] };
    const requests: Record<string, Any[]> = { stopped: [], next: [] };
    let run = 'stopped';
    vi.stubGlobal('fetch', vi.fn(async (to: Any, init: Any) => {
      if (String(to).startsWith('http://hub.test')) return hubFetch(to);
      requests[run].push(JSON.parse(init.body));
      if (run === 'stopped' && requests.stopped.length === 1) return new Response(JSON.stringify(TOOL_CALL[shape]), { status: 200, headers: { 'content-type': 'application/json' } });
      if (run === 'stopped') {
        interrupt(chat, 'run_1', ['Which colour?'])();
        throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
      }
      return new Response('{"error":{"message":"stop here"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    }));
    const client = NeuronRegistry.prototype.createModel.call({} as Any, { id: 'n', endpoint: '', apiKey: 'k', maxTokens: 16, ...neuron } as Any);
    chat.say(TASK, [image('att_cat')]);
    await chat.run([], { config, neuron, client });
    run = 'next';
    await chat.run([], { config, neuron, client, previous: 'run_1' });

    const bodies = [requests.stopped[1], requests.next[0]];
    const [before, after] = bodies.map((b) => ({ system: b.system ?? b.systemInstruction, tools: b.tools, list: b.messages ?? b.contents }));
    expect(JSON.stringify(before.list)).toContain(picture('att_cat').toString('base64'));
    // Where the cache ends for one request it has not ended for the next: the marks are no content.
    const bare = (x: Any) => JSON.stringify(x, (k, v) => (k === 'cache_control' ? undefined : v));
    expect(bare(after.list.slice(0, before.list.length))).toBe(bare(before.list));
    expect(after.list.length).toBe(before.list.length + 1);
    expect(bare([after.system, after.tools])).toBe(bare([before.system, before.tools]));
    expect(bodies[1].prompt_cache_key).toBe(bodies[0].prompt_cache_key);
  });
});

describe.skipIf(!existsSync(path.join(DIST, 'functions/run.js')))('whole runs, one after the other', () => {
  const setUp = () => {
    const engine = loadEngine();
    const redis = memoryRedis();
    const asked: Any[][] = [];
    const step = { type: 'neuron', config: { neuronId: 'n', userPrompt: '{{state.data.query.message}}', outputField: 'data.response', stream: true, tools: ['slow_look'], errorHandling: { retry: 2, retryDelay: 5 } } };
    const run = (runId: string, message: string, answer: (options: Any) => Any, options: Any = {}) =>
      engine.run([graph('chat', [[step]])], { runId, conversationId: 'conv-1', stream: true, ...options }, { message }, {
        redis, neuronRegistry: {
          getConfig: async () => ({ provider: 'openai', model: 'gpt-4o' }), getModel: async () => ({ bindTools: () => ({}) }),
          callNeuron: async (_n: string, _u: string, messages: Any[], o: Any) => { asked.push([...messages]); return answer(o); },
        },
      });
    return { engine, redis, asked, run };
  };
  const call = { content: '', tool_calls: [{ id: 'c1', name: 'slow_look', args: {} }] };

  it('steered while a tool runs: it ends as interrupted, and the next one has the result', async () => {
    const { engine, asked, run } = setUp();
    engine.probe('slow_look', async () => { engine.runControlRegistry.requestGracefulStop('run-1', 'steered'); await new Promise((r) => setTimeout(r, 30)); return 'a black cat'; });
    const first = await run('run-1', 'Look at it', () => call);
    expect(first.status).toBe('interrupted');
    const second = await run('run-2', 'Which colour?', () => ({ content: 'Black.' }), { resumeFromRunId: 'run-1' });
    expect([second.status, second.content]).toEqual(['completed', 'Black.']);
    expect(asked).toHaveLength(2);
    const said = asked[1].map((m: Any) => m.content);
    expect(said).toContain('Look at it');
    expect(JSON.stringify(said)).toContain('a black cat');
    expect(said.at(-1).endsWith('\nWhich colour?')).toBe(true);
  });

  it('cancelled while a tool does not end: the run is over at once, and what was finished is not lost', async () => {
    const { engine, asked, run } = setUp();
    let looks = 0;
    engine.probe('slow_look', async () => {
      if (++looks === 1) return 'a black cat';
      setTimeout(() => engine.runControlRegistry.cancel('run-3', 'steer grace expired', { keepJobs: true }), 5);
      return new Promise(() => {});
    });
    const began = Date.now();
    const first = await run('run-3', 'Look at it', () => call);
    expect(first.status).toBe('interrupted');
    expect(Date.now() - began).toBeLessThan(2_000);
    await run('run-4', 'Which colour?', () => ({ content: 'Black.' }), { resumeFromRunId: 'run-3' });
    const results = asked.at(-1)!.filter((m: Any) => m._getType?.() === 'tool').map((m: Any) => m.content);
    expect(results).toEqual([expect.stringContaining('a black cat'), INTERRUPTED_TOOL_RESULT]);
  });
});
