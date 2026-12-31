import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { MeteringPipeline, parseUsageEventEntry, Rater } from '@redbtn/redtoken';
// From the package root: that's the only path the ledger consumer can import.
import { NeuronMetadataPipeline } from '../../src/index';
import { getOrCreateMeteringClient } from '../../src/lib/run/meteringClient';
import { mapCodexUsage } from '../../src/lib/nodes/universal/executors/codexCliExecutor';
import { mapAgyUsage } from '../../src/lib/nodes/universal/executors/agyCliExecutor';
import { mapResultUsage, mapModelUsageEntry } from '../../src/lib/nodes/universal/executors/claudeCodeExecutor';
import {
  createOpencodeStreamState, handleOpencodeLine, mapOpencodeUsage,
} from '../../src/lib/nodes/universal/executors/opencodeExecutor';

// The compiler loads its built siblings with require(), which can't resolve here.
vi.mock('../../src/lib/graphs/compiler', () => ({}));

// Exercise the real redToken sample builder, publisher and stream parser. Inspect
// the serialized data, since mutating the returned sample is already too late.
const xadd = vi.fn(async (..._args: string[]) => '1-0');
const bundle = getOrCreateMeteringClient({ xadd });
function publish(model: string, providerResponse: unknown) {
  xadd.mockClear();
  const { envelope, sample } = bundle.neuron.recordNeuronCall({
    state: {}, runId: 'run-1', accountId: 'user-1', stepId: 'data.answer:cli:x123',
    nodeId: 'agent', model, providerResponse,
  });
  expect(xadd).toHaveBeenCalledOnce();
  const args = xadd.mock.calls[0];
  const wire = parseUsageEventEntry(args.slice(-2));
  expect(wire.idempotencyKey).toBe(envelope.idempotencyKey);
  expect(wire.payload).toMatchObject({ model, inputTokens: sample.inputTokens, outputTokens: sample.outputTokens });
  return wire;
}

const rate = { pattern: 'default', inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10 };
const card = { version: 1, dollarsPerRedToken: 0.001, marginMultiplier: 1, neurons: [rate] };
const rater = new Rater({ getEffectiveAt: async () => card } as any);
const unified = (usage_metadata: unknown) => ({ usage_metadata });

const transcript = readFileSync('tests/fixtures/claude-code-stream-json-turn.jsonl', 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));
const result = transcript.find(event => event.type === 'result');
const claude = 'claude-code/' + transcript.find(event => event.subtype === 'init').model;
const oc = createOpencodeStreamState();
for (const tokens of [
  { input: 100, output: 10, reasoning: 50, cache: { read: 0, write: 0 } },
  { input: 20, output: 5, reasoning: 0, cache: { read: 300, write: 7 } },
]) {
  handleOpencodeLine(oc, JSON.stringify({ type: 'step_finish', part: { tokens } }));
}

// Recorded provider shapes from the executor, stream and prompt-cache suites.
it.each([
  ['codex-cli/gpt-6', unified(mapCodexUsage({
    input_tokens: 16611, cached_input_tokens: 16302, cache_write_input_tokens: 0,
    output_tokens: 110, reasoning_output_tokens: 24,
  })), 16611, 110, { cachedInputTokens: 16302, cacheWriteInputTokens: 0, reasoningTokens: 24 }],
  ['agy-cli/gemini', unified(mapAgyUsage({
    input_tokens: 165673, output_tokens: 13529, thinking_tokens: 10137, cache_read_tokens: 839027,
  })), 1004700, 13529, { cachedInputTokens: 839027, reasoningTokens: 10137 }],
  [claude, unified(mapResultUsage(result.usage)), 3669, 119,
    { cachedInputTokens: 0, cacheWriteInputTokens: 3667, reasoningTokens: 0 }],
  ['claude-code/claude-haiku', unified(mapModelUsageEntry({
    inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 5, cacheCreationInputTokens: 0,
  })), 7, 4, { cachedInputTokens: 5, cacheWriteInputTokens: 0 }],
  ['copilot-sdk/gpt-5', unified({
    input_tokens: 10, output_tokens: 4, input_token_details: { cache_creation: 1, cache_read: 2 }, reasoning_tokens: 3,
  }), 10, 4, { cachedInputTokens: 2, cacheWriteInputTokens: 1, reasoningTokens: 3 }],
  ['opencode-cli/zen', unified(mapOpencodeUsage(oc)), 427, 65,
    { cachedInputTokens: 300, cacheWriteInputTokens: 7, reasoningTokens: 50 }],
  ['anthropic', unified({
    input_tokens: 3148, output_tokens: 4, input_token_details: { cache_creation: 146, cache_read: 3000 },
  }), 3148, 4, { cachedInputTokens: 3000, cacheWriteInputTokens: 146 }],
  ['anthropic-raw', { usage: {
    input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 3146,
  } }, 12, 3, {}],
  ['openai', unified({
    input_tokens: 500, output_tokens: 25,
    input_token_details: { cache_read: 300 }, output_token_details: { reasoning: 2 },
  }), 500, 25, { cachedInputTokens: 300, reasoningTokens: 2 }],
  ['openai-raw', { usage: {
    prompt_tokens: 900, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 768 },
    completion_tokens_details: { reasoning_tokens: 12 },
  } }, 900, 40, { cachedInputTokens: 768, reasoningTokens: 12 }],
  ['openai-responses', {
    usage_metadata: { input_tokens: 900, output_tokens: 40 },
    response_metadata: { usage: {
      input_tokens_details: { cached_tokens: 768 }, output_tokens_details: { reasoning_tokens: 12 },
    } },
  }, 900, 40, { cachedInputTokens: 768, reasoningTokens: 12 }],
  ['gemini', { usageMetadata: {
    promptTokenCount: 900, candidatesTokenCount: 40, cachedContentTokenCount: 512, thoughtsTokenCount: 10,
  } }, 900, 40, { cachedInputTokens: 512 }],
  ['ollama', { prompt_eval_count: 10, eval_count: 4 }, 10, 4, {}],
  ['legacy', unified({ input_tokens: 10, output_tokens: 4 }), 10, 4, {}],
] as const)('preserves %s totals, charge and settlement metadata', async (model, response, inputTokens, outputTokens, details) => {
  const event = publish(model, response);
  const baseline = { kind: 'neuron' as const, model, inputTokens, outputTokens };
  expect(event.payload).toEqual({ ...baseline, ...details });
  const before = rater.rateWithCard(baseline, card as any);
  expect(rater.rateWithCard(event.payload, card as any)).toEqual(before);

  const post = vi.fn();
  const pipeline = new NeuronMetadataPipeline({
    redis: { get: async () => null, set: vi.fn() } as any, ledger: { post } as any, rater,
  });
  await pipeline.process(event);
  expect(post).toHaveBeenCalledOnce();
  const entry = post.mock.calls[0][0];
  expect(entry.legs[0].amount).toBe(before.redTokens);
  expect(entry.context).toMatchObject({ ...baseline, ...details });
});

