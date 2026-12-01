import { describe, expect, it } from 'vitest';

import { createStreamArchiveJobId } from '../../src/lib/streams/stream-publisher';
import { createRunArchiveJobId } from '../../src/lib/run/run-publisher';

// The archive seq counters expire with the events/state TTL while BullMQ keeps
// completed jobs around for an hour. A job id built from just id+seq repeats
// once the counter restarts, and BullMQ silently drops the "duplicate" job.
describe('archive job ids', () => {
  it('stream ids differ when the seq counter restarts', () => {
    const first = createStreamArchiveJobId('sess-1', 1, 1782417223000);
    const second = createStreamArchiveJobId('sess-1', 1, 1782417523000);
    expect(first).toBe('sess-1_1782417223000_1');
    expect(second).not.toBe(first);
  });

  it('run ids differ when the seq counter restarts', () => {
    const first = createRunArchiveJobId('run_abc', 7, 1782417223000);
    const second = createRunArchiveJobId('run_abc', 7, 1782420823000);
    expect(first).toBe('run_abc_1782417223000_7');
    expect(second).not.toBe(first);
  });

  it('never contains a colon (BullMQ rejects colons in custom job ids)', () => {
    expect(createRunArchiveJobId('run_abc', 1)).not.toContain(':');
    expect(createStreamArchiveJobId('sess-1', 1)).not.toContain(':');
  });
});
