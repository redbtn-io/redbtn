/**
 * An agent sees the pictures of earlier messages.
 *
 * The whole way a chat turn takes, with the real functions: the stored
 * conversation document -> MemoryManager -> get_context_history -> the context
 * node's concat -> the neuron step. Only the ends are stand-ins: the database
 * and the hub (fetch), and the model, which records exactly what it was sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import mongoose from 'mongoose';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const CONV = 'cccccccccccccccccccccccc';
let stored: Any[] = [];

vi.mock('ioredis', () => {
  class Redis {
    on() { return this; }
    async get() { return null; }
    pipeline() { const p: Any = { exec: async () => [] }; for (const k of ['del', 'rpush', 'sadd', 'expire']) p[k] = () => p; return p; }
  }
  return { default: Redis, Redis };
});

import getContextTool from '../../src/lib/tools/native/get-context';
import nowTool from '../../src/lib/tools/native/now';
import viewImageTool from '../../src/lib/tools/native/view-image';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { executeTransform } from '../../src/lib/nodes/universal/executors/transformExecutor';
import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';
import { forgetFailedPictures } from '../../src/lib/nodes/universal/executors/attachmentImages';

/** The database: one conversation of two people. */
const db = {
  collection: () => ({
    findOne: async () => ({
      _id: CONV, userId: 'user_a', messages: structuredClone(stored),
      participants: [{ userId: 'user_a', role: 'owner', displayName: 'Alice' }, { userId: 'user_b', role: 'member', displayName: 'Bob' }],
    }),
  }),
};

// ── The hub ──────────────────────────────────────────────────────────────────

/** A different picture for every id; `side` makes it heavier (noise does not compress). */
function picture(id: string, side = 2): Buffer {
  const png = new PNG({ width: side, height: side });
  let seed = [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7);
  for (let i = 0; i < png.data.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    png.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
  }
  return PNG.sync.write(png);
}
const dataUrl = (id: string, side?: number) => `data:image/png;base64,${picture(id, side).toString('base64')}`;

const hub = { gone: new Set<string>(), files: new Map<string, Buffer>(), side: 2, asked: [] as Array<{ id: string; user: string }>, open: 0, mostOpen: 0 };
const hubFetch = async (url: Any, init: Any) => {
  const id = String(url).match(/^http:\/\/hub\.test\/api\/v1\/attachments\/(.+)$/)?.[1];
  if (!id) throw new Error(`unexpected request: ${url}`);
  hub.asked.push({ id, user: init.headers['x-on-behalf-of-user'] });
  hub.mostOpen = Math.max(hub.mostOpen, ++hub.open);
  await new Promise((r) => setTimeout(r, 5));
  hub.open--;
  return hub.gone.has(id)
    ? new Response('{}', { status: 404 })
    : new Response(new Uint8Array(hub.files.get(id) ?? picture(id, hub.side)), { status: 200 });
};

// ── The conversation ─────────────────────────────────────────────────────────

let clock = 0;
const image = (id: string) => ({
  attachmentId: id, kind: 'image', mimeType: 'image/png', filename: `${id}.png`, size: 1000,
  url: `/api/v1/attachments/${id}`, caption: null,
});
const user = (content: string, attachments?: Any[], senderId = 'user_a') =>
  ({ id: `m${++clock}`, role: 'user', content, senderId, timestamp: new Date(clock * 1000), ...(attachments ? { attachments } : {}) });
const agent = (content: string, attachments?: Any[]) =>
  ({ id: `m${++clock}`, role: 'assistant', content, timestamp: new Date(clock * 1000), ...(attachments ? { attachments } : {}) });

// The registry loads its built-in tools as compiled files, which a test has not got.
getNativeRegistry().register('view_image', viewImageTool);
getNativeRegistry().register('now', nowTool);

// ── One turn ─────────────────────────────────────────────────────────────────

interface TurnOptions {
  /** The message that started the run, if it is not the last one stored. */
  current?: Any;
  neuron?: Any;
  neuronId?: string;
  config?: Any;
  state?: Any;
  /** The model: gets the messages and the number of the call, returns an answer or throws. */
  model?: (messages: Any[], call: number) => Any;
  /** Instead of `model`: the client the engine really uses. */
  client?: Any;
}
let conversation = 0;
const VISION = { provider: 'google', model: 'gemini-2.5-flash' };

