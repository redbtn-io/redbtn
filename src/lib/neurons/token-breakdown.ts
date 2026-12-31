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

/** Read the counts from any provider response. Prefer unified usage over raw copies. */
export function extractTokenBreakdown(response: unknown): TokenBreakdown {
  if (!response || typeof response !== 'object') return {};
  const r = response as any;
  const unified = r.usage_metadata;
  const input = unified?.input_token_details;
  const raw = r.usage ?? r.response_metadata?.usage;
  const gemini = r.usageMetadata;

  // Some adapters fill in 0 for a count the provider left out. The raw usage,
  // when it came along, tells the two apart.
  const pick = (unifiedCounts: unknown[], rawCounts: unknown[]) => {
    const count = unifiedCounts.find(isCount);
    const rawCount = rawCounts.find(isCount);
    return count === 0 && raw && rawCount === undefined ? undefined : count ?? rawCount;
  };
  return reported({
    cachedInputTokens: pick([input?.cache_read, unified?.cacheReadInputTokens], [
      raw?.cache_read_input_tokens, raw?.prompt_tokens_details?.cached_tokens,
      raw?.input_tokens_details?.cached_tokens, gemini?.cachedContentTokenCount,
    ]),
    cacheWriteInputTokens: pick([input?.cache_creation, unified?.cacheCreationInputTokens], [
      raw?.cache_creation_input_tokens,
    ]),
    reasoningTokens: pick([
      unified?.output_token_details?.reasoning, unified?.thinking_tokens, unified?.reasoning_tokens,
      unified?.reasoningTokens,
    ], [
      raw?.completion_tokens_details?.reasoning_tokens, raw?.output_tokens_details?.reasoning_tokens,
      raw?.output_tokens_details?.thinking_tokens, gemini?.thoughtsTokenCount,
    ]),
  });
}
