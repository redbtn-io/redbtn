/**
 * What reaches the usage stream for real adapter output. The LangChain models
 * run for real on a canned HTTP reply, because the counts get lost or invented
 * in their conversion, not in the shapes a hand-written fixture would show.
 */
import { describe, expect, it, vi } from 'vitest';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatOpenAI } from '@langchain/openai';
import { parseUsageEventEntry } from '@redbtn/redtoken';
import { getOrCreateMeteringClient } from '../../src/lib/run/meteringClient';
import { mapAgyUsage } from '../../src/lib/nodes/universal/executors/agyCliExecutor';
import { mapModelUsageEntry, mapResultUsage } from '../../src/lib/nodes/universal/executors/claudeCodeExecutor';
import {
  addStreamUsage, collectToolTurn, executeNeuron,
} from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { mapCodexUsage, parseCodexJsonl } from '../../src/lib/nodes/universal/executors/codexCliExecutor';
import {
  createOpencodeStreamState, handleOpencodeLine, mapOpencodeUsage,
} from '../../src/lib/nodes/universal/executors/opencodeExecutor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const xadd = vi.fn(async (..._args: string[]) => '1-0');
const bundle = getOrCreateMeteringClient({ xadd });

/** The token counts of the published event, as the ledger consumer parses them. */
function published(providerResponse: unknown): Any {
  xadd.mockClear();
  bundle.neuron.recordNeuronCall({
    state: {}, runId: 'run-1', accountId: 'user-1', stepId: 'data.answer', model: 'm', providerResponse,
  });
  const { kind: _kind, model: _model, ...counts } = parseUsageEventEntry(xadd.mock.calls[0].slice(-2)).payload as Any;
  return counts;
}
const unified = (usage_metadata: unknown) => ({ usage_metadata });

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const sse = (events: Any[]) => new Response(
  events.map((e) => `${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } },
);

const claude = (reply: Response, options = {}) => new ChatAnthropic({
  model: 'claude-x', apiKey: 'test', maxTokens: 10, maxRetries: 0,
  clientOptions: { fetch: async () => reply } as Any, ...options,
});
const claudeReply = (usage: Any) => json({
  id: 'm', type: 'message', role: 'assistant', model: 'claude-x', stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'hi' }], usage,
});
/** Output is 0 at the start, so the total doesn't depend on how the two reports are added. */
const claudeStream = ({ output_tokens, ...input }: Any) => sse([
  { type: 'message_start', message: {
    id: 'm', type: 'message', role: 'assistant', model: 'claude-x', content: [], usage: { ...input, output_tokens: 0 },
  } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens } },
  { type: 'message_stop' },
]);

/** Both ways the executor reads a stream: a plain answer and a turn of the tool loop. */
const readers: Array<[string, (model: Any) => Promise<unknown>]> = [
  ['a plain answer', async (model) => {
    let total: Any = null;
    for await (const chunk of await model.stream('x')) total = addStreamUsage(total, chunk);
    return total;
  }],
  ['a tool turn', async (model) => (await collectToolTurn(await model.stream('x'), async () => {})).message],
];

const gpt = (reply: Response) => new ChatOpenAI({
  model: 'gpt-x', apiKey: 'test', maxRetries: 0, streamUsage: true,
  configuration: { fetch: async () => reply } as Any,
});
const gptReply = (usage: Any, system_fingerprint?: string) => json({
  id: 'c', object: 'chat.completion', model: 'gpt-x', usage, system_fingerprint,
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
});

const gptStream = (usage: Any) => sse([
  { choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage },
].map((event) => ({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', ...event })));

describe('a count the provider did not report stays missing', () => {
  const totals = { input_tokens: 100, output_tokens: 20 };
  const none = { inputTokens: 100, outputTokens: 20 };

  it.each([
    ['agy', mapAgyUsage(totals)],
    ['claude-code', mapResultUsage(totals)],
    ['claude-code per model', mapModelUsageEntry({ inputTokens: 100, outputTokens: 20 })],
    ['codex', mapCodexUsage(totals)],
    ['codex over a whole transcript', parseCodexJsonl(JSON.stringify({ type: 'turn.completed', usage: totals })).usage],
  ])('%s', (_name, usage) => {
    expect(published(unified(usage))).toEqual(none);
  });

  it('agy never reports cache writes', () => {
    expect(published(unified(mapAgyUsage({
      input_tokens: 5551, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 8130,
    })))).toEqual({ inputTokens: 13681, outputTokens: 4, cachedInputTokens: 8130, reasoningTokens: 0 });
  });

  it('opencode, and adds up only the steps that report a count', () => {
    const state = createOpencodeStreamState();
    const step = (tokens: Any) => handleOpencodeLine(state, JSON.stringify({ type: 'step_finish', part: { tokens } }));
    step({ input: 100, output: 20 });
    expect(published(unified(mapOpencodeUsage(state)))).toEqual(none);
    step({ input: 1, output: 1, cache: { read: 30 } });
    step({ input: 1, output: 1, cache: { read: 12 } });
    expect(published(unified(mapOpencodeUsage(state))))
      .toEqual({ inputTokens: 144, outputTokens: 22, cachedInputTokens: 42 });
  });

  it('codex adds up only the turns that report a count', () => {
    const turns = [{ ...totals, cached_input_tokens: 40 }, totals, { ...totals, cached_input_tokens: 2 }];
    const { usage } = parseCodexJsonl(turns.map((usage) => JSON.stringify({ type: 'turn.completed', usage })).join('\n'));
    expect(published(unified(usage))).toEqual({ inputTokens: 300, outputTokens: 60, cachedInputTokens: 42 });
  });

  // The adapter fills in 0 for both cache counts.
  it('LangChain Claude, whole or streamed inside the adapter', async () => {
    expect(published(await claude(claudeReply(totals)).invoke('x'))).toEqual(none);
    expect(published(await claude(claudeStream(totals), { streaming: true }).invoke('x'))).toEqual(none);
  });

  it('LangChain OpenAI', async () => {
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    expect(published(await gpt(gptReply(usage)).invoke('x'))).toEqual(none);
  });
});

describe('a reported 0 stays 0', () => {
  const zeros = { cachedInputTokens: 0, cacheWriteInputTokens: 0 };

  it('LangChain Claude', async () => {
    const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const expected = { inputTokens: 100, outputTokens: 20, ...zeros };
    expect(published(await claude(claudeReply(usage)).invoke('x'))).toEqual(expected);
    expect(published(await claude(claudeStream(usage), { streaming: true }).invoke('x'))).toEqual(expected);
    // One reported, one not.
    delete (usage as Any).cache_creation_input_tokens;
    expect(published(await claude(claudeReply(usage)).invoke('x')))
      .toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 });
  });

  it('CLI adapters', () => {
    expect(published(unified(mapCodexUsage({
      input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0,
    })))).toEqual({ inputTokens: 100, outputTokens: 20, ...zeros, reasoningTokens: 0 });
  });
});

describe('parts are never larger than their total', () => {
  // These raw formats count the tokens beside their total: 5 of 12 would be as wrong as 3146 of 12.
  it.each([3146, 5])('raw Claude usage with %i cached tokens beside the input', (cache_read_input_tokens) => {
    expect(published({ usage: {
      input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: 1, cache_read_input_tokens,
    } })).toEqual({ inputTokens: 12, outputTokens: 3 });
  });

  it.each([250, 10])('raw Gemini usage with %i thinking tokens beside the output', (thoughtsTokenCount) => {
    expect(published({ usageMetadata: {
      promptTokenCount: 900, candidatesTokenCount: 40, cachedContentTokenCount: 512, thoughtsTokenCount,
    } })).toEqual({ inputTokens: 900, outputTokens: 40, cachedInputTokens: 512 });
  });

  it('any other provider whose counts do not fit', () => {
    const usage = (cache_read: number, cache_creation: number, reasoning: number) => published(unified({
      input_tokens: 100, output_tokens: 20, input_token_details: { cache_read, cache_creation }, output_token_details: { reasoning },
    }));
    expect(usage(90, 11, 20)).toEqual({ inputTokens: 100, outputTokens: 20, reasoningTokens: 20 });
    expect(usage(90, 10, 21)).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 90, cacheWriteInputTokens: 10 });
  });

  it('keeps the uncached input in the run sample when the cache is not part of it', async () => {
    const sample: Any = { inputTokens: 12, outputTokens: 3 };
    const usage = { input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 3146 };
    await executeNeuron({ neuronId: 'n', userPrompt: 'hi', outputField: 'data.out', structuredOutput: { schema: {} } } as Any, {
      neuronRegistry: {
        getConfig: async () => ({ provider: 'custom', model: 'm' }),
        getModel: async () => ({ withStructuredOutput() { return this; } }),
        callNeuron: async () => ({ content: '{}', usage }),
      },
      meteringClient: { neuron: { recordNeuronCall: () => ({ sample }) } },
      data: { runId: 'run-1' }, parameters: {},
    } as Any);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sample).toMatchObject({ inputTokens: 12, cacheReadInputTokens: 3146, uncachedInputTokens: 12 });
  });
});

describe.each(readers)('streams keep the counts: %s', (_name, read) => {
  it('LangChain Claude: missing, reported as 0, and used', async () => {
    const totals = { input_tokens: 100, output_tokens: 20 };
    const stream = (usage: Any) => read(claude(claudeStream(usage))).then(published);
    expect(await stream(totals)).toEqual({ inputTokens: 100, outputTokens: 20 });
    expect(await stream({ ...totals, cache_read_input_tokens: 0 }))
      .toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 });
    expect(await stream({ ...totals, cache_read_input_tokens: 700, cache_creation_input_tokens: 0 }))
      .toEqual({ inputTokens: 800, outputTokens: 20, cachedInputTokens: 700, cacheWriteInputTokens: 0 });
  });

  it('LangChain OpenAI, with cache writes only in the raw usage', async () => {
    const usage = {
      prompt_tokens: 900, completion_tokens: 40, total_tokens: 940,
      prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 50 }, completion_tokens_details: { reasoning_tokens: 12 },
    };
    const expected = {
      inputTokens: 900, outputTokens: 40, cachedInputTokens: 700, cacheWriteInputTokens: 50, reasoningTokens: 12,
    };
    expect(published(await read(gpt(gptStream(usage))))).toEqual(expected);
    // The same call without streaming. The adapter keeps the raw usage only next to a
    // fingerprint; without one it never shows the cache writes, so they stay missing.
    expect(published(await gpt(gptReply(usage, 'fp')).invoke('x'))).toEqual(expected);
    const { cacheWriteInputTokens: _lost, ...rest } = expected;
    expect(published(await gpt(gptReply(usage)).invoke('x'))).toEqual(rest);
  });
});