/** Run the agent on the stored conversation; the last stored message started the run. */
async function turn(messages: Any[], { current, neuron = VISION, neuronId = 'n', config = {}, state: extra = {}, model, client }: TurnOptions = {}) {
  stored = messages;
  const last = current ?? messages[messages.length - 1];
  const sent: Any[][] = [];
  const state: Any = {
    userId: 'user_a',
    parameters: {},
    ...extra,
    neuronRegistry: {
      getConfig: async () => neuron,
      getModel: async () => client ?? { bindTools: () => ({}), withStructuredOutput: () => ({}) },
      callNeuron: async (id: Any, by: Any, list: Any[], options: Any) => {
        sent.push(JSON.parse(JSON.stringify(list)));
        if (client) return NeuronRegistry.prototype.callNeuron.call({} as Any, id, by, list as Any, options);
        const answer = model?.(sent[sent.length - 1], sent.length) ?? { content: 'ok' };
        return options.stream ? (async function* () { yield answer; })() : answer;
      },
    },
    data: {
      runId: 'run_history_pictures',
      userId: 'user_a',
      conversationId: `conv_${conversation}`,
      input: { message: last.content, attachments: extra.trigger ? [] : last.attachments ?? [] },
      _trigger: extra.trigger,
      messages: [{ role: 'user', content: last.content }],
    },
  };
  const loaded = await getContextTool.handler({ conversationId: CONV, format: 'llm' }, { state, publisher: null } as Any);
  expect(loaded.isError).toBeFalsy();
  state.data.contextMessages = JSON.parse(loaded.content[0].text as string);
  const joined: Any = await executeTransform(
    { operation: 'concat', inputField: 'data.contextMessages', concatWith: 'data.messages', outputField: 'data.messages', fallbackToConcat: true } as Any,
    state,
  );
  state.data.messages = joined['data.messages'];
  const result = await executeNeuron({
    neuronId, systemPrompt: 'You are an assistant.', userPrompt: '{{state.data.messages}}', outputField: 'data.out', ...config,
  } as Any, state);
  if (!model) expect(sent).toHaveLength(1);
  for (const list of sent) expect(blankParts(list)).toEqual([]);
  return { messages: sent[sent.length - 1].slice(1), sent, state, result };
}

const pixels = (id: string, side?: number) => ({ type: 'image_url', image_url: { url: dataUrl(id, side) } });
const text = (value: string) => ({ type: 'text', text: value });
const blankParts = (messages: Any[]) =>
  messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: Any) => p.type === 'text' && !p.text.trim());
const said = (m: Any) => ({ role: m.role ?? (m.type === 'human' ? 'user' : m.type), content: m.content });
const picturesIn = (messages: Any[]) =>
  messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: Any) => p.type === 'image_url').map((p: Any) => p.image_url.url);

beforeEach(() => {
  clock = 0;
  conversation++;
  forgetFailedPictures();
  Object.assign(hub, { gone: new Set(), files: new Map(), side: 2, asked: [], open: 0, mostOpen: 0 });
  vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1 as never);
  (mongoose.connection as Any).db = db;
  vi.stubEnv('WEBAPP_URL', 'http://hub.test');
  vi.stubEnv('INTERNAL_SERVICE_KEY', 'service-key');
  vi.stubGlobal('fetch', vi.fn(hubFetch));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); (mongoose.connection as Any).db = undefined; });

const PATHS: Array<[string, Any]> = [
  ['without tools', { stream: true }],
  ['with tools', { tools: ['view_image', 'now'] }],
];

