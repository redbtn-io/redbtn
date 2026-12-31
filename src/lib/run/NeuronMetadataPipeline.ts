import { MeteringPipeline, type UsageEventEnvelope } from '@redbtn/redtoken';
import type { TokenBreakdown } from '../neurons/token-breakdown';

/**
 * For the usage:events consumer. Construct this in place of MeteringPipeline
 * with the same options. redToken 0.0.8 filters payload fields in eventMetadata,
 * after rating and before both the spend-order and direct-ledger paths.
 *
 * It extends the redToken copy this package resolves. A consumer with a newer
 * copy of its own would get the posting behavior of this one instead.
 */
export class NeuronMetadataPipeline extends MeteringPipeline {
  protected override eventMetadata(event: UsageEventEnvelope): Record<string, unknown> {
    const metadata = super.eventMetadata(event);
    if (event.payload.kind === 'neuron') {
      const payload: typeof event.payload & TokenBreakdown = event.payload;
      for (const key of ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens'] as const) {
        const count = payload[key];
        if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
          metadata[key] = count;
        }
      }
    }
    return metadata;
  }
}
