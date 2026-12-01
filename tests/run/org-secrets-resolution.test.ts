/**
 * Step 4: org run secret resolution in enrich-input.
 *
 * The package resolve is mocked as a bucket store: it answers from the
 * bucket the input addresses, honoring scopedOnly the way the real
 * package does (scoped bucket pinned to the given userId, no global
 * fallback). Buckets: an org bucket, a fixture org owned automation
 * bucket, a person's user bucket, and a global bucket.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { resolveSecrets, SecretsOrgError, SecretsDelegationError } from '../../src/lib/run/enrich-input';

const ORG = 'org-1';
const PRINCIPAL = `org:${ORG}`;

const buckets: Record<string, Record<string, string>> = {
  [`org:${ORG}:${PRINCIPAL}`]: { ORG_KEY: 'test-value-org', SHARED_KEY: 'test-value-org-shared' },
  'automation:auto-org:': { SHARED_KEY: 'test-value-automation', AUTO_KEY: 'test-value-auto' },
  'user:seater-1:seater-1': { SEATER_KEY: 'test-value-seater' },
  'global:system': { ORG_KEY: 'test-value-global', GLOBAL_ONLY: 'test-value-global-only' },
};

const resolveMock = vi.hoisted(() => vi.fn());
vi.mock('@redbtn/redsecrets', () => ({ repository: { resolve: resolveMock } }));

const originalDb = (mongoose.connection as { db?: unknown }).db;
beforeEach(() => {
  resolveMock.mockClear();
  resolveMock.mockImplementation(async (_db: unknown, input: any) => {
    const out: Record<string, string> = {};
    const scoped = buckets[`${input.scope}:${input.scopeId}:${input.userId ?? ''}`] ?? buckets[`${input.scope}:${input.scopeId}:`] ?? {};
    for (const n of input.names) if (n in scoped) out[n] = scoped[n];
    if (!input.scopedOnly && input.userId) {
      const global = buckets['global:system'];
      for (const n of input.names) if (!(n in out) && n in global && input.userId === 'system') out[n] = global[n];
    }
    return out;
  });
  (mongoose.connection as { db?: unknown }).db = { collection: () => ({}) };
});
afterAll(() => { (mongoose.connection as { db?: unknown }).db = originalDb; });

const orgAutoDoc = { automationId: 'auto-org', userId: PRINCIPAL, ownerKind: 'org', orgId: ORG, secretNames: [] } as any;

describe('org run secret resolution (Step 4)', () => {
  it('resolves the org bucket with scopedOnly and the org principal, and never a same named global', async () => {
    const { resolvedSecrets } = await resolveSecrets({}, 'owner-1', null, 'run-org-1', ['ORG_KEY'], undefined, undefined, { orgId: ORG });
    expect(resolvedSecrets.ORG_KEY).toBe('test-value-org');
    const inputs = resolveMock.mock.calls.map((c) => c[1]);
    expect(inputs).toEqual([expect.objectContaining({ scope: 'org', scopeId: ORG, userId: PRINCIPAL, scopedOnly: true })]);
  });

  it('resolves a fixture automation bucket above the org bucket', async () => {
    const { resolvedSecrets } = await resolveSecrets({}, 'owner-1', orgAutoDoc, 'run-org-2', ['SHARED_KEY', 'AUTO_KEY', 'ORG_KEY'], undefined, undefined, { orgId: ORG });
    expect(resolvedSecrets.SHARED_KEY).toBe('test-value-automation');
    expect(resolvedSecrets.AUTO_KEY).toBe('test-value-auto');
    expect(resolvedSecrets.ORG_KEY).toBe('test-value-org');
  });

  it('fails closed on a name that exists only in a person bucket or the global bucket', async () => {
    await expect(resolveSecrets({}, 'owner-1', null, 'run-org-3', ['SEATER_KEY'], undefined, undefined, { orgId: ORG })).rejects.toBeInstanceOf(SecretsOrgError);
    await expect(resolveSecrets({}, 'owner-1', null, 'run-org-4', ['GLOBAL_ONLY'], undefined, undefined, { orgId: ORG })).rejects.toBeInstanceOf(SecretsOrgError);
  });

  it('refuses a run carrying both a caller delegation and an org subject', async () => {
    await expect(resolveSecrets({}, 'owner-1', null, 'run-org-5', ['ORG_KEY'], 'seater-1', undefined, { orgId: ORG })).rejects.toThrow(/exactly one secret subject/);
  });

  it('a seat run never resolves an org bucket: a delegated run resolves only the seater user bucket and fails closed on the org name', async () => {
    // The identity is seated in the org that owns ORG_KEY; the run is a
    // delegated (seat) run, so resolution is the caller's user bucket
    // only, exactly as today, and the org name is missing there.
    await expect(resolveSecrets({}, 'owner-1', null, 'run-seat-1', ['ORG_KEY'], 'seater-1')).rejects.toBeInstanceOf(SecretsDelegationError);
    const inputs = resolveMock.mock.calls.map((c) => c[1]);
    expect(inputs.every((i: any) => i.scope !== 'org')).toBe(true);
    const { resolvedSecrets } = await resolveSecrets({}, 'owner-1', null, 'run-seat-2', ['SEATER_KEY'], 'seater-1');
    expect(resolvedSecrets.SEATER_KEY).toBe('test-value-seater');
  });

  it('a person run is unchanged: automation bucket then owner global shape, no org call', async () => {
    const doc = { automationId: 'auto-org', userId: 'owner-1', secretNames: [] } as any;
    await resolveSecrets({}, 'owner-1', doc, 'run-person-1', ['AUTO_KEY']);
    const inputs = resolveMock.mock.calls.map((c) => c[1]);
    expect(inputs).toEqual([expect.objectContaining({ scope: 'automation', scopeId: 'auto-org', userId: 'owner-1' })]);
  });
});