for (const [path, config] of PATHS) {
  describe(`pictures of earlier messages (${path})`, () => {
    it('keeps the exact model prefix across turns, leaving the stored and visible text alone', async () => {
      const state = { graphConfig: { messageTimes: { enabled: true, defaultTimeZone: 'America/New_York' } } };
      const first = { ...user('cat', [image('att_cat')]), timestamp: new Date('2027-01-01T19:20:00Z') };
      const history = [first, { ...agent('ok'), timestamp: new Date('2027-01-01T19:21:00Z') },
        { ...user('more'), timestamp: new Date('2027-01-02T05:00:00Z') }];
      const original = structuredClone(history);
      const before = await turn([first], { config, state });
      const after = await turn(history, { config, state });
      expect(JSON.stringify(after.sent[0].slice(0, 2))).toBe(JSON.stringify(before.sent[0]));
      expect(after.sent[0][0].content).toContain('Do not copy');
      expect(after.sent[0][0].content).not.toContain('Jan');
      expect(after.messages.map(said)).toEqual([
        { role: 'user', content: [text('[Fri, Jan 1, 2:20 PM]'), pixels('att_cat'), text('cat')] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: '[Sat, Jan 2, 12:00 AM] more' },
      ]);
      expect(history).toEqual(original);
      expect(after.result['data.out']).toBe('ok');
      expect(JSON.stringify(after.state.data)).not.toContain('[Fri,');
    });

    it('does not invent a time or change a disabled request', async () => {
      const history = [{ ...user('a'), timestamp: undefined }, user('b')];
      const enabled = await turn(history, { config: { ...config, messageTimes: { enabled: true } } });
      expect(enabled.messages.map(said)).toEqual([{ role: 'user', content: 'a\n\n[Thu, Jan 1, 12:00 AM] b' }]);
      for (const settings of [{}, { enabled: false }]) {
        const off = await turn(history, { config: { ...config, messageTimes: settings } });
        expect(JSON.stringify(off.sent[0])).toBe(JSON.stringify([
          { role: 'system', content: 'You are an assistant.' }, { role: 'user', content: 'a\n\nb', name: 'Alice' },
        ]));
      }
    });

    it('photo, then question', async () => {
      const { messages } = await turn([user('my cat', [image('att_cat')]), agent('Nice.'), user('Which colour is it?')], { config });
      expect(messages.map(said)).toEqual([
        { role: 'user', content: [pixels('att_cat'), text('my cat')] },
        { role: 'assistant', content: 'Nice.' },
        { role: 'user', content: 'Which colour is it?' },
      ]);
      expect(hub.asked).toEqual([{ id: 'att_cat', user: 'user_a' }]);
    });

    it('photo without a caption, question sent right after it', async () => {
      const { messages } = await turn([user('', [image('att_cat')]), user('Which colour is it?')], { config });
      expect(messages.map(said)).toEqual([{ role: 'user', content: [pixels('att_cat'), text('Which colour is it?')] }]);
    });

    it('a question sent while the photo is being answered: the answer is behind the photo, the question comes once', async () => {
      const [photo, question] = [user('', [image('att_cat')]), user('Saw this?')];
      const answer = { ...agent('Nice cat.'), timestamp: photo.timestamp };
      const { messages } = await turn([photo, question, answer], { current: question, config });
      const expected = [
        { role: 'user', content: [pixels('att_cat')] },
        { role: 'assistant', content: 'Nice cat.' },
        { role: 'user', content: 'Saw this?' },
      ];
      expect(messages.map(said)).toEqual(expected);
      // The next turn begins with what this one was sent.
      const next = await turn([photo, question, answer, agent('Yes, a cat.'), user('Which colour?')], { config });
      expect(next.messages.slice(0, 3).map(said)).toEqual(expected);
    });

    it('two photos sent at once, a run for each: the photo of the run comes last, both are there once', async () => {
      const [first, second] = [user('', [image('att_1')]), user('', [image('att_2')], 'user_b')];
      const { messages } = await turn([user('hi'), agent('Hello.'), first, second], { current: first, config });
      expect(picturesIn(messages)).toEqual([dataUrl('att_2'), dataUrl('att_1')]);
    });

    it('two photos and a question about the first: each with its own message', async () => {
      const { messages } = await turn([
        user('', [image('att_1')]), agent('A cat.'), user('and this', [image('att_2')]), agent('A dog.'), user('What was on the first?'),
      ], { config });
      expect(messages.map(said)).toEqual([
        { role: 'user', content: [pixels('att_1')] },
        { role: 'assistant', content: 'A cat.' },
        { role: 'user', content: [pixels('att_2'), text('and this')] },
        { role: 'assistant', content: 'A dog.' },
        { role: 'user', content: 'What was on the first?' },
      ]);
      expect(hub.mostOpen).toBe(2); // at the same time
    });

    it('the picture of this message is sent once, with this message', async () => {
      const { messages } = await turn([user('', [image('att_1')]), agent('A cat.'), user('and this?', [image('att_2')])], { config });
      expect(messages.map(said)).toEqual([
        { role: 'user', content: [pixels('att_1')] },
        { role: 'assistant', content: 'A cat.' },
        { role: 'user', content: [pixels('att_2'), text('and this?')] },
      ]);
    });

    it('photo with a caption, question sent right after it: no part without text', async () => {
      const { messages } = await turn([user('my cat', [image('att_cat')]), user('Which colour is it?')], { config });
      expect(messages.map(said)).toEqual([{ role: 'user', content: [pixels('att_cat'), text('my cat'), text('\n\nWhich colour is it?')] }]);
    });

    it('a group: a photo without text is there once', async () => {
      const { messages } = await turn([user('hi', undefined, 'user_b'), agent('Hello.'), user('', [image('att_1')])], { config });
      expect(messages.map(said)[2]).toEqual({ role: 'user', content: [pixels('att_1'), text('Alice: ')] });
    });

    it('a photo alone starts the run', async () => {
      const { messages } = await turn([user('hi'), agent('Hello.'), user('', [image('att_1')])], { config });
      expect(said(messages[2])).toEqual({ role: 'user', content: [pixels('att_1')] });
    });

    it('a deleted photo becomes a line and the rest still arrives', async () => {
      hub.gone.add('att_1');
      const { messages } = await turn([user('', [image('att_1')]), agent('A cat.'), user('', [image('att_2')]), agent('A dog.'), user('Compare them')], { config });
      expect(messages[0].content).toMatch(/^\[Attached image "att_1\.png", attachmentId att_1, not shown here.*\]$/);
      expect(messages[2].content).toEqual([pixels('att_2')]);
    });

    it('photos older than the window become a line, the recent ones stay', async () => {
      const chat = Array.from({ length: 11 }, (_, i) => [user('', [image(`att_${i + 1}`)]), agent(`answer ${i + 1}`)]).flat();
      const { messages } = await turn([...chat, user('And now?')], { config });
      expect(picturesIn(messages)).toEqual(['att_7', 'att_8', 'att_9', 'att_10', 'att_11'].map((id) => dataUrl(id)));
      expect(messages[0].content).toContain('attachmentId att_1,');
      expect(messages).toHaveLength(23);
      expect(hub.asked.map((a) => a.id)).not.toContain('att_1'); // not even loaded
    });

    it('a text-only model gets lines and no pixels, and nothing is loaded or described', async () => {
      const { messages } = await turn([user('', [image('att_1')]), agent('ok'), user('What was it?')], { config, neuron: { provider: 'ollama', model: 'llama3.1' } });
      expect(messages[0].content).toMatch(/^\[Attached image "att_1\.png", attachmentId att_1, not shown here\]$/);
      expect(picturesIn(messages)).toEqual([]);
      expect(hub.asked).toEqual([]);
    });

    it('two turns in a row: what was sent stays the beginning, byte for byte', async () => {
      // Every turn of a chat with more pictures than the window holds.
      const chat: Any[] = [];
      let before: string[] | null = null;
      const broken: number[] = [];
      for (let n = 1; n <= 26; n++) {
        chat.push(n % 3 === 0 ? user(`question ${n}`) : user(n % 2 ? '' : `photo ${n}`, [image(`att_${n}`)]));
        const { messages } = await turn(chat, { config });
        const now = messages.map((m) => JSON.stringify(said(m)));
        expect(picturesIn(messages).length).toBeLessThanOrEqual(10);
        if (before && JSON.stringify(now.slice(0, before.length)) !== JSON.stringify(before)) broken.push(n);
        before = now;
        chat.push(agent(`answer ${n}`));
      }
      // 18 pictures: 10 fit, the 11th drops down to 5, the 16th after that drops again.
      expect(broken).toEqual([16, 25]);
    });
  });
}

