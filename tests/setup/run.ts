import { aroundEach } from 'vitest';
import { withRunPublisher } from '../../src/lib/run/identity';

/** Bind an authenticated dispatcher for tests that invoke an executor directly. */
export function useRun(user: string, fields: Record<string, unknown> = {}) {
  aroundEach(run => withRunPublisher({ user, ...fields }, run));
}
