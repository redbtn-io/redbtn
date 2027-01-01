/**
 * Run-context lookup helpers.
 *
 * Read run-scoped infrastructure objects (RunPublisher, NeuronRegistry,
 * MCP client, etc.) without putting them in LangGraph state. Each helper
 * resolves in the same order:
 *
 *   1. Look up the registry by `state.runId` (or `state.data.runId`).
 *   2. Fall back to `state.<field>` for direct callers / unit tests that
 *      hand-build a state object and never registered a run.
 *
 * The registry lives in this worker process, so the objects survive any
 * checkpoint round-trip — only the primitive `runId` flows through
 * checkpoints, and the registry rehydrates everything else from runId.
 *
 * See `RunControlRegistry.ts` for the rationale on why this pattern exists
 * (it's the same shape `_abortController` already uses via `getRunSignal`).
 */
import { runControlRegistry } from './RunControlRegistry';
import { withDerivedGrants, RUN_SCOPE } from '../permissions/workspace-grants';
import { enclosingGrantScope } from './private-desktops';
import { intersectProfiles } from '../permissions/constrain';
import type { CapabilityProfile } from '../permissions/types';

function resolveRunId(state: any): string | undefined {
  return state?.runId || state?.data?.runId;
}

export function getRunPublisher(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.runPublisher ?? state?.runPublisher;
}

export function getNeuronRegistry(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.neuronRegistry ?? state?.neuronRegistry;
}

export function getMcpClient(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.mcpClient ?? state?.mcpClient;
}

export function getMemory(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.memory ?? state?.memory;
}

export function getConnectionManager(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.connectionManager ?? state?.connectionManager;
}

export function getGraphRegistry(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.graphRegistry ?? state?._graphRegistry;
}

export function getMcpRegistry(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.mcpRegistry ?? state?.mcpRegistry;
}

export function getLogger(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.logger ?? state?.logger;
}

export function getGraphPublisher(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.graphPublisher ?? state?.graphPublisher;
}

/** redToken usage-metering client. Used by neuronExecutor to emit one usage
 *  event per LLM call. Returns undefined when metering isn't wired (direct/test
 *  callers, or init failure) — callers must treat it as optional + fail-safe. */
export function getMeteringClient(state: any): any | undefined {
  const ctx = runControlRegistry.get(resolveRunId(state));
  return ctx?.meteringClient ?? state?.meteringClient;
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
export function getCapabilityProfile(state: any): any | undefined {
  // Subgraph-scoped override: a TRUSTED subgraph (system, or owned by the run's
  // user) that declares its OWN `capabilities` runs under that profile for the
  // duration of its invocation. graphExecutor registers it keyed by a unique
  // per-invocation scopeId and stamps that id into the subgraph's
  // `state.data._capabilityScope`. We resolve it here FIRST so the subgraph's
  // nodes are enforced against the subgraph's profile, not the parent's — while
  // still surviving checkpoints (only the primitive scopeId flows through state)
  // and staying tamper-resistant (state carries the lookup KEY, never the
  // profile itself; an unknown/cleared scope falls back to the parent profile).
  //
  // Either way the profile comes back with the grants DERIVED for that scope
  // during the run appended (permissions/workspace-grants.ts: a checkout of an
  // allowed workspace adds exec:execute@<its environment>). An unprofiled run
  // stays unprofiled.
  const runId = resolveRunId(state);
  const scope = state?.data?._capabilityScope;
  if (typeof scope === 'string' && subgraphProfiles.has(scope)) {
    return withDerivedGrants(subgraphProfiles.get(scope), runId, scope);
  }
  const ctx = runControlRegistry.get(runId);
  // A run answers for itself, also when it has none. Only a caller outside a run
  // (a voice session, a web app route) brings its profile along in the state.
  return withDerivedGrants(ctx ? ctx.capabilityProfile : state?.capabilityProfile, runId, RUN_SCOPE);
}

/**
 * The grant a graph reached from this point must stay inside, or `null` when
 * there is none.
 *
 * Runs started by run() carry a ceiling even without an explicit override.
 * Derived workspace grants remain local to their invocation.
 */
export function getOverrideCeiling(state: any): CapabilityProfile | null {
  const ctx = runControlRegistry.get(resolveRunId(state));
  if (!ctx?.capabilityProfileIsOverride) return null;
  const scope = state?.data?._capabilityScope;
  if (typeof scope === 'string' && subgraphProfiles.has(scope)) return subgraphProfiles.get(scope);
  return ctx.capabilityProfile ?? { name: 'override', capabilities: [] };
}

/**
 * The key of the profile scope `getCapabilityProfile(state)` resolves: the
 * subgraph scopeId when a trusted subgraph's own profile is in force, else
 * `'run'`. Derived grants are stored under it, so a grant earned inside a
 * jailed subgraph never widens the parent run (and vice versa).
 */
export function getCapabilityScopeKey(state: any): string {
  const scope = state?.data?._capabilityScope;
  return typeof scope === 'string' && subgraphProfiles.has(scope) ? scope : RUN_SCOPE;
}

/**
 * Registry of subgraph-scoped capability profiles, keyed by a unique
 * per-invocation scopeId (the subgraph's ephemeral thread_id). Written by
 * graphExecutor around a subgraph invocation and cleared in its `finally`.
 * Concurrency-safe: each subgraph invocation has its own scopeId, so parallel
 * subgraph steps never clobber each other's profile.
 */
const subgraphProfiles = new Map<string, any>();
const auditScopes = new Map<string, CapabilityProfile>();

/** Undefined outside an audit, null for an audited unprofiled run. */
export function getAuditProfile(state: any, derived = true): CapabilityProfile | null | undefined {
  const runId = resolveRunId(state);
  const audit = runControlRegistry.get(runId)?.callerGrantAudit;
  if (!audit) return undefined;
  const scope = enclosingGrantScope() ?? getCapabilityScopeKey(state);
  const profile = auditScopes.get(scope) ?? audit.profile;
  return derived ? withDerivedGrants(profile, runId, scope) : profile;
}

/** Register a trusted subgraph's own capability profile for its invocation scope. */
export function setSubgraphProfile(scopeId: string, profile: any, parent?: any): void {
  const audit = getAuditProfile(parent, false);
  if (audit !== undefined) {
    auditScopes.set(scopeId, intersectProfiles(profile, audit ?? { name: 'override', capabilities: [] }));
  }
  if (scopeId) subgraphProfiles.set(scopeId, profile);
}

/** Clear a subgraph-scoped profile once its invocation returns. */
export function clearSubgraphProfile(scopeId: string): void {
  auditScopes.delete(scopeId);
  if (scopeId) subgraphProfiles.delete(scopeId);
}