// ── A model that refuses the pictures ────────────────────────────────────────

const refusal = (status: number | undefined, message: string) => Object.assign(new Error(message), status ? { status } : {});
const hasPicture = (messages: Any[], id: string) => picturesIn(messages).includes(dataUrl(id));
/** Refuses every request with one of these pictures in it. */
const refuses = (ids: string[], error = refusal(400, 'Could not process image')) => (messages: Any[]) => {
  if (ids.some((id) => hasPicture(messages, id))) throw error;
};

const MORE_PATHS: Array<[string, Any]> = [
  ['tools, streamed', { tools: ['now'], stream: true, streamToolTurns: true }],
  ['structured output', { structuredOutput: { schema: { type: 'object' } } }],
];
for (const [path, config] of [...PATHS, ...MORE_PATHS]) {
  describe(`a provider refuses a picture of an earlier message (${path})`, () => {
    const chat = () => [user('my cat', [image('att_bad')]), agent('Nice.'), user('', [image('att_ok')]), agent('ok')];

    it('once more without them, and not again in this conversation', async () => {
      const messages = [...chat(), user('Which colour is it?')];
      const first = await turn(messages, { config, model: refuses(['att_bad']) });
      expect(first.sent).toHaveLength(2);
      expect(first.state.data).not.toHaveProperty('error');
      expect(picturesIn(first.messages)).toEqual([]);
      expect(first.messages).toHaveLength(5);
      // Plain text again: a model that cannot see may take nothing else.
      expect(first.messages[0].content).toContain('my cat');
      expect(first.messages[0].content).toContain('[Attached image "att_bad.png", attachmentId att_bad, not shown here]');

      hub.asked = [];
      const next = await turn([...messages, agent('Black.'), user('Sure?')], { config, model: refuses(['att_bad']) });
      expect(next.sent).toHaveLength(1);
      expect(picturesIn(next.messages)).toEqual([]);
      expect(next.messages[0].content).toBe('my cat\n[Attached image "att_bad.png", attachmentId att_bad, not shown here]');
      expect(hub.asked).toEqual([]);
    });

    it('a new picture still goes, now and in the turn after it', async () => {
      const messages = [...chat(), user('?')];
      await turn(messages, { config, model: refuses(['att_bad']) });
      messages.push(agent('ok'), user('and this', [image('att_new')]));
      const now = await turn(messages, { config, model: refuses(['att_bad']) });
      expect([now.sent.length, picturesIn(now.messages)]).toEqual([1, [dataUrl('att_new')]]);
      messages.push(agent('ok'), user('and?'));
      const next = await turn(messages, { config, model: refuses(['att_bad']) });
      expect([next.sent.length, picturesIn(next.messages)]).toEqual([1, [dataUrl('att_new')]]);
    });

    it('the picture of this message stays in, and fails as before when it is the bad one', async () => {
      const kept = await turn([...chat(), user('this', [image('att_now')])], { config, model: refuses(['att_bad']) });
      expect(kept.sent).toHaveLength(2);
      expect(picturesIn(kept.messages)).toEqual([dataUrl('att_now')]);

      let calls = 0;
      const bad = (messages: Any[]) => { calls++; refuses(['att_now'])(messages); };
      await expect(turn([user('this', [image('att_now')])], { config, model: bad })).rejects.toThrow('Could not process image');
      expect(calls).toBe(1);
    });

    it('when it was not the pictures, the error stays and they are sent again', async () => {
      conversation++;
      let calls = 0;
      const never = () => { calls++; throw refusal(400, 'max_tokens is too large'); };
      await expect(turn([...chat(), user('?')], { config, model: never })).rejects.toThrow('max_tokens is too large');
      expect(calls).toBe(2);
      expect(picturesIn((await turn([...chat(), user('?')], { config })).messages)).toHaveLength(2);
    });
  });
}

