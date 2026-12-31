/**
 * An answer stands behind the message it answers, and no message is there twice.
 *
 * The way every agent gets its history, with the real functions: the stored
 * conversation document -> MemoryManager -> get_context_history -> the context
 * node's concat. Only the database is a stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import getMessagesTool from '../../src/lib/tools/native/get-messages';
import { executeTransform } from '../../src/lib/nodes/universal/executors/transformExecutor';
import { inReadingOrder } from '../../src/lib/conversation/message-order';
import { MemoryManager } from '../../src/lib/memory/memory';

const db = {
  collection: () => ({
    findOne: async () => ({
      _id: CONV, userId: 'user_a', messages: structuredClone(stored),
      participants: [{ userId: 'user_a', role: 'owner', displayName: 'Alice' }, { userId: 'user_b', role: 'member', displayName: 'Bob' }],
      agents: [{ id: 'x', name: 'Xena' }, { id: 'y', name: 'Yuri' }],
    }),
  }),
};

beforeEach(() => {
  vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1 as never);
  (mongoose.connection as Any).db = db;
  for (const level of ['log', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); (mongoose.connection as Any).db = undefined; });

interface RunOptions { agentId?: string; files?: Any[]; runId?: string; concat?: Any }

/** The context node: loads the history and joins it with the message(s) that started the run. */
async function history(messages: Any[], current: string | string[], { agentId, files, runId = 'run_now', concat }: RunOptions = {}) {
  stored = messages;
  const texts = [current].flat();
  const state: Any = {
    userId: 'user_a', runId,
    data: {
      userId: 'user_a', runId, conversationId: CONV, options: { conversationId: CONV, ...(agentId ? { agentId } : {}) },
      input: { message: texts[texts.length - 1], ...(files ? { attachments: files } : {}) },
      // What run.ts makes of the input: a message without text is not there.
      messages: texts.filter(Boolean).map((content) => ({ role: 'user', content })),
    },
  };
  return contextNode(state, concat);
}
async function contextNode(state: Any, concat: Any = {}): Promise<Any[]> {
  const loaded = await getContextTool.handler({ conversationId: CONV, format: 'llm' }, { state, publisher: null } as Any);
  expect(loaded.isError).toBeFalsy();
  state.data.contextMessages = JSON.parse(loaded.content[0].text as string);
  const joined: Any = await executeTransform(
    { operation: 'concat', inputField: 'data.contextMessages', concatWith: 'data.messages', outputField: 'data.messages', fallbackToConcat: true, ...concat } as Any,
    state,
  );
  state.data.messages = joined['data.messages'];
  return state.data.messages;
}
const texts = (messages: Any[]) => messages.map((m) => m.content || `[${m.attachments?.[0]?.attachmentId}]`);

// ── A conversation, as it is written ─────────────────────────────────────────

const START = Date.parse('2026-12-30T22:00:00Z');
const at = (seconds: number) => START + Math.round(seconds * 1000);
/** The id the hub makes for a run, a moment after it has stored the message. */
const run = (seconds: number, name = 'a') => `run_${at(seconds) + 40}_${name}`;
let n = 0;
const says = (content: string, sent: number, more: Any = {}) => ({ id: `u${++n}`, role: 'user', content, senderId: 'user_a', timestamp: new Date(at(sent)), ...more });
const answers = (content: string, begun: number, { runId, agentId, kind, ...more }: Any = {}) => ({
  id: `a${++n}`, role: 'assistant', content, timestamp: new Date(at(begun)),
  metadata: { ...(runId ? { runId } : {}), ...(agentId ? { agentId } : {}), ...(kind ? { kind } : {}) }, ...more,
});
const read = (messages: Any[]) => texts(inReadingOrder(messages));

const photo = (id: string) => ({ attachmentId: id, kind: 'image', mimeType: 'image/png', filename: `${id}.png`, size: 1000 });

