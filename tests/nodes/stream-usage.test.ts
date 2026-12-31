import { describe, expect, it } from 'vitest';
import { AIMessageChunk } from '@langchain/core/messages';
import { addStreamUsage, collectToolTurn } from '../../src/lib/nodes/universal/executors/neuronExecutor';

const part = (input: number, output: number, details = {}) => new AIMessageChunk({
  content: 'x', usage_metadata: { input_tokens: input, output_tokens: output, total_tokens: input + output, ...details },
});
const add = (chunks: any[]) => chunks.reduce(addStreamUsage, null)?.usage_metadata;

describe('token usage of a stream', () => {
  it('keeps the input Claude sends first and the output it sends last', () => {
    expect(add([
      part(900, 0, { input_token_details: { cache_creation: 100, cache_read: 700 } }),
      new AIMessageChunk({ content: 'Hello' }), part(0, 40),
    ])).toEqual({ input_tokens: 900, output_tokens: 40, total_tokens: 940, input_token_details: { cache_creation: 100, cache_read: 700 } });
  });

  it('adds up what Gemini sends per chunk and counts its cached tokens once', () => {
    const cached = { input_token_details: { cache_read: 300 } };
    expect(add([part(500, 10, cached), part(0, 15, cached), part(0, 0, cached)]))
      .toEqual({ input_tokens: 500, output_tokens: 25, total_tokens: 525, input_token_details: { cache_read: 300 } });
  });

  it('leaves a single final report as it is', () => {
    const usage = { input_tokens: 12, output_tokens: 3, total_tokens: 15, output_token_details: { reasoning: 2 } };
    expect(add([new AIMessageChunk({ content: 'Hi' }), { usage_metadata: usage, response_metadata: { usage: { prompt_tokens: 12 } } }])).toEqual(usage);
  });

  it('falls back to raw provider usage and reports nothing when there is none', () => {
    const raw = { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } };
    expect([{ content: 'a' }, raw, { content: 'b' }].reduce(addStreamUsage, null)).toBe(raw);
    expect([{ content: 'a' }].reduce(addStreamUsage, null)).toBeNull();
  });

  it('keeps counts that only the raw usage has, before, in or after the chunk with the totals', () => {
    const raw = { response_metadata: { usage: {
      input_tokens_details: { cached_tokens: 768 }, output_tokens_details: { reasoning_tokens: 12 },
    } } };
    const usage_metadata = { input_tokens: 900, output_tokens: 40, total_tokens: 940 };
    const expected = {
      ...usage_metadata, input_token_details: { cache_read: 768 }, output_token_details: { reasoning: 12 },
    };
    expect(add([{ usage_metadata, ...raw }])).toEqual(expected);
    expect(add([raw, { usage_metadata }])).toEqual(expected);
    expect(add([{ usage_metadata }, raw])).toEqual(expected);
  });

  it('ignores invalid counts instead of turning them into 0 or losing valid ones', () => {
    const details = (cache_read: unknown, cache_creation: unknown) => ({ input_token_details: { cache_read, cache_creation } });
    expect(add([part(900, 0, details(500, -1)), part(0, 40, details(NaN, undefined))]).input_token_details)
      .toEqual({ cache_read: 500 });
  });

  it('counts a turn with tools the same way', async () => {
    const cached = { input_token_details: { cache_read: 300 } };
    async function* turn() { yield part(500, 10, cached); yield part(0, 15, cached); }
    const { message } = await collectToolTurn(turn(), async () => {});
    expect(message.usage_metadata).toEqual({ input_tokens: 500, output_tokens: 25, total_tokens: 525, input_token_details: { cache_read: 300 } });
  });
});
