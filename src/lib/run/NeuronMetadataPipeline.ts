import { MeteringPipeline, type UsageEventEnvelope } from '@redbtn/redtoken';
import { partsOfTotals, type TokenBreakdown } from '../neurons/token-breakdown';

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
    if (event.payload.kind !== 'neuron') return metadata;
    // Checked again here: entries can't be corrected once they are posted.
    const payload: typeof event.payload & TokenBreakdown = event.payload;
    return { ...metadata, ...partsOfTotals(payload, payload) };
  }
}
