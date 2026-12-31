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

const gpt = (reply: Response) => new ChatOpenAI({
  model: 'gpt-x', apiKey: 'test', maxRetries: 0, streamUsage: true,
  configuration: { fetch: async () => reply } as Any,
});
const gptReply = (usage: Any) => json({
  id: 'c', object: 'chat.completion', model: 'gpt-x', usage,
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
});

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
