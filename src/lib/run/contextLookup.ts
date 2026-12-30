import { boundPublisher, currentGraphScope, currentInvocation, registeredIdentity, RunAccessError, runIdentity, runOwnerKey } from './identity';
/**
 * Run-context lookup helpers.
 *
 * Read run-scoped infrastructure objects (RunPublisher, NeuronRegistry,
 * MCP client, etc.) without putting them in LangGraph state. Each helper
 * looks up the live invocation. Legacy infrastructure outside a bound
 * graph may also be supplied directly by the dispatcher. Authentication
 * always goes through run/identity.
 *
 * See `RunControlRegistry.ts` for the rationale on why this pattern exists
 * (it's the same shape `_abortController` already uses via `getRunSignal`).
 */
import { runControlRegistry } from './RunControlRegistry';
import { withDerivedGrants, RUN_SCOPE } from '../permissions/workspace-grants';
import { intersectProfiles } from '../permissions/constrain';
import { isFailClosedResource } from '../permissions/enforce';
import type { Capability, CapabilityProfile } from '../permissions/types';

export function resolveRunId(state: any): string | undefined {
  const active = currentInvocation();
  if (active && runControlRegistry.get(active.run.runId) !== active.run) throw new RunAccessError('Run is no longer active');
  if (active) return active.run.runId;
  const bound = runIdentity();
  const id = bound?.runId ?? (state?.runId || state?.data?.runId);
  // A standalone graph can carry an application runId. Never borrow
  // infrastructure from another invocation via that field.
  const target = runControlRegistry.get(id);
  const owner = target && registeredIdentity(target);
  if (owner && (!bound || bound.runId !== id || runOwnerKey(bound) !== runOwnerKey(owner))) {
    throw new RunAccessError('Run is unavailable to this caller.');
  }
  return id;
}

export function getRunPublisher(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.runPublisher : state?.runPublisher;
}

export function getNeuronRegistry(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.neuronRegistry : state?.neuronRegistry;
}

export function getMcpClient(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.mcpClient : state?.mcpClient;
}

export function getMemory(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.memory : state?.memory;
}

export function getConnectionManager(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.connectionManager : state?.connectionManager;
}

export function getGraphRegistry(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.graphRegistry : state?._graphRegistry;
}

export function getMcpRegistry(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.mcpRegistry : state?.mcpRegistry;
}

export function getLogger(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.logger : state?.logger;
}

export function getGraphPublisher(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.graphPublisher : state?.graphPublisher;
}

/** redToken usage-metering client. Used by neuronExecutor to emit one usage
 *  event per LLM call. Returns undefined when metering isn't wired (direct/test
 *  callers, or init failure) — callers must treat it as optional + fail-safe. */
export function getMeteringClient(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx ? ctx.meteringClient : state?.meteringClient;
}

/**
 * Capability profile for the run (data-permissions layer). Resolved from the
 * graph config at run start (see run.ts) and attached to the run control
 * context. Returns `undefined` when the run has NO profile — which the
 * enforcement layer treats as UNRESTRICTED (backward-compatible default).
 *
 * The native-tool dispatch chokepoint reads this via the registry's stored
 * resolver, NOT off graph state, so it survives checkpoint round-trips and
 * cannot be tampered with by anything that mutates LangGraph state.
 */
export function getCapabilityProfile(state?: any): any | undefined {
  // A standalone server dispatcher can supply its own policy. Never let
  // session data select a graph or subgraph in place of that policy.
  const scope = currentGraphScope();
  if (!currentInvocation()) {
    const publisher = boundPublisher();
    if (publisher?.sessionId || publisher?.capabilityProfile) {
      const session = publisher.capabilityProfile;
      const child = scope && subgraphProfiles.get(scope);
      if (!child) return session;
      // A child graph can narrow what its session may do, never add to it.
      return session ? intersectProfiles(child, session)
        : { ...child, capabilities: child.capabilities.filter((c: Capability) => !isFailClosedResource(c.resource)) };
    }
  }
  // The scope travels in async context, in a run and outside one. A graph
  // cannot select a different scope by writing to its checkpoint or its data.
  // The profile comes back with the grants DERIVED for that scope
  // during the run appended (permissions/workspace-grants.ts: a checkout of an
  // allowed workspace adds exec:execute@<its environment>). An unprofiled run
  // stays unprofiled.
  const runId = resolveRunId(state);
  if (scope && subgraphProfiles.has(scope)) {
    return withDerivedGrants(subgraphProfiles.get(scope), runId, scope);
  }
  const ctx = runControlRegistry.get(runId);
  return withDerivedGrants(ctx ? ctx.capabilityProfile : state?.capabilityProfile, runId, RUN_SCOPE);
}

/**
 * The grant a graph reached from this point must stay inside, or `null` when
 * there is none.
 *
 * A session or a run whose profile was handed to it (`RunOptions.capabilityProfileOverride`)
 * has one. For such a run it is the profile in force at this point: the
 * subgraph-scoped profile inside a subgraph step, else the run's own. Grants
 * derived during the run (a workspace checkout's exec) are left out, so a
 * nested graph earns its own. A run whose profile is its graph's declaration,
 * or that has none, returns `null` and nested graphs behave as before.
 */
export function getOverrideCeiling(state: any): CapabilityProfile | null {
  const publisher = !currentInvocation() && boundPublisher();
  if (publisher && (publisher.sessionId || publisher.capabilityProfile)) {
    return getCapabilityProfile(state) ?? null;
  }
  const ctx = runControlRegistry.get(resolveRunId(state));
  if (!ctx?.capabilityProfileIsOverride) return null;
  const scope = currentGraphScope();
  if (scope && subgraphProfiles.has(scope)) return subgraphProfiles.get(scope);
  return ctx.capabilityProfile ?? { name: 'override', capabilities: [] };
}

/**
 * The key of the profile scope `getCapabilityProfile()` resolves: the
 * subgraph scopeId when a trusted subgraph's own profile is in force, else
 * `'run'`. Derived grants are stored under it, so a grant earned inside a
 * jailed subgraph never widens the parent run (and vice versa).
 */
export function getCapabilityScopeKey(): string {
  const scope = currentGraphScope();
  return scope && subgraphProfiles.has(scope) ? scope : RUN_SCOPE;
}

/**
 * Registry of subgraph-scoped capability profiles, keyed by a unique
 * per-invocation scopeId (the subgraph's ephemeral thread_id). Written by
 * graphExecutor around a subgraph invocation and cleared in its `finally`.
 * Concurrency-safe: each subgraph invocation has its own scopeId, so parallel
 * subgraph steps never clobber each other's profile.
 */
const subgraphProfiles = new Map<string, any>();

/** Register a trusted subgraph's own capability profile for its invocation scope. */
export function setSubgraphProfile(scopeId: string, profile: any): void {
  if (scopeId) subgraphProfiles.set(scopeId, profile);
}

/** Clear a subgraph-scoped profile once its invocation returns. */
export function clearSubgraphProfile(scopeId: string): void {
  if (scopeId) subgraphProfiles.delete(scopeId);
}