describe('the photo and "Saw this?"', () => {
  const T = (clock: string) => new Date(`2026-12-30T${clock}Z`);
  const chat = [
    { id: 'm1', role: 'user', content: '', senderId: 'user_a', attachments: [photo('att_1')], timestamp: T('22:03:06.099') },
    { id: 'm2', role: 'user', content: 'Saw this?', senderId: 'user_a', timestamp: T('22:03:09.093') },
    { id: 'm3', role: 'assistant', content: 'Coming through loud and clear! ...', timestamp: T('22:03:06.220') },
  ];

  // The context node, and the one of the coding agents (coder-ctx-chat).
  it.each([{}, { inputField: 'data.contextMessages.messages', dedupeMessages: true }])('the answer stands behind the photo, and the question is there once, as the last one %j', async (concat) => {
    const messages = await history(chat, 'Saw this?', { concat });
    expect(messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: '' },
      { role: 'assistant', content: 'Coming through loud and clear! ...' },
      { role: 'user', content: 'Saw this?' },
    ]);
    expect(messages[0].attachments).toEqual([photo('att_1')]);
  });
});

describe('the place of an answer', () => {
  it('nobody wrote in between: every message stays where it is, however far the clocks are apart', () => {
    for (const skew of [0, -0.4, -3, -600, 3, 600]) {
      for (const withRun of [true, false]) {
        const chat = [0, 100, 200, 300].flatMap((t, i) => [
          says(`q${i}`, t), answers(`a${i}`, t + 1 + skew, withRun ? { runId: run(t) } : {}),
        ]);
        expect(inReadingOrder(chat)).toEqual(chat);
      }
    }
  });

  it('two messages sent together stay before their answer when the clock of the agent is a little slow', () => {
    expect(read([says('q1', 0), says('q2', 10), answers('both', 9.8)])).toEqual(['q1', 'q2', 'both']);
  });

  it('an answer that took ten minutes stands before everything that was sent in them', () => {
    const chat = [says('q1', 0), says('q2', 300), says('q3', 599), answers('a1', 0.1, { runId: 'r1' })];
    expect(read(chat)).toEqual(['q1', 'a1', 'q2', 'q3']);
  });

  it('what a run wrote stays together: tool calls, results, text', () => {
    const tool = { toolExecutions: [{ toolName: 'run_command', result: 'ok', startedAt: at(1) }] };
    const [q1, call, q2, more, text] = [
      says('q1', 0), answers('', 0.2, { runId: 'r1', ...tool }), says('q2', 5), answers('', 8, { runId: 'r1', ...tool }), answers('a1', 9, { runId: 'r1' }),
    ];
    expect(inReadingOrder([q1, call, q2, more, text])).toEqual([q1, call, more, text, q2]);
  });

  it('without a run id the parts of one message are its answer', () => {
    const part = (id: string, begun: number) => ({ ...answers(id, begun), id });
    expect(read([says('q1', 0), part('msg_1', 0.2), says('q2', 5), part('msg_1-s1', 8), part('msg_1-s2', 9)])).toEqual(['q1', 'msg_1', 'msg_1-s1', 'msg_1-s2', 'q2']);
  });

  it('a row that carries the time it was finished: the first node of the run tells when it was begun', () => {
    const graphRun = { runId: 'r1', nodeProgress: { context: { startedAt: at(0.1) }, respond: { startedAt: at(2) } } };
    expect(read([says('q1', 0), says('q2', 5), answers('a1', 9, { runId: 'r1', graphRun })])).toEqual(['q1', 'a1', 'q2']);
  });

  it('a message without a usable time keeps its place, and so does an answer', () => {
    for (const timestamp of [undefined, null, 'soon', NaN, new Date('x')]) {
      expect(read([says('q1', 0), says('?', 0, { timestamp }), says('q2', 5), answers('a1', 0.1)])).toEqual(['q1', '?', 'a1', 'q2']);
      expect(read([says('q1', 0), says('q2', 5), answers('a1', 0, { timestamp })])).toEqual(['q1', 'q2', 'a1']);
    }
  });

  it('times come as dates, numbers and text', () => {
    for (const as of [(ms: number) => new Date(ms), (ms: number) => ms, (ms: number) => String(ms), (ms: number) => new Date(ms).toISOString()]) {
      const chat = [says('q1', 0, { timestamp: as(at(0)) }), says('q2', 5, { timestamp: as(at(5)) }), answers('a1', 0, { timestamp: as(at(0.1)) })];
      expect(read(chat)).toEqual(['q1', 'a1', 'q2']);
    }
  });

  it('several messages answered in one run stand before the answer, in their order', () => {
    const chat = [says('q1', 0), says('q2', 2), says('q3', 4), answers('a1', 0.1, { runId: run(0) })];
    for (const runId of ['r2', run(2), run(4), run(10)]) {
      expect(read([...chat, answers('a2 and a3', 10.1, { runId })])).toEqual(['q1', 'a1', 'q2', 'q3', 'a2 and a3']);
    }
  });

  it('messages that waited but have an answer each stand in pairs', () => {
    const chat = [says('q1', 0), says('q2', 0.3), says('q3', 4), answers('a1', 0.1, { runId: run(0) }), answers('a2', 10.1, { runId: run(0.3) }), answers('a3', 20.1, { runId: run(4) })];
    expect(read(chat)).toEqual(['q1', 'a1', 'q2', 'a2', 'q3', 'a3']);
  });

  it('while the second is being answered, the ones behind it are known to be open', () => {
    const chat = [says('q1', 0), says('q2', 1), says('q3', 2), says('q4', 3), answers('a1', 0.1, { runId: run(0) }), answers('a2', 9, { runId: run(1) })];
    expect(texts(inReadingOrder(chat, run(2)))).toEqual(['q1', 'a1', 'q2', 'a2', 'q3', 'q4']);
  });

  it('two agents at the same time: both answers behind the question, as they came', () => {
    const chat = [
      says('q1', 0), answers('y1', 0.2, { runId: run(0, 'y'), agentId: 'y' }), says('q2', 10),
      answers('y2', 10.1, { runId: run(10, 'y'), agentId: 'y' }), answers('x1', 0.1, { runId: run(0, 'x'), agentId: 'x' }), answers('x2', 30, { runId: run(10, 'x'), agentId: 'x' }),
    ];
    expect(read(chat)).toEqual(['q1', 'y1', 'x1', 'q2', 'y2', 'x2']);
    // Known by nothing but the agent.
    const bare = chat.map((m: Any) => (m.metadata ? { ...m, metadata: { agentId: m.metadata.agentId } } : m));
    expect(read(bare)).toEqual(['q1', 'y1', 'x1', 'q2', 'y2', 'x2']);
  });

  it('a group: an answer goes before what others wrote meanwhile', () => {
    const chat = [says('Alice: q1', 0), says('Bob: hm', 3, { senderId: 'user_b' }), says('Alice: q2', 5), answers('a1', 0.1, { runId: run(0) })];
    expect(read(chat)).toEqual(['Alice: q1', 'a1', 'Bob: hm', 'Alice: q2']);
  });

  it('an answer that was cut off or failed stands behind its question, even if only its end is known', () => {
    for (const kind of ['interrupted', 'error']) {
      const chat = [says('q1', 0), says('stop', 5), answers('par', 5.2, { runId: run(0), kind }), answers('a2', 5.4, { runId: run(5) })];
      expect(read(chat)).toEqual(['q1', 'par', 'stop', 'a2']);
      expect(read(chat.slice(0, 3))).toEqual(['q1', 'par', 'stop']);
    }
  });

  it('an automation reports while somebody writes; a posted message is complete when it is written', () => {
    expect(read([says('q1', 0), answers('a1', 0.1, { runId: run(0) }), says('q2', 65), answers('report', 60.1, { runId: run(60) })])).toEqual(['q1', 'a1', 'report', 'q2']);
    const posted = { ...answers('still at it', 6), metadata: { runId: run(0), source: 'push_message_tool' } };
    expect(read([says('q1', 0), says('q2', 5), posted, answers('a1', 0.1, { runId: run(0) })])).toEqual(['q1', 'a1', 'q2', 'still at it']);
  });

  it('a run id of another kind, or with a time of its own, does no harm', () => {
    for (const runId of ['card-7', 'run_1500000000000_x', 'run_1999999999999_x']) {
      expect(read([says('q1', 0), says('q2', 5), answers('a1', 0.1, { runId })])).toEqual(['q1', 'a1', 'q2']);
    }
  });

  it('nothing is changed, lost or made', () => {
    const chat = Object.freeze([says('q1', 0), says('q2', 5), answers('a1', 0.1), { id: 's', role: 'system', content: 'note' }].map((m) => Object.freeze(m)));
    const before = JSON.stringify(chat);
    const ordered = inReadingOrder(chat);
    expect(JSON.stringify(chat)).toBe(before);
    expect(new Set(ordered)).toEqual(new Set(chat));
    expect(inReadingOrder(ordered)).toEqual(ordered);
    expect(inReadingOrder([])).toEqual([]);
  });
});

