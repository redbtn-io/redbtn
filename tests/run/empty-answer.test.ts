/**
 * A model that ends with nothing is asked once more. If that is empty, too, the
 * run ends with an error the person can see, and not as completed. A run that
 * is meant to say nothing is left alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';

vi.mock('ioredis', () => {
  class Redis {
    on() { return this; }
    async get() { return null; }
    pipeline() { const p: Any = { exec: async () => [] }; for (const k of ['del', 'rpush', 'sadd', 'expire']) p[k] = () => p; return p; }
  }
  return { default: Redis, Redis };
});

import { allText, looked, openChat, textOf, useChatWorld, whileLooking, type Any, type Turn } from './_chat-world';
import { ASK_AGAIN, NO_ANSWER, unanswered } from '../../src/lib/run/unanswered';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { DIST, graph, loadEngine } from './_real-run';

useChatWorld();

const EMPTY: Turn = {};
const TOOLS = { tools: ['look_up'], streamToolTurns: true };
const lookUp = { calls: [{ name: 'look_up', args: { q: 'cats' } }] };

/** One run for "Hello?"; `asked`: how often the model was called; `noted`: it had nothing to say twice. */
async function run(turns: Turn[], config: Any = {}, change: (chat: ReturnType<typeof openChat>) => void = () => {}, data: Any = {}) {
  const chat = openChat();
  chat.say('Hello?');
  change(chat);
  let noted = false;
  const unregister = vi.spyOn(runControlRegistry, 'unregister').mockImplementation(function (this: Any, id: string) {
    noted = runControlRegistry.get(id)?.noAnswer === true;
    unregister.mockRestore();
    runControlRegistry.unregister(id);
  });
  const done = await chat.run(turns, { config, data });
  expect(done.error).toBeUndefined();
  return { ...done, asked: done.sent.length, noted };
}

for (const [name, config] of [['without tools', {}], ['with tools', TOOLS], ['with tools, not streamed', { tools: ['look_up'] }]] as const) {
  describe(`an agent ${name}`, () => {
    it('is asked once more, and that answer counts', async () => {
      const { asked, answer, sent, output, noted } = await run([EMPTY, { text: 'Hi!' }], config);
      expect([asked, answer, output, noted]).toEqual([2, 'Hi!', 'Hi!', false]);
      expect(textOf(sent[1].at(-1))).toBe(`Hello?\n\n${ASK_AGAIN}`);
      expect(sent[1].map((m) => m.role)).toEqual(['system', 'user']);
    });

    it('honours the step wording, retry budget and opt-out', async () => {
      const prompts = { empty: { retries: 2, prompt: 'Please continue.' } };
      const { asked, answer, sent } = await run([EMPTY, EMPTY, { text: 'Hi' }], { ...config, prompts });
      expect([asked, answer]).toEqual([3, 'Hi']);
      expect(textOf(sent[1].at(-1))).toContain('Please continue.');
      const off = await run([EMPTY], { ...config, prompts: { empty: { enabled: false } } });
      expect([off.asked, off.noted]).toEqual([1, false]);
    });

    it('has one more try, not two', async () => {
      const { asked, answer, noted } = await run([EMPTY, EMPTY, { text: 'too late' }], config);
      expect([asked, answer, noted]).toEqual([2, '', true]);
    });

    it('that only thought has said nothing', async () => {
      expect((await run([{ text: '<think>hm</think>' }, { text: 'Hi!' }], config)).asked).toBe(2);
    });
  });
}

it('one person and one agent are no group', async () => {
  const { asked } = await run([EMPTY, { text: 'Hi!' }], {}, (chat) => { chat.doc.agents = [{ id: 'one' }]; chat.doc.participants.push({ userId: 'agent:one' }); });
  expect(asked).toBe(2);
});

describe('after a tool', () => {
  it('the tool is not run again', async () => {
    const { asked, answer, sent } = await run([lookUp, EMPTY, { text: 'Found.' }], TOOLS);
    expect([asked, answer, looked]).toEqual([3, 'Found.', ['cats']]);
    expect(sent[2].slice(0, -1)).toEqual(sent[1]);
    expect(sent[2].at(-1)).toEqual({ role: 'user', content: ASK_AGAIN });
  });

  it('that showed a card or a file, nothing is missing', async () => {
    whileLooking(() => { (runControlRegistry.get('run_1') as Any).runPublisher.showedMedia = true; });
    const { asked, noted } = await run([lookUp, EMPTY], TOOLS);
    expect([asked, noted]).toEqual([2, false]);
  });

  it('that came with the answer, nothing is missing', async () => {
    const { asked, noted } = await run([{ text: 'Here is all of it. '.repeat(10), ...lookUp }, EMPTY], TOOLS);
    expect([asked, noted]).toEqual([2, false]);
  });
});

it('a run that is stopped is not asked again', async () => {
  const chat = openChat();
  chat.say('Hello?');
  const { sent, stopped } = await chat.run([{ text: '<think>', hang: () => chat.steer('run_1'), quiet: true }, { text: 'too late' }]);
  expect([sent.length, stopped]).toEqual([1, true]);
});

