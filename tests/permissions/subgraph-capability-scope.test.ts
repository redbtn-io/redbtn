/**
 * Subgraph-scoped capability profiles.
 *
 * A trusted subgraph (system, or owned by the run's user) that declares its own
 * `capabilities` runs under THAT profile for the duration of its invocation,
 * restoring the parent's when it returns. graphExecutor registers the profile
 * keyed by a unique per-invocation scopeId (the ephemeral thread_id) and runs
 * the child inside `withGraphScope(scopeId)`; getCapabilityProfile resolves it.
 * This test covers the resolution contract in contextLookup.
 */
import { describe, it, expect } from 'vitest';
import {
  getCapabilityProfile,
  setSubgraphProfile,
  clearSubgraphProfile,
} from '../../src/lib/run/contextLookup';
import { withGraphScope, withRunPublisher } from '../../src/lib/run/identity';

const parentProfile = {
  name: 'parent',
  capabilities: [{ resource: 'state', actions: ['read'], selector: '*' }],
};
const subProfile = {
  name: 'sub',
  capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }],
};

const state = { data: { runId: 'r1' }, capabilityProfile: parentProfile };
const inScope = <T>(scope: string, read: () => T): T =>
  withRunPublisher({ user: 'owner' }, () => withGraphScope(scope, read));
const nameIn = (scope: string, from: object = state) => inScope(scope, () => getCapabilityProfile(from)?.name);

describe('subgraph-scoped capability profile', () => {
  it('with no scope, resolves the parent (state-carried) profile', () => {
    expect(getCapabilityProfile(state)?.name).toBe('parent');
  });

  it('with a registered scope, resolves the SUBGRAPH profile (can widen)', () => {
    setSubgraphProfile('scope-a', subProfile);
    expect(nameIn('scope-a')).toBe('sub');
    clearSubgraphProfile('scope-a');
  });

  it('after the scope is cleared, restores the parent profile', () => {
    setSubgraphProfile('scope-b', subProfile);
    expect(nameIn('scope-b')).toBe('sub');
    clearSubgraphProfile('scope-b');
    expect(nameIn('scope-b')).toBe('parent');
  });

  it('an unknown/ghost scope falls back to the parent (fail-safe, no fabrication)', () => {
    expect(nameIn('ghost')).toBe('parent');
  });

  it('a scope named in graph data selects nothing, inside or outside another scope', () => {
    setSubgraphProfile('scope-c', subProfile);
    setSubgraphProfile('scope-d', { name: 'narrow', capabilities: [] });
    const named = { ...state, data: { ...state.data, _capabilityScope: 'scope-c' } };
    expect(getCapabilityProfile(named)?.name).toBe('parent');
    expect(nameIn('scope-d', named)).toBe('narrow');
    expect(nameIn('scope-d', { ...state, data: { _capabilityScope: null } })).toBe('narrow');
    clearSubgraphProfile('scope-c');
    clearSubgraphProfile('scope-d');
  });

  it('concurrent scopes are isolated (no cross-invocation clobber)', async () => {
    setSubgraphProfile('scope-x', subProfile);
    setSubgraphProfile('scope-y', parentProfile);
    const later = (scope: string) => inScope(scope, async () => {
      await new Promise(r => setTimeout(r, 5));
      return getCapabilityProfile({ data: { runId: 'r1' } })?.name;
    });
    expect(await Promise.all([later('scope-x'), later('scope-y')])).toEqual(['sub', 'parent']);
    clearSubgraphProfile('scope-x');
    clearSubgraphProfile('scope-y');
  });
});
