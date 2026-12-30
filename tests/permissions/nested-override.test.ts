import { useRun } from '../setup/run';
useRun('user-1');

/**
 * A run handed its grant (`RunOptions.capabilityProfileOverride`) keeps it in
 * every graph it reaches.
 *
 *  - `getOverrideCeiling` returns the grant only for an override run, and the
 *    subgraph-scoped profile when one is in force.
 *  - A trusted subgraph step that declares its own profile is narrowed to the
 *    run's grant under an override, and keeps its own profile without one.
 *  - `invoke_graph` child runs: see tests/tools/invoke-graph.test.ts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import {
  getOverrideCeiling,
  getCapabilityProfile,
  setSubgraphProfile,
  clearSubgraphProfile,
} from '../../src/lib/run/contextLookup';
import { withGraphScope, withRunPublisher } from '../../src/lib/run/identity';
import { executeGraph } from '../../src/lib/nodes/universal/executors/graphExecutor';
import { intersectProfiles } from '../../src/lib/permissions/constrain';

const grant = {
  name: 'identity-grant',
  capabilities: [{ resource: 'state', actions: ['read'], selector: 'idc-1*' }],
};
const wideSubgraph = {
  name: 'sub',
  capabilities: [
    { resource: 'state', actions: ['read', 'write'], selector: '*' },
    { resource: 'exec', actions: ['execute'], selector: '*' },
  ],
};

const runIds: string[] = [];
function registerRun(runId: string, profile: any, isOverride: boolean) {
  runIds.push(runId);
  runControlRegistry.register(runId, 'test-worker', {
    capabilityProfile: profile,
    capabilityProfileIsOverride: isOverride ? true : undefined,
  });
}

afterEach(() => {
  for (const id of runIds.splice(0)) runControlRegistry.unregister(id);
});

describe('getOverrideCeiling', () => {
  it('passes a voice profile and its narrower child grant to nested invocations', () => {
    withRunPublisher({ user: 'owner', sessionId: 'voice', capabilityProfile: grant }, () => {
      expect(getOverrideCeiling({ capabilityProfile: wideSubgraph })).toEqual(grant);
      setSubgraphProfile('voice-child', { name: 'child', capabilities: [] });
      try {
        withGraphScope('voice-child', () => expect(getOverrideCeiling({})?.capabilities).toEqual([]));
      } finally {
        clearSubgraphProfile('voice-child');
      }
    });
  });

  it('is null for a run whose profile is its graph declaration', () => {
    registerRun('r-declared', grant, false);
    expect(getOverrideCeiling({ runId: 'r-declared', data: { runId: 'r-declared' } })).toBeNull();
  });

  it('is null for an unknown run (direct callers, tests)', () => {
    expect(getOverrideCeiling({ data: {} })).toBeNull();
  });

  it('is the run grant for an override run', () => {
    registerRun('r-override', grant, true);
    expect(getOverrideCeiling({ data: { runId: 'r-override' } })?.name).toBe('identity-grant');
  });

  it('is the scoped profile inside a subgraph step of an override run', () => {
    registerRun('r-scoped', grant, true);
    setSubgraphProfile('scope-n1', { name: 'narrowed', capabilities: [] });
    const state = { data: { runId: 'r-scoped', _capabilityScope: 'scope-n1' } };
    expect(withGraphScope('scope-n1', () => getOverrideCeiling({ data: { runId: 'r-scoped' } }))?.name).toBe('narrowed');
    // The name of a scope in graph data selects nothing.
    expect(getOverrideCeiling(state)?.name).toBe('identity-grant');
    clearSubgraphProfile('scope-n1');
  });
});

describe('subgraph step under an override', () => {
  function makeParent(runId: string, subConfig: Record<string, unknown>, seen: { profile?: any }) {
    const fakeRegistry = {
      getGraph: vi.fn(async () => ({
        graph: {
          invoke: vi.fn(async (input: any) => {
            // Resolve the profile the subgraph's nodes are enforced against,
            // while its scope is registered.
            seen.profile = getCapabilityProfile(input);
            return { data: {} };
          }),
        },
      })),
      getConfig: vi.fn(async () => subConfig),
    };
    runControlRegistry.attachInfra(runId, { graphRegistry: fakeRegistry });
    return {
      runId,
      userId: 'user-1',
      data: { runId, userId: 'user-1', options: { runId, graphId: 'parent' } },
    };
  }

  it('narrows a trusted subgraph profile to the run grant', async () => {
    registerRun('r-sub-override', grant, true);
    const seen: { profile?: any } = {};
    const parent = makeParent(
      'r-sub-override',
      { graphId: 'sys-sub', name: 'Sys Sub', isSystem: true, capabilities: wideSubgraph },
      seen,
    );
    await executeGraph({ graphId: 'sys-sub', outputField: 'data.out' }, parent);
    const caps = seen.profile?.capabilities ?? [];
    expect(caps.some((c: any) => c.resource === 'exec')).toBe(false);
    expect(caps.some((c: any) => c.resource === 'state' && c.actions.includes('write'))).toBe(false);
    expect(caps).toEqual([{ resource: 'state', actions: ['read'], selector: 'idc-1*' }]);
  });

  it('keeps a trusted subgraph profile as is when the run has no override', async () => {
    registerRun('r-sub-declared', grant, false);
    const seen: { profile?: any } = {};
    const parent = makeParent(
      'r-sub-declared',
      { graphId: 'sys-sub', name: 'Sys Sub', isSystem: true, capabilities: wideSubgraph },
      seen,
    );
    await executeGraph({ graphId: 'sys-sub', outputField: 'data.out' }, parent);
    const caps = seen.profile?.capabilities ?? [];
    expect(caps.some((c: any) => c.resource === 'exec')).toBe(true);
  });
});

describe('intersectProfiles', () => {
  it('keeps what both allow, whichever side is narrower', () => {
    const out = intersectProfiles(
      { name: 'sub', capabilities: [
        { resource: 'state', actions: ['read', 'write'], selector: '*' },
        { resource: 'exec', actions: ['execute'], selector: 'env_a' },
        { resource: 'library', actions: ['read'], selector: 'kb-1' },
      ] },
      { name: 'grant', capabilities: [
        { resource: 'state', actions: ['read'], selector: 'idc-1*' },
        { resource: 'exec', actions: ['execute'], selector: '*' },
      ] },
    );
    expect(out.name).toBe('sub');
    expect(out.capabilities).toEqual([
      { resource: 'exec', actions: ['execute'], selector: 'env_a' },
      { resource: 'state', actions: ['read'], selector: 'idc-1*' },
    ]);
  });

  it('is empty when nothing overlaps', () => {
    expect(intersectProfiles(
      { name: 'a', capabilities: [{ resource: 'state', actions: ['read'], selector: 'x*' }] },
      { name: 'b', capabilities: [{ resource: 'state', actions: ['read'], selector: 'y*' }] },
    ).capabilities).toEqual([]);
  });
});

it('does not give a timed-out child its parent’s workspace write permission', async () => {
  const runId = 'r-timeout';
  registerRun(runId, { name: 'parent', capabilities: [
    { resource: 'workspace', actions: ['write'], selector: 'ws_test' },
  ] }, false);
  const { decideWorkspace } = await import('../../src/lib/permissions/workspace-grants');
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<boolean>();
  const canWrite = (state: any) => decideWorkspace(getCapabilityProfile(state), 'write', ['ws_test']).allowed;
  const registry = {
    getConfig: async () => ({ userId: 'user-1', capabilities: grant }),
    getGraph: async () => ({ graph: { invoke: async (state: any) => {
      expect(canWrite(state)).toBe(false);
      await resume.promise;
      finished.resolve(canWrite(state));
      return {};
    } } }),
  };
  runControlRegistry.attachInfra(runId, { graphRegistry: registry });
  const state = { runId, userId: 'user-1', data: { runId } };
  await expect(executeGraph({ graphId: 'child', outputField: 'data.out', timeout: 10 }, state)).rejects.toThrow(/timed out/);
  resume.resolve();
  expect(await finished.promise).toBe(false);
});