it('passes only neuron counters into the spend-order charge', async () => {
  const event = publish('api', unified({ input_tokens: 24, output_tokens: 7 }));
  Object.assign(event.payload, {
    cachedInputTokens: 14, cacheWriteInputTokens: -5, reasoningTokens: '2', accountId: 'foreign',
  });
  const charge = vi.fn();
  const pipeline = new NeuronMetadataPipeline({
    redis: { get: async () => null, set: vi.fn() }, rater, spendOrder: { charge },
  } as any);
  await pipeline.process(event);
  expect(charge).toHaveBeenCalledOnce();
  const { context } = charge.mock.calls[0][0];
  expect(context.cachedInputTokens).toBe(14);
  expect(context).not.toHaveProperty('cacheWriteInputTokens');
  expect(context).not.toHaveProperty('reasoningTokens');
  expect(context).not.toHaveProperty('accountId');
});

it.each([
  ['input', { cachedInputTokens: 20, cacheWriteInputTokens: 5, reasoningTokens: 7 }, { reasoningTokens: 7 }],
  ['output', { cachedInputTokens: 20, cacheWriteInputTokens: 4, reasoningTokens: 8 }, { cachedInputTokens: 20, cacheWriteInputTokens: 4 }],
])('does not post parts of the %s that are larger than their total', async (_total, counts, kept) => {
  const event = publish('api', unified({ input_tokens: 24, output_tokens: 7 }));
  Object.assign(event.payload, counts);
  const post = vi.fn();
  await new NeuronMetadataPipeline({
    redis: { get: async () => null, set: vi.fn() } as any, ledger: { post } as any, rater,
  }).process(event);
  const { cachedInputTokens, cacheWriteInputTokens, reasoningTokens, inputTokens, outputTokens } = post.mock.calls[0][0].context;
  expect({ inputTokens, outputTokens }).toEqual({ inputTokens: 24, outputTokens: 7 });
  expect({ cachedInputTokens, cacheWriteInputTokens, reasoningTokens }).toEqual(kept);
});

it('omits invalid counters and retains an explicit zero without falling through to a raw copy', () => {
  const event = publish('openai', {
    usage_metadata: {
      input_tokens: 100, output_tokens: 3,
      input_token_details: { cache_read: 0, cache_creation: -1 },
      output_token_details: { reasoning: Infinity },
    },
    usage: { prompt_tokens_details: { cached_tokens: 50 } },
  });
  expect(event.payload).toEqual({
    kind: 'neuron', model: 'openai', inputTokens: 100, outputTokens: 3, cachedInputTokens: 0,
  });
});

it('replays Claude Code with a free or missing rate and a paid fallback', async () => {
  const event = publish(claude, unified(mapResultUsage(result.usage)));
  const post = vi.fn();
  const redis = { get: async () => null, set: vi.fn() };
  const free = { ...rate, pattern: 'claude-code/*', inputUsdPerMillionTokens: 0, outputUsdPerMillionTokens: 0 };
  // Use the stock consumer to pin the existing posting behavior.
  for (const neurons of [[], [free, rate], [rate]]) {
    const pipeline = new MeteringPipeline({
      redis, ledger: { post }, rater: new Rater({ getEffectiveAt: async () => ({ ...card, neurons }) }),
    } as any);
    const decision = await pipeline.process(event);
    expect(decision.outcome).toBe(neurons.length === 1 ? 'posted' : 'free');
  }
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][0].legs[0].amount).toBeCloseTo(8.528, 8);
});