describe('left alone', () => {
  const quiet = async (config: Any, change?: Any, data?: Any) => {
    const { asked, answer, noted } = await run([EMPTY, { text: 'asked again' }], config, change, data);
    expect([asked, answer, noted]).toEqual([1, '', false]);
  };
  const input = (extra: Any) => ({ input: { message: 'Hello?', ...extra } });

  describe.each([['without tools', {}], ['with tools', TOOLS]])('%s', (_name, config) => {
    it('an automation', async () => {
      await quiet(config, undefined, input({ _automation: { automationId: 'a' }, _trigger: { type: 'webhook' } }));
      await quiet(config, undefined, { options: { conversationId: 'dddddddddddddddddddddddd', automationRunId: 'r' } });
    });
    it('a run of the clock, a run of another run', async () => {
      await quiet(config, undefined, input({ _trigger: { type: 'cron' } }));
      await quiet(config, undefined, input({ _trigger: { type: 'scheduled' } }));
      await quiet(config, undefined, input({ _trigger: { type: 'subgraph' } }));
    });
    it('a run without a conversation', async () => {
      await quiet(config, undefined, { conversationId: undefined, options: {} });
    });
    it('an agent in a group', async () => {
      await quiet(config, (chat: Any) => chat.doc.participants.push({ userId: 'user_b' }));
      await quiet(config, (chat: Any) => { chat.doc.agents = [{ id: 'one' }, { id: 'two' }]; });
      await quiet(config, (chat: Any) => { chat.say('Hello!', undefined, 'telegram:42'); chat.say('Hello?'); });
    });
    it('a step that does not speak to the person', async () => {
      await quiet({ ...config, stream: false, outputField: 'data.plan' });
    });
  });
});

describe('the end of a run', () => {
  const state = { runId: 'run_end', data: { runId: 'run_end', conversationId: 'conv', input: { message: 'Hello?' } } };
  beforeEach(() => { runControlRegistry.register('run_end', 'test'); });
  afterEach(() => runControlRegistry.unregister('run_end'));
  const failed = { _stepErrors: { 'data.response': { message: 'HTTP 500' } } };

  it('a step that failed without a word is an error as well, unless something was said', () => {
    expect(unanswered(state, failed, '')).toBe('HTTP 500');
    expect(unanswered(state, failed, 'Sorry, try again.')).toBeNull();
    expect(unanswered(state, {}, '')).toBeNull();
    expect(unanswered({ ...state, data: { ...state.data, input: { _automation: {} } } }, failed, '')).toBeNull();
  });

  it.each<[string, () => unknown]>([
    ['the person stopped', () => runControlRegistry.cancel('run_end', 'cancelled')],
    ['a newer message replaced', () => runControlRegistry.requestGracefulStop('run_end', 'steered')],
  ])('a run that %s says nothing, and that is no error', (_name, stop) => {
    runControlRegistry.get('run_end')!.noAnswer = true;
    expect(unanswered(state, failed, '')).toBe(NO_ANSWER);
    stop();
    expect(unanswered(state, failed, '')).toBeNull();
  });
});

describe.skipIf(!existsSync(path.join(DIST, 'functions/run.js')))('a whole run', () => {
  const engine = existsSync(path.join(DIST, 'functions/run.js')) ? loadEngine() : undefined as Any;
  const step = { type: 'neuron', config: { neuronId: 'n', userPrompt: '{{state.data.messages}}', outputField: 'data.response', stream: true } };
  const start = (answers: Array<string | Error>, options: Any = {}, input: Any = {}, config: Any = {}, stream = true) => {
    let call = 0;
    return engine.run([graph('chat', [[{ ...step, config: { ...step.config, ...config } }]])], { conversationId: 'conv-1', stream, ...options }, { message: 'Hello?', ...input }, {
      neuronRegistry: {
        getConfig: async () => ({ provider: 'openai', model: 'm' }), getModel: async () => ({ bindTools: () => ({}) }),
        callNeuron: async (_n: string, _u: string, _m: Any, { stream: streamed }: Any) => {
          const next = answers[call++] ?? '';
          if (next instanceof Error) throw next;
          const answer = { content: next };
          return streamed ? (async function* () { yield answer; })() : answer;
        },
      },
    });
  };

  it.each([['streamed', true], ['not streamed', false]])('%s: empty twice ends as failed, with a message for the person', async (_name, stream) => {
    const done = await start(['', ''], {}, {}, {}, stream);
    expect([done.status, done.error]).toEqual(['error', NO_ANSWER]);
    const events = done.events.map((e: Any) => e.type);
    expect(events).toContain('run_error');
    expect(events).not.toContain('run_complete');
  });

  it('empty once ends with the second answer', async () => {
    const done = await start(['', 'Hi!']);
    expect([done.status, done.content]).toEqual(['completed', 'Hi!']);
  });

  it('an automation still ends as completed', async () => {
    const done = await start(['', ''], { automationRunId: 'ar-1' }, { _automation: { automationId: 'a' } });
    expect([done.status, done.content]).toEqual(['completed', '']);
  });

  it('a step whose error is only skipped does not end in silence', async () => {
    const done = await start([new Error('the provider is down')], {}, {}, { errorHandling: { onError: 'skip' } });
    expect(done.status).toBe('error');
    expect(done.error).toContain('the provider is down');
  });

  it('a run notes which one it continues before anything else', async () => {
    const done = await start(['Hi!'], { runId: 'run-b', resumeFromRunId: 'run-a' });
    expect(await done.redis.hget('run:step-resume:run-b', '_continues')).toBe('run-a');
  });

  it('nothing of this shows in an ordinary answer', async () => {
    const done = await start(['Hi!']);
    expect([done.status, done.content]).toEqual(['completed', 'Hi!']);
    expect(allText([{ content: done.content }])).not.toContain(ASK_AGAIN);
  });
});