describe('what counts as refused', () => {
  const chat = () => [user('', [image('att_1')]), agent('ok'), user('?')];
  const calls = async (error: Error) => {
    let n = 0;
    await turn(chat(), { model: (messages) => { n++; refuses(['att_1'], error)(messages); } }).catch(() => undefined);
    return n;
  };

  it.each([
    [413, 'Request too large'], [415, 'Unsupported media type'], [422, 'Input should be a valid string'],
    [404, 'No endpoints found that support image input'], [500, 'image input is not supported - hint: you may need to provide the mmproj'],
    [undefined, 'some-model is not a multimodal model'], [500, 'this model does not support vision'],
  ])('%s %s: once more', async (status, message) => { expect(await calls(refusal(status, message))).toBe(2); });

  it.each([
    [401, 'invalid key'], [403, 'no access to vision models'], [429, 'image rate limit'], [404, 'model not found'], [500, 'internal error'],
    [503, 'llama3.2-vision is overloaded'], [undefined, 'fetch failed'],
  ])('%s %s: as before', async (status, message) => { expect(await calls(refusal(status, message))).toBe(1); });

  it('another model in the same conversation gets them again', async () => {
    await turn(chat(), { model: refuses(['att_1']) });
    expect(picturesIn((await turn(chat())).messages)).toEqual([]);
    expect(picturesIn((await turn(chat(), { neuronId: 'other' })).messages)).toHaveLength(1);
    conversation++;
    expect(picturesIn((await turn(chat())).messages)).toHaveLength(1);
  });

  it('pictures older than a refused one do not come back in its place', async () => {
    hub.side = 40;
    const old = Array.from({ length: 6 }, (_, i) => [user('', [image(`att_${i}`)]), agent('ok')]).flat();
    const historyImageBytes = Math.round(picture('att_0', 40).length * 5.5); // two of the six go
    const heavy = (messages: Any[]) => { if (picturesIn(messages).length) throw refusal(400, 'no'); };
    const first = await turn([...old, user('?')], { config: { historyImageBytes }, model: heavy });
    expect(picturesIn(first.sent[0]).length).toBeLessThan(6);
    expect((await turn([...old, user('?')], { config: { historyImageBytes }, model: heavy })).sent).toHaveLength(1);
  });

  it('keeps the first stamp through a tool call and an image retry', async () => {
    const { sent } = await turn(chat(), {
      config: { tools: ['now'], messageTimes: { enabled: true } },
      model: (messages, call) => {
        if (call === 1) return { content: '', tool_calls: [{ id: 'c1', name: 'now', args: {} }] };
        refuses(['att_1'], refusal(413, 'Request too large'))(messages);
      },
    });
    expect(sent).toHaveLength(3);
    expect(sent[1].slice(0, sent[0].length)).toEqual(sent[0]);
    expect(sent[2].slice(-2)).toEqual(sent[1].slice(-2));
    for (const list of sent) expect(JSON.stringify(list[1].content).match(/\[Thu,/g)).toHaveLength(1);
  });

  it('later in a tool loop: what the tools did stays, and is not done again', async () => {
    const { sent } = await turn(chat(), {
      config: { tools: ['now'] },
      model: (messages, call) => {
        if (call === 1) return { content: '', tool_calls: [{ id: 'c1', name: 'now', args: {} }] };
        refuses(['att_1'], refusal(413, 'Request too large'))(messages);
      },
    });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toHaveLength(sent[1].length);
    expect(sent[2].slice(-2)).toEqual(sent[1].slice(-2));
    expect(picturesIn(sent[2])).toEqual([]);
  });
});

describe('limits', () => {
  const chat = (n: number) => [...Array.from({ length: n }, (_, i) => [user('', [image(`att_${i + 1}`)]), agent('ok')]).flat(), user('?')];

  it('historyImages sets the number, also from a parameter; 0 switches it off', async () => {
    expect(picturesIn((await turn(chat(3), { config: { historyImages: 2 } })).messages)).toEqual([dataUrl('att_3')]);
    const four = { config: { historyImages: '{{parameters.pictures}}' }, state: { parameters: { pictures: 4 } } };
    expect(picturesIn((await turn(chat(4), four)).messages)).toHaveLength(4);
    expect(picturesIn((await turn(chat(5), four)).messages)).toHaveLength(2);
    hub.asked = [];
    const off = await turn(chat(3), { config: { historyImages: 0 } });
    expect(picturesIn(off.messages)).toEqual([]);
    expect(off.messages[0].content).toContain('att_1.png');
    expect(hub.asked).toEqual([]);
  });

  it('historyImages: 0 leaves the picture of this message alone', async () => {
    const { messages } = await turn([user('', [image('att_1')]), agent('ok'), user('this', [image('att_2')])], { config: { historyImages: 0 } });
    expect(picturesIn(messages)).toEqual([dataUrl('att_2')]);
  });

  it('historyImageBytes limits the total size of what is sent', async () => {
    hub.side = 40;
    const one = picture('att_1', 40).length;
    const { messages } = await turn(chat(4), { config: { historyImageBytes: Math.round(one * 3.5) } });
    expect(picturesIn(messages)).toEqual([dataUrl('att_4', 40)]);
    expect(picturesIn((await turn(chat(3), { config: { historyImageBytes: Math.round(one * 3.5) } })).messages)).toHaveLength(3);
    expect(picturesIn((await turn(chat(3), { config: { historyImageBytes: 0 } })).messages)).toEqual([]);
  });

  it('an album in one message stays together while it fits', async () => {
    const album = Array.from({ length: 8 }, (_, i) => image(`att_a${i}`));
    const { messages } = await turn([...chat(4).slice(0, -1), user('album', album), agent('ok'), user('the third?')]);
    expect(picturesIn(messages)).toEqual(album.map((a) => dataUrl(a.attachmentId)));
  });

  it('multimodal: false sends no picture at all, only lines', async () => {
    const { messages } = await turn([user('', [image('att_1')]), agent('ok'), user('this', [image('att_2')])], { config: { multimodal: false } });
    expect(picturesIn(messages)).toEqual([]);
    expect(messages[2].content).toBe('this\n[Attached image "att_2.png", attachmentId att_2, not shown here]');
  });
});

describe('a trigger that names its files by a foreign url', () => {
  const foreign = { kind: 'image', mimeType: 'image/png', filename: 'att_1.png', size: 9, url: 'https://cdn.test/att_1.png?sig=1' };
  const trigger = { state: { trigger: { metadata: { attachments: [foreign] } } } };

  it('the stored message has the same picture: it is sent once, whatever the limit', async () => {
    const chat = [user('look', [image('att_1')])];
    expect(picturesIn((await turn(chat, trigger)).messages)).toEqual([dataUrl('att_1')]);
    expect(picturesIn((await turn(chat, { ...trigger, config: { historyImages: 0 } })).messages)).toEqual([dataUrl('att_1')]);
  });

  it('the stored message does not know it: it goes with this message', async () => {
    expect(picturesIn((await turn([user('hi'), agent('ok'), user('look')], trigger)).messages)).toEqual([foreign.url]);
  });
});

describe('files that are not pictures', () => {
  const pdf = { attachmentId: 'att_pdf', kind: 'document', mimeType: 'application/pdf', filename: 'plan\n2027.pdf', url: '/api/v1/attachments/att_pdf' };

  it('are one short line at their place, now and in the next turn', async () => {
    const first = user('read this', [pdf, image('att_1')]);
    const now = await turn([first]);
    const line = '[Attached document "plan 2027.pdf", attachmentId att_pdf]';
    expect(now.messages[0].content).toEqual([pixels('att_1'), text(`read this\n${line}`)]);
    const next = await turn([first, agent('ok'), user('and?')]);
    expect(next.messages[0].content).toEqual(now.messages[0].content);
  });

  it('a picture the agent sent stays in the history as a line', async () => {
    const { messages } = await turn([user('draw a cat'), agent('', [image('att_drawn')]), user('bigger')]);
    expect(messages.map(said)[1]).toEqual({ role: 'assistant', content: '[Attached image "att_drawn.png", attachmentId att_drawn, not shown here]' });
  });

  it('names the tool that opens a picture only when the agent has it', async () => {
    const chat = [user('', [image('att_1'), pdf]), agent('ok'), user('?')];
    const withTool = (await turn(chat, { config: { tools: ['view_image'], historyImages: 0 } })).messages[0].content;
    expect(withTool).toContain('attachmentId att_1, not shown here; view_image opens it]');
    expect(withTool).toContain('attachmentId att_pdf]');
    expect((await turn(chat, { config: { tools: ['now'], historyImages: 0 } })).messages[0].content).not.toContain('view_image');
  });
});

describe('the line names the tool only when the tool can open the picture', () => {
  const HEIC = Buffer.from('00000024667479706865696300000000', 'hex');
  const line = async (file: Any, config: Any = { historyImages: 0 }) => {
    const { messages } = await turn([user('', [{ ...image('att_1'), ...file }]), agent('ok'), user('?')], { config: { tools: ['view_image'], ...config } });
    return messages[0].content as string;
  };

  it.each([
    ['a PNG', {}], ['a JPEG', { mimeType: 'image/jpeg', filename: 'a.jpg', size: 9_000_000 }], ['a small GIF', { mimeType: 'image/gif', filename: 'a.gif' }],
    ['a PNG known by its name', { mimeType: undefined, filename: 'Shot.PNG' }],
  ])('%s: yes', async (_name, file) => { expect(await line(file)).toContain('view_image opens it'); });

  it.each([
    ['a photo of an iPhone', { mimeType: 'image/heic', filename: 'IMG_1.HEIC' }], ['the same without a type', { mimeType: 'application/octet-stream', filename: 'IMG_1.HEIC' }],
    ['a large GIF', { mimeType: 'image/gif', filename: 'a.gif', size: 3_000_000 }], ['a large WebP', { mimeType: 'image/webp', filename: 'a.webp', size: 3_000_000 }],
    ['a huge file', { size: 30_000_000 }], ['nothing known', { mimeType: undefined, filename: undefined }],
  ])('%s: no', async (_name, file) => { expect(await line(file)).toMatch(/att_1, not shown here\]$/); });

  it('nor one that was tried and could not be loaded or decoded', async () => {
    hub.gone.add('att_1');
    expect(await line({}, {})).toMatch(/not shown here\]$/);
    hub.gone.clear();
    forgetFailedPictures();
    hub.files.set('att_1', HEIC); // whatever the file says it is
    expect(await line({}, {})).toMatch(/not shown here\]$/);
  });
});