describe('the current message is there once, as the last one', () => {
  const RUN_IDS: Array<[string, (seconds: number, name?: string) => string | undefined]> = [
    ['ids with a time', run], ['ids without one', (s, name = 'a') => `r-${s}-${name}`], ['no run ids', () => undefined],
  ];
  for (const [name, id] of RUN_IDS) {
    it(`three quick messages, an answer each (${name})`, async () => {
      const [q1, q2, q3] = [says('one', 0), says('two', 1), says('three', 2)];
      const [a1, a2, a3] = [answers('a1', 0.1, { runId: id(0) }), answers('a2', 5.1, { runId: id(1) }), answers('a3', 9.1, { runId: id(2) })];
      expect(texts(await history([q1], 'one', { runId: id(0) }))).toEqual(['one']);
      // The third is known already, but this run is for the second.
      expect(texts(await history([q1, q2, q3, a1], 'two', { runId: id(1) }))).toEqual(['one', 'a1', 'three', 'two']);
      const third = texts(await history([q1, q2, q3, a1, a2], 'three', { runId: id(2) }));
      expect(third).toEqual(['one', 'a1', 'two', 'a2', 'three']);
      const next = texts(await history([q1, q2, q3, a1, a2, a3, says('four', 60)], 'four', { runId: id(60) }));
      expect([...next].sort()).toEqual([...third, 'a3', 'four'].sort());
      expect(next.slice(-2)).toEqual(['a3', 'four']);
      // What the model has read before comes first again.
      if (id === run) expect(next.slice(0, third.length)).toEqual(third);
    });
  }

  it('several that waited and are answered in one run: all at the end, in their order, once each', async () => {
    const chat = [says('one', 0), says('two', 1), says('three', 2), answers('a1', 0.1)];
    expect(texts(await history(chat, ['two', 'three']))).toEqual(['one', 'a1', 'two', 'three']);
    const group = [...chat.slice(0, 2), says('Hello', 1.5, { senderId: 'user_b' }), ...chat.slice(2)];
    expect(texts(await history(group, ['two', 'three']))).toEqual(['Alice: one', 'a1', 'Bob: Hello', 'Alice: two', 'Alice: three']);
  });

  it('another agent has answered it already', async () => {
    const chat = [says('one', 0), answers('x1', 0.1, { agentId: 'x' }), says('two', 5), answers('y2', 5.1, { agentId: 'y' })];
    expect(texts(await history(chat, 'two', { agentId: 'x' }))).toEqual(['one', 'x1', 'y2', 'two']);
  });

  it('a group: somebody else has written since, the message keeps its name and picture', async () => {
    const chat = [
      says('look', 0), says('', 5, { attachments: [photo('att_1')] }), says('', 6, { senderId: 'user_b', attachments: [photo('att_2')] }), answers('a1', 0.1),
    ];
    const messages = await history(chat, '', { files: [photo('att_1')] });
    expect(messages.map((m) => [m.content, m.attachments?.[0].attachmentId])).toEqual([
      ['Alice: look', undefined], ['a1', undefined], ['Bob: ', 'att_2'], ['Alice: ', 'att_1'],
    ]);
  });

  it('the picture tells two messages with the same words apart', async () => {
    const chat = [says('this?', 0, { attachments: [photo('att_1')] }), says('this?', 1, { attachments: [photo('att_2')] })];
    const messages = await history(chat, 'this?', { files: [{ kind: 'image', filename: 'att_1.png', url: 'https://cdn.test/1' }] });
    expect(messages.map((m) => m.attachments[0].attachmentId)).toEqual(['att_2', 'att_1']);
  });

  it('uses the closest timestamp when two people send the same words or filename within half a second', async () => {
    const group = [says('ok', 0), says('ok', 0.3, { senderId: 'user_b' })];
    expect(texts(await history(group, 'ok', { runId: run(0) }))).toEqual(['Bob: ok', 'Alice: ok']);
    const files = [{ kind: 'image', filename: 'photo.png' }];
    const albums = [says('', 0, { attachments: [{ ...photo('att_a'), ...files[0] }] }),
      says('', 0.3, { senderId: 'user_b', attachments: [{ ...photo('att_b'), ...files[0] }] })];
    const result = await history(albums, '', { runId: run(0), files });
    expect(result.map((m) => m.attachments[0].attachmentId)).toEqual(['att_b', 'att_a']);
  });

  it('the answer before it failed or was cut off', async () => {
    const chat = (kind: string) => [says('one', 0), says('two', 5), answers('par', 5.2, { runId: run(0), kind })];
    expect(texts(await history(chat('error'), 'two'))).toEqual(['one', 'two']);
    const cut = await history(chat('interrupted'), 'two');
    expect(cut.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(cut[1].content).toContain('Partial output before interrupt: "par"');
    // Tried again: its own cut off answer does not make it a new message.
    expect(texts(await history([says('one', 0), answers('', 1, { kind: 'interrupted' })], 'one')).slice(1)).toEqual(['one']);
  });

  it('an answer in several parts is one answer, and the parts this run wrote before a restart are none', async () => {
    const parts = [answers('Let me look.', 5, { runId: 'r2' }), answers('a2', 9, { runId: 'r2' })];
    const chat = [says('one', 0), says('two', 1), says('three', 2), answers('a1', 0.1, { runId: 'r1' }), ...parts];
    expect(texts(await history(chat, 'three', { runId: 'r3' }))).toEqual(['one', 'a1', 'two', 'Let me look.', 'a2', 'three']);
    expect(texts(await history([says('two', 0), parts[0]], 'two', { runId: 'r2' }))).toEqual(['Let me look.', 'two']);
  });

  it('a picture without words that is not stored: the picture of somebody else stays where it is', async () => {
    const chat = [says('', 0, { attachments: [photo('att_1')] }), says('mine', 1)];
    expect(texts(await history(chat, '', { files: [photo('att_9')] }))).toEqual(['[att_1]', 'mine']);
  });

  it('the same words again: an answered message stays, a new one that is not stored is added', async () => {
    const chat = [says('again', 0), answers('done', 0.1)];
    expect(texts(await history(chat, 'again'))).toEqual(['again', 'done', 'again']);
    expect(texts(await history([...chat, says('again', 9)], 'again'))).toEqual(['again', 'done', 'again']);
  });

  it('a posted message behind it does not make it look answered', async () => {
    const posted = { ...answers('Reminder', 6), metadata: { runId: run(6, 'cron'), source: 'push_message_tool' } };
    expect(texts(await history([says('one', 0), answers('a1', 0.1), says('two', 5), posted], 'two'))).toEqual(['one', 'a1', 'Reminder', 'two']);
  });

  it('the time in the run id tells which message it is', async () => {
    // A report of the same agent came in between, asked for right after the message.
    const chat = [says('one', 0), says('two', 1), answers('a1', 0.1, { runId: run(0) }), answers('report', 9, { runId: run(2) })];
    expect(texts(await history(chat, 'two', { runId: run(1) }))).toEqual(['one', 'a1', 'report', 'two']);
    // Two people with the same words: the one who asked stands last.
    const group = [says('ok', 0), says('ok', 1, { senderId: 'user_b' })];
    expect(texts(await history(group, 'ok', { runId: run(0) }))).toEqual(['Bob: ok', 'Alice: ok']);
  });

  it('is kept when the messages behind it fill the budget', async () => {
    const chat = [says('one', 0), answers('a1', 0.1), says('two', 5), says('word '.repeat(40_000), 6, { senderId: 'user_b' })];
    expect(texts(await history(chat, 'two'))).toEqual(['two']);
  });

  it('loading the history a second time in the same run doubles nothing', async () => {
    stored = [says('one', 0), says('two', 5), says('hi', 6, { senderId: 'user_b' }), answers('a1', 0.1)];
    const state: Any = { userId: 'user_a', data: { userId: 'user_a', options: { conversationId: CONV }, input: { message: 'two' }, messages: [{ role: 'user', content: 'two' }] } };
    const first = await contextNode(state);
    expect(texts(first)).toEqual(['Alice: one', 'a1', 'Bob: hi', 'Alice: two']);
    expect(await contextNode(state)).toEqual(first);
  });

  it('an automation without a conversation gets its message and nothing else', async () => {
    const state: Any = { userId: 'user_a', data: { userId: 'user_a', options: {}, input: { message: 'Go' }, messages: [{ role: 'user', content: 'Go' }] } };
    const loaded = await getContextTool.handler({ conversationId: 'undefined', format: 'llm' }, { state, publisher: null } as Any);
    state.data.contextMessages = JSON.parse(loaded.content[0].text as string);
    const joined: Any = await executeTransform({ operation: 'concat', inputField: 'data.contextMessages', concatWith: 'data.messages', outputField: 'data.messages', fallbackToConcat: true } as Any, state);
    expect(joined['data.messages']).toEqual([{ role: 'user', content: 'Go' }]);
  });

  it('an agent that reads another conversation gets it as it is', async () => {
    stored = [says('hi', 0), says('there', 1)];
    for (const options of [{ conversationId: 'dddddddddddddddddddddddd' }, {}]) {
      const state = { userId: 'user_a', data: { options, input: { message: 'hi' }, messages: [{ role: 'user', content: 'hi' }] } };
      const loaded = await getContextTool.handler({ conversationId: CONV, format: 'raw' }, { state, publisher: null } as Any);
      expect(texts(JSON.parse(loaded.content[0].text as string).messages)).toEqual(['hi', 'there']);
    }
  });
});

/**
 * Somebody writes without waiting; the hub makes a run for each message, the
 * agent works through them. Every run is asked what it is given to read.
 */
describe('a busy conversation', () => {
  it('every run gets its message last and all others once, and begins with what the one before it began with', async () => {
    let seed = 7;
    const random = (from: number, to: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return from + (seed / 0x7fffffff) * (to - from); };
    for (let round = 0; round < 40; round++) {
      const slow = random(-0.3, 0.3); // the clock of the worker
      const written: Any[] = [];
      const runs: Any[] = [];
      let sent = 0;
      let free = 0;
      for (let i = 0; i < 10; i++) {
        sent += random(0, 1) < 0.5 ? random(0.3, 3) : random(5, 60);
        const begun = Math.max(sent + 0.15, free + 0.05);
        const end = (free = begun + random(0.5, 30));
        const byEngine = random(0, 1) < 0.3; // which of the two writers was first
        const runId = run(sent);
        const answer = answers(`a${i}`, (byEngine ? end : begun) + slow, {
          runId, ...(byEngine ? { graphRun: { runId, nodeProgress: { n: { startedAt: at(begun + slow) } } } } : {}),
        });
        written.push([sent, says(`q${i}`, sent)], [end, answer]);
        runs.push({ begun, runId });
      }
      written.sort(([a], [b]) => a - b);
      const pairs = (count: number) => Array.from({ length: count }, (_, i) => [`q${i}`, `a${i}`]).flat();
      for (const [i, { begun, runId }] of runs.entries()) {
        const known = written.filter(([time]) => time < begun).map(([, message]) => message);
        const given = texts(await history(known, `q${i}`, { runId }));
        expect(given.slice(0, 2 * i)).toEqual(pairs(i));
        expect(given[given.length - 1]).toBe(`q${i}`);
        expect([...given].sort()).toEqual(texts(known).sort());
      }
      expect(read(written.map(([, message]) => message))).toEqual(pairs(10));
    }
  });
});

describe('everything else that reads a conversation', () => {
  const chat = [says('one', 0), says('two', 5), answers('a1', 0.1)];

  function manager() {
    const mm: Any = new MemoryManager('redis://test');
    mm.setExecutiveSummary = async () => undefined;
    return mm as MemoryManager;
  }

  it('the memory and the summaries', async () => {
    stored = chat;
    const mm = manager();
    expect(texts(await mm.getMessages(CONV))).toEqual(['one', 'a1', 'two']);
    expect(texts(await mm.getAllMessagesFromDB(CONV))).toEqual(['one', 'a1', 'two']);
    let prompt = '';
    await mm.generateExecutiveSummary(CONV, async (p) => { prompt = p; return 's'; });
    expect(prompt).toContain('USER: one\nASSISTANT: a1\nUSER: two');
  });

  it('get_messages, whichever way round the page comes', async () => {
    const page = chat.map((m) => ({ ...m, timestamp: m.timestamp.toISOString() }));
    for (const [messages, expected] of [[page, ['one', 'a1', 'two']], [[...page].reverse(), ['two', 'a1', 'one']]] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ messages, hasMore: true }), { status: 200 })));
      const result = await getMessagesTool.handler({ conversationId: CONV }, { state: {} } as Any);
      const body = JSON.parse(result.content[0].text as string);
      expect(texts(body.messages)).toEqual(expected);
      expect(body.hasMore).toBe(true);
    }
    vi.unstubAllGlobals();
  });
});
