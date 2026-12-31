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

const hub = { gone: new Set<string>(), side: 2, asked: [] as Array<{ id: string; user: string }>, open: 0, mostOpen: 0 };
const hubFetch = async (url: Any, init: Any) => {
  const id = String(url).match(/^http:\/\/hub\.test\/api\/v1\/attachments\/(.+)$/)?.[1];
  if (!id) throw new Error(`unexpected request: ${url}`);
  hub.asked.push({ id, user: init.headers['x-on-behalf-of-user'] });
  hub.mostOpen = Math.max(hub.mostOpen, ++hub.open);
  await new Promise((r) => setTimeout(r, 5));
  hub.open--;
  return hub.gone.has(id)
    ? new Response('{}', { status: 404 })
    : new Response(new Uint8Array(picture(id, hub.side)), { status: 200 });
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
  neuron?: Any;
  config?: Any;
  state?: Any;
}
const VISION = { provider: 'google', model: 'gemini-2.5-flash' };

/** Run the agent on the stored conversation; the last stored message started the run. */
async function turn(messages: Any[], { neuron = VISION, config = {}, state: extra = {} }: TurnOptions = {}) {
  stored = messages;
  const last = messages[messages.length - 1];
  const sent: Any[][] = [];
  const state: Any = {
    userId: 'user_a',
    parameters: {},
    ...extra,
    neuronRegistry: {
      getConfig: async () => neuron,
      getModel: async () => ({ bindTools: () => ({}) }),
      callNeuron: async (_id: Any, _user: Any, list: Any[], options: Any) => {
        sent.push(JSON.parse(JSON.stringify(list)));
        return options.stream ? (async function* () { yield { content: 'ok' }; })() : { content: 'ok' };
      },
    },
    data: {
      runId: 'run_history_pictures',
      userId: 'user_a',
      input: { message: last.content, attachments: extra.trigger ? [] : last.attachments ?? [] },
      _trigger: extra.trigger,
      messages: last.content ? [{ role: 'user', content: last.content }] : [],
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
  await executeNeuron({
    neuronId: 'n', systemPrompt: 'You are an assistant.', userPrompt: '{{state.data.messages}}', outputField: 'data.out', ...config,
  } as Any, state);
  expect(sent).toHaveLength(1);
  return { messages: sent[0].slice(1), state };
}

const pixels = (id: string, side?: number) => ({ type: 'image_url', image_url: { url: dataUrl(id, side) } });
const text = (value: string) => ({ type: 'text', text: value });
const said = (m: Any) => ({ role: m.role ?? (m.type === 'human' ? 'user' : m.type), content: m.content });
const picturesIn = (messages: Any[]) =>
  messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: Any) => p.type === 'image_url').map((p: Any) => p.image_url.url);

beforeEach(() => {
  clock = 0;
  Object.assign(hub, { gone: new Set(), side: 2, asked: [], open: 0, mostOpen: 0 });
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
    it(`${neuron.provider}: the request of the next turn starts with the messages of this one`, async () => {
      const bodies: Any[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: Any, init: Any) => {
        if (String(url).startsWith('http://hub.test')) return hubFetch(url, init);
        bodies.push(JSON.parse(init.body));
        return new Response('{"error":{"message":"stop here"}}', { status: 400, headers: { 'content-type': 'application/json' } });
      }));
      const model = NeuronRegistry.prototype.createModel.call({}, { id: 'n', endpoint: '', apiKey: 'k', maxTokens: 16, ...neuron } as Any);
      const ask = async (chat: Any[]) => {
        const { messages } = await turn(chat, { neuron });
        bodies.length = 0;
        await model.invoke(messages).catch(() => undefined);
        expect(bodies.length).toBeGreaterThan(0);
        return (bodies[0].messages ?? bodies[0].contents) as Any[];
      };
      const chat = [user('', [image('att_1')]), agent('A cat.'), user('and this?', [image('att_2')])];
      const now = await ask(chat);
      const next = await ask([...chat, agent('A dog.'), user('What was on the first?')]);
      const raw = (id: string) => picture(id).toString('base64');
      expect(JSON.stringify(now)).toContain(raw('att_1'));
      expect(JSON.stringify(now)).toContain(raw('att_2'));
      expect(next.length).toBeGreaterThan(now.length);
      expect(JSON.stringify(next.slice(0, now.length))).toBe(JSON.stringify(now));
    });
  }
});