it('a picture that fails is asked for once, not at every step of the run', async () => {
  hub.gone.add('att_1');
  hub.files.set('att_2', Buffer.from('not a picture'));
  const chat = [user('', [image('att_1')]), agent('ok'), user('', [image('att_2')]), agent('ok'), user('?')];
  for (let step = 0; step < 5; step++) await turn(chat);
  expect(hub.asked.map((a) => a.id)).toEqual(['att_1', 'att_2']);
});

describe('who may read what', () => {
  it('a group: loaded as the run\'s user, a picture the hub refuses is a line', async () => {
    hub.gone.add('att_private');
    const { messages } = await turn([
      user('', [image('att_bob')], 'user_b'), agent('ok'), user('', [image('att_private')], 'user_b'), agent('ok'), user('What did Bob send?'),
    ]);
    expect(messages[0].content).toEqual([pixels('att_bob'), text('Bob: ')]);
    expect(messages[2].content).toContain('attachmentId att_private, not shown here');
    expect(hub.asked.every((a) => a.user === 'user_a')).toBe(true);
  });

  it('a run started for somebody else loads as that person', async () => {
    await turn([user('', [image('att_1')]), agent('ok'), user('this', [image('att_2')])], { state: { callerUserId: 'user_b' } });
    expect(hub.asked.map((a) => a.user)).toEqual(['user_b', 'user_b']);
  });
});

