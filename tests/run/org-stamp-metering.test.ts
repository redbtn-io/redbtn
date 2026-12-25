/**
 * Step 3 (org connections): the engine side of the metering pass through.
 * RunOptions carries connectionOrgId and the org stamp (type level, plus
 * the wiring in run.ts); the metering bundle wrapper attaches the stamp
 * to record calls when present and leaves the bundle untouched when not.
 */
import { describe, it, expect, vi } from 'vitest';
import { withOrgStamp } from '../../src/lib/run/meteringClient';
import { ConnectionManager } from '../../src/lib/connections/ConnectionManager';

describe('withOrgStamp', () => {
  const fakeBundle = () => {
    const calls: any[] = [];
    const client = {
      recordNeuronCall: (input: any) => { calls.push(input); return { sample: input }; },
      otherMethod: () => 'untouched',
    };
    return { bundle: { neuron: client, tool: client, resource: client, publisher: {} }, calls };
  };

  it('returns the bundle itself when there is no stamp', () => {
    const { bundle } = fakeBundle();
    expect(withOrgStamp(bundle, undefined)).toBe(bundle);
    expect(withOrgStamp(bundle, null)).toBe(bundle);
    expect(withOrgStamp(bundle, {})).toBe(bundle);
    expect(withOrgStamp(null, { orgId: 'o1' })).toBe(null);
  });

  it('attaches the stamp to record calls when present', () => {
    const { bundle, calls } = fakeBundle();
    const stamp = { orgId: 'org-1', actingOrgId: 'org-1', identityId: 'id-1' };
    const wrapped = withOrgStamp(bundle, stamp);
    expect(wrapped).not.toBe(bundle);
    wrapped.neuron.recordNeuronCall({ runId: 'r1', accountId: 'a1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].orgStamp).toEqual(stamp);
    expect(calls[0].runId).toBe('r1');
    // Non-record methods pass through unwrapped.
    expect(wrapped.neuron.otherMethod()).toBe('untouched');
  });

  it('does not overwrite a stamp a caller already set on the input', () => {
    const { bundle, calls } = fakeBundle();
    const wrapped = withOrgStamp(bundle, { orgId: 'org-1' });
    wrapped.tool.recordNeuronCall({ runId: 'r1', orgStamp: { orgId: 'org-2' } });
    expect(calls[0].orgStamp).toEqual({ orgId: 'org-2' });
  });
});

describe('ConnectionManager gate with an org subject', () => {
  const orgRow: any = {
    connectionId: 'c-org', userId: 'org:org-1', providerId: 'github',
    label: 'Org GitHub', credentials: { apiKey: 'k' }, status: 'active',
    isDefault: true, ownerKind: 'org', orgId: 'org-1',
  };
  const provider: any = { providerId: 'github', authType: 'api_key' };
  const fetcher = {
    fetchConnection: async (id: string) => (id === 'c-org' ? { connection: orgRow, provider } : null),
    fetchDefaultConnection: async () => ({ connection: orgRow, provider }),
    refreshConnection: async () => orgRow,
  };

  it('passes when the run subject is the org principal', async () => {
    const cm = new ConnectionManager({ userId: 'org:org-1', ...fetcher });
    const ctx = await cm.getConnection('c-org');
    expect(ctx).not.toBeNull();
  });

  it('refuses when the run subject is a person', async () => {
    const cm = new ConnectionManager({ userId: 'person-1', ...fetcher });
    const ctx = await cm.getConnection('c-org');
    expect(ctx).toBeNull();
  });
});
