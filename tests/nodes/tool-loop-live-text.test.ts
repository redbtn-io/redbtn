import { describe, expect, it, vi } from 'vitest';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { collectToolTurn, runNativeToolUseLoop } from '../../src/lib/nodes/universal/executors/neuronExecutor';

type Turn = AIMessageChunk[];
const text = (content: string) => new AIMessageChunk({ content });
const call = (id: string, args: object, index = 0) => new AIMessageChunk({
  content: '', tool_call_chunks: [{ id, name: 'look', args: JSON.stringify(args), index, type: 'tool_call_chunk' }],
});
const long = 'Lisbon in May is warm, dry and not yet crowded, so plan to be outside for most of the day and book only dinners. ';

async function* play(chunks: Turn) { yield* chunks; }

async function run(turns: Turn[], config: object = {}) {
  const shown: string[] = [], options: any[] = [], sent: any[][] = [];
  const look = vi.fn(async () => ({ ok: true }));
  const answer = await runNativeToolUseLoop({
    config: { userPrompt: 'x', outputField: 'result', stream: true, streamToolTurns: true, ...config } as any,
    state: { data: {}, runPublisher: {
      chunk: async (s: string) => { shown.push(s); }, toolStart: async () => {}, toolComplete: async () => {}, toolError: async () => {},
    } } as any,
    model: { bindTools: () => ({}) }, baseMessages: [{ role: 'user', content: 'hi' }],
    resolvedTools: [{ name: 'look', description: '', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, source: 'native', invoke: look }],
    neuronId: 'n', userId: 'u', callRunId: undefined, abortSignal: undefined,
    neuronRegistry: { callNeuron: async (_n: string, _u: string, messages: any[], opts: any) => {
      options.push(opts); sent.push([...messages]);
      const turn = turns[options.length - 1];
      return opts.stream ? play(turn) : turn.reduce((a, b) => a.concat(b));
    } },
  } as any);
  return { answer, shown, options, sent, look };
}

describe('text of a turn with tools', () => {
  it('appears while it is written and is shown once', async () => {
    const { answer, shown, options } = await run([[text(long), text(long), text('End.')]]);
    expect(shown).toEqual([long + long, 'End.']);
    expect(answer).toBe(shown.join(''));
    expect(options[0]).toMatchObject({ stream: true, invokeOptions: { callbacks: [] } });
  });

  it('shows a short answer whole', async () => {
    const { answer, shown } = await run([[text('Li'), text('ma.')]]);
    expect(shown).toEqual(['Lima.']);
    expect(answer).toBe('Lima.');
  });

  it('keeps a short remark before a tool call hidden and hands on whole messages', async () => {
    const { answer, shown, look, sent } = await run([
      [text('I will look.'), call('a', { q: 'one' }), call('b', { q: 'two' }, 1)], [text('Found it.')],
    ]);
    expect(look.mock.calls.map((c: any[]) => c[0])).toEqual([{ q: 'one' }, { q: 'two' }]);
    expect(shown).toEqual(['Found it.']);
    expect(answer).toBe('Found it.');
    const turn = sent[1].find(m => m instanceof AIMessage);
    expect(turn).not.toBeInstanceOf(AIMessageChunk);
    expect(turn.tool_calls.map((c: any) => c.id)).toEqual(['a', 'b']);
  });

  it('waits for the whole answer by default and with a completion check', async () => {
    for (const config of [{ streamToolTurns: undefined }, { completion: { requireMatch: 'End' } }]) {
      const { shown, options } = await run([[text(long), text(long), text('End.')]], config);
      expect(shown).toEqual([long + long + 'End.']);
      expect(options[0].stream).toBe(false);
    }
  });

  it('gives up on a stream that stalls, even one that never closes', async () => {
    const stuck = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}), return: () => new Promise<never>(() => {}) }) };
    await expect(collectToolTurn(stuck, async () => {}, 20)).rejects.toThrow('stalled');
  });
});