describe('what is kept', () => {
  it('no picture data in the state or the logs; the state grows by a few bytes per file', async () => {
    const logs: string[] = [];
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...a) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); });
    hub.side = 200;
    const chat = (files: boolean) => Array.from({ length: 10 }, (_, i) => [user('look', files ? [image(`att_${i}`)] : undefined), agent('ok')]).flat();
    const size = (state: Any) => JSON.stringify(state.data).length;
    const plain = await turn([...chat(false), user('?')]);
    const { messages, state } = await turn([...chat(true), user('and this', [image('att_now')])]);
    expect(JSON.stringify(messages).length).toBeGreaterThan(500_000);
    expect(JSON.stringify(state.data)).not.toContain('base64');
    expect((size(state) - size(plain.state)) / 21).toBeLessThan(150); // each ref is there twice: tool result + messages
    expect(logs.join('\n')).not.toMatch(/base64,\w/);
  });
});

describe('on the wire', () => {
  const NEURONS = [
    { provider: 'openai', model: 'gpt-5.2' }, { provider: 'anthropic', model: 'claude-sonnet-4-5' }, { provider: 'google', model: 'gemini-2.5-flash' },
    { provider: 'custom', model: 'some-model', endpoint: 'http://models.test/v1' }, { provider: 'ollama', model: 'llava', endpoint: 'http://models.test' },
  ];
  for (const neuron of NEURONS) {
    it.each([false, true])(`${neuron.provider}: the next turn starts with this request (message times %s)`, async enabled => {
      const bodies: Any[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: Any, init: Any) => {
        if (String(url).startsWith('http://hub.test')) return hubFetch(url, init);
        bodies.push(JSON.parse(init.body));
        return new Response('{"error":{"message":"stop here"}}', { status: 400, headers: { 'content-type': 'application/json' } });
      }));
      const model = NeuronRegistry.prototype.createModel.call({}, { id: 'n', endpoint: '', apiKey: 'k', maxTokens: 16, ...neuron } as Any);
      const ask = async (chat: Any[]) => {
        const { messages } = await turn(chat, { neuron, config: { messageTimes: { enabled } } });
        bodies.length = 0;
        await model.invoke(messages).catch(() => undefined);
        expect(bodies.length).toBeGreaterThan(0);
        return (bodies[0].messages ?? bodies[0].contents) as Any[];
      };
      const chat = [user('', [image('att_1')]), agent('A cat.'), user('and this?', [image('att_2')])];
      const now = await ask(chat);
      const next = await ask([...chat, agent('A dog.'), user('What was on the first?')]);
      const raw = (id: string) => picture(id).toString('base64');
      expect(JSON.stringify(now).includes('[Thu, Jan 1, 12:00 AM]')).toBe(enabled);
      expect(JSON.stringify(now)).toContain(raw('att_1'));
      expect(JSON.stringify(now)).toContain(raw('att_2'));
      expect(next.length).toBeGreaterThan(now.length);
      expect(JSON.stringify(next.slice(0, now.length))).toBe(JSON.stringify(now));
    });

    // llava takes no tools.
    for (const [path, config] of PATHS.filter(([, c]) => !c.tools || neuron.provider !== 'ollama')) {
      it(`${neuron.provider}: a refused picture is recognised behind the real client (${path})`, async () => {
        const bodies: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: Any, init: Any) => {
          if (String(url).startsWith('http://hub.test')) return hubFetch(url, init);
          bodies.push(String(init.body));
          const message = `refusal ${bodies.length}`;
          return new Response(JSON.stringify({ error: neuron.provider === 'ollama' ? message : { message } }), { status: 400, statusText: 'Bad Request', headers: { 'content-type': 'application/json' } });
        }));
        const client = NeuronRegistry.prototype.createModel.call({}, { id: 'n', endpoint: '', apiKey: 'k', maxTokens: 16, ...neuron } as Any);
        const chat = [user('my cat', [image('att_1')]), agent('ok'), user('?')];
        await expect(turn(chat, { neuron, config, client })).rejects.toThrow('refusal 2');
        expect(bodies.map((b) => b.includes(picture('att_1').toString('base64')))).toEqual([true, false]);
        expect(bodies[1]).toContain('attachmentId att_1, not shown here');
      });
    }
  }
});
