/**
 * What the token totals of a model call are made of, for every provider.
 *
 * Ledger entries can't be corrected later, so a count nobody reported stays
 * missing. A 0 always means that the provider said 0.
 */
export interface TokenBreakdown {
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
}

type Counts<K extends string> = Partial<Record<K, number>>;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Add the reported counts to `sum`. A name without any reported count stays missing. */
export function addReported<K extends string>(sum: Counts<K>, counts: Partial<Record<K, unknown>>): Counts<K> {
  const result = { ...sum };
  for (const name of Object.keys(counts) as K[]) {
    const value = counts[name];
    if (isCount(value)) result[name] = (result[name] ?? 0) + value;
  }
  return result;
}

/** Only the counts that were reported. */
export function reported<K extends string>(counts: Partial<Record<K, unknown>>): Counts<K> {
  return addReported({}, counts);
}

/**
 * The counts that fit into the totals they are stored with. One that doesn't
 * fit was counted beside its total, so it is left out rather than cut down.
 */
export function partsOfTotals(
  counts: { [K in keyof TokenBreakdown]?: unknown },
  totals: { inputTokens: number; outputTokens: number },
): TokenBreakdown {
  const { cachedInputTokens, cacheWriteInputTokens, reasoningTokens } = reported(counts);
  const inputFits = (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0) <= totals.inputTokens;
  const outputFits = (reasoningTokens ?? 0) <= totals.outputTokens;
  return reported({
    ...(inputFits && { cachedInputTokens, cacheWriteInputTokens }),
    ...(outputFits && { reasoningTokens }),
  });
}

/**
 * Read the counts from any provider response. Prefer unified usage over raw copies.
 *
 * Some raw formats count these tokens beside their totals, where only a unified
 * total has them added. Without one they are no part of the total, whatever
 * their size, and are returned only with `besideTotals`.
 */
export function extractTokenBreakdown(response: unknown, { besideTotals = false } = {}): TokenBreakdown {
  if (!response || typeof response !== 'object') return {};
  const r = response as any;
  const unified = r.usage_metadata;
  const input = unified?.input_token_details;
  const raw = r.usage ?? r.response_metadata?.usage;
  const gemini = r.usageMetadata;
  const withBeside = Boolean(unified) || besideTotals;

  // Some adapters fill in 0 for a count the provider left out. The raw usage,
  // when it came along, tells the two apart.
  const pick = (unifiedCounts: unknown[], rawCounts: unknown[]) => {
    const count = unifiedCounts.find(isCount);
    const rawCount = rawCounts.find(isCount);
    return count === 0 && raw && rawCount === undefined ? undefined : count ?? rawCount;
  };
  return reported({
    cachedInputTokens: pick([input?.cache_read, unified?.cacheReadInputTokens], [
      withBeside && raw?.cache_read_input_tokens, raw?.prompt_tokens_details?.cached_tokens,
      raw?.input_tokens_details?.cached_tokens, gemini?.cachedContentTokenCount,
    ]),
    cacheWriteInputTokens: pick([input?.cache_creation, unified?.cacheCreationInputTokens], [
      withBeside && raw?.cache_creation_input_tokens, raw?.prompt_tokens_details?.cache_write_tokens,
    ]),
    reasoningTokens: pick([
      unified?.output_token_details?.reasoning, unified?.thinking_tokens, unified?.reasoning_tokens,
      unified?.reasoningTokens,
    ], [
      raw?.completion_tokens_details?.reasoning_tokens, raw?.output_tokens_details?.reasoning_tokens,
      raw?.output_tokens_details?.thinking_tokens, withBeside && gemini?.thoughtsTokenCount,
    ]),
  });
}
