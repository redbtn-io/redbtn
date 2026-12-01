/**
 * Step 5 carried ship condition (Step 4 review Note 1): the automation
 * bucket call in the org branch of resolveSecrets must carry the org
 * principal as userId and scopedOnly true, mirroring the org bucket call
 * above it. The package resolve is mocked as a bucket store keyed by
 * scope, scopeId, and userId, honoring scopedOnly the way the real
 * package does: a scoped level pinned to a userId returns only that
 * principal's documents, and the global fallback levels stay off.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { resolveSecrets, SecretsOrgError } from '../../src/lib/run/enrich-input';

const ORG = 'org-pin';
const PRINCIPAL = `org:${ORG}`;
const PERSON = 'person-9';

// Bucket key: scope:scopeId:userId. The same automation bucket holds a
// person written document and an org principal document side by side,
// plus a same named global document owned by the system principal.
const buckets: Record<string, Record<string, string>> = {
  [`org:${ORG}:${PRINCIPAL}`]: { PIN_KEY: 'test-value-org-bucket', ORG_ONLY: 'test-value-org-only' },
  [`automation:auto-pin:${PRINCIPAL}`]: { PIN_KEY: 'test-value-auto-org' },
  [`automation:auto-pin:${PERSON}`]: { PIN_KEY: 'test-value-auto-person', PERSON_ONLY: 'test-value-person-only' },
  'global::system': { PIN_KEY: 'test-value-global', PERSON_ONLY: 'test-value-global' },
};

const resolveMock = vi.hoisted(() => vi.fn());
vi.mock('@redbtn/redsecrets', () => ({ repository: { resolve: resolveMock } }));

const originalDb = (mongoose.connection as { db?: unknown }).db;
beforeEach(() => {
  resolveMock.mockClear();
  resolveMock.mockImplementation(async (_db: unknown, input: any) => {
    const out: Record<string, string> = {};
    // A scoped call with no userId and no scopedOnly returns whatever
    // document sits in the bucket (the pre fix behavior the pin removes):
    // modeled here as the person written document winning, which is the
    // leak the condition names. The pin tests fail against that shape.
    const exact = buckets[`${input.scope}:${input.scopeId ?? ''}:${input.userId ?? ''}`];
    if (exact) { for (const n of input.names) if (n in exact) out[n] = exact[n]; }
    if (!input.userId && !input.scopedOnly && input.scope === 'automation') {
      const anyDoc = buckets[`automation:${input.scopeId}:${PERSON}`];
      if (anyDoc) for (const n of input.names) if (!(n in out) && n in anyDoc) out[n] = anyDoc[n];
    }
    if (!input.scopedOnly) {
      const global = buckets['global::system'];
      for (const n of input.names) if (!(n in out) && n in global) out[n] = global[n];
    }
    return out;
  });
  (mongoose.connection as { db?: unknown }).db = { collection: () => ({}) };
});
afterAll(() => { (mongoose.connection as { db?: unknown }).db = originalDb; });

const orgAutoDoc = { automationId: 'auto-pin', userId: PRINCIPAL, ownerKind: 'org', orgId: ORG, secretNames: [] } as any;

describe('org automation bucket pin (Step 5 carried condition)', () => {
  it('org run does not resolve a person written automation bucket document', async () => {
    const { resolvedSecrets } = await resolveSecrets({}, PERSON, orgAutoDoc, 'run-pin-1', ['PIN_KEY'], undefined, undefined, { orgId: ORG });
    expect(resolvedSecrets.PIN_KEY).not.toBe('test-value-auto-person');
    // A name that exists only in the person written document fails closed.
    await expect(resolveSecrets({}, PERSON, orgAutoDoc, 'run-pin-1b', ['PERSON_ONLY'], undefined, undefined, { orgId: ORG })).rejects.toBeInstanceOf(SecretsOrgError);
  });

  it('org run resolves an org principal automation bucket document above the org bucket', async () => {
    const { resolvedSecrets } = await resolveSecrets({}, PERSON, orgAutoDoc, 'run-pin-2', ['PIN_KEY', 'ORG_ONLY'], undefined, undefined, { orgId: ORG });
    expect(resolvedSecrets.PIN_KEY).toBe('test-value-auto-org');
    expect(resolvedSecrets.ORG_ONLY).toBe('test-value-org-only');
  });

  it('org automation bucket call is pinned', async () => {
    await resolveSecrets({}, PERSON, orgAutoDoc, 'run-pin-3', ['PIN_KEY'], undefined, undefined, { orgId: ORG });
    const inputs = resolveMock.mock.calls.map((c) => c[1]);
    const autoCall = inputs.find((i: any) => i.scope === 'automation');
    expect(autoCall).toEqual(expect.objectContaining({ scope: 'automation', scopeId: 'auto-pin', userId: PRINCIPAL, scopedOnly: true }));
    const orgCall = inputs.find((i: any) => i.scope === 'org');
    expect(orgCall).toEqual(expect.objectContaining({ userId: PRINCIPAL, scopedOnly: true }));
  });

  it('person run automation bucket behavior unchanged', async () => {
    const personDoc = { automationId: 'auto-pin', userId: PERSON, secretNames: [] } as any;
    const { resolvedSecrets } = await resolveSecrets({}, PERSON, personDoc, 'run-pin-4', ['PERSON_ONLY']);
    expect(resolvedSecrets.PERSON_ONLY).toBe('test-value-person-only');
    const inputs = resolveMock.mock.calls.map((c) => c[1]);
    const autoCall = inputs.find((i: any) => i.scope === 'automation');
    // The non org branch keeps its shipped shape: owner userId, no scopedOnly.
    expect(autoCall.userId).toBe(PERSON);
    expect(autoCall.scopedOnly).toBeUndefined();
  });
});
