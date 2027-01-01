import { isFailClosedResource, normalizeProfile } from './enforce';
import { loadAccountDoc } from '../accounts/account-doc';
import { constrainProfile, intersectProfiles } from './constrain';
import type { CapabilityProfile } from './types';

/**
 * The field on a graph config where the profile lives. Kept as a const so the
 * webapp/studio and any seed scripts can reference the same key.
 */
export const GRAPH_CAPABILITIES_FIELD = 'capabilities' as const;

/**
 * Read + normalize a capability profile from a graph config object.
 *
 * @param graphConfig The GraphConfig (compiledGraph.config), or any object that
 *                    may carry a `capabilities` field.
 * @returns A normalized profile, or `null` when none is declared.
 *          Invalid declarations also return null.
 */
export function resolveCapabilityProfile(
  graphConfig: unknown,
): CapabilityProfile | null {
  if (!graphConfig || typeof graphConfig !== 'object') return null;
  const raw = (graphConfig as Record<string, unknown>)[GRAPH_CAPABILITIES_FIELD];
  if (raw === undefined || raw === null) return null;

  return normalizeProfile(raw);
}

/**
 * Account profiles are operator-managed on the accounts database, never
 * taken from run state or a graph. An account with no profile has the same
 * defaults as an unprofiled tool call. A failed lookup grants nothing.
 */
export async function resolveRunProfile(
  config: unknown, caller: string, override?: CapabilityProfile,
): Promise<CapabilityProfile | null> {
  const denied: CapabilityProfile = { name: 'unavailable', capabilities: [] };
  const graph = resolveCapabilityProfile(config);
  if (!graph && (config as { capabilities?: unknown } | null)?.capabilities != null) return denied;
  const supplied = override === undefined ? null : normalizeProfile(override) ?? denied;
  const request = graph && supplied ? constrainProfile(supplied, graph) : graph ?? supplied;
  try {
    const account = await loadAccountDoc(caller);
    if (!account) return denied;
    const raw = account.capabilityProfile;
    const grants = raw === undefined ? null : normalizeProfile(raw) ?? denied;
    if (request && grants) return intersectProfiles(request, grants);
    // Neither a missing graph declaration nor missing account grants
    // can opt a caller into execution, workspace or machine access.
    const one = request ?? grants;
    return one && { ...one, capabilities: one.capabilities.filter(g => !isFailClosedResource(g.resource)) };
  } catch {
    return denied;
  }
}

// During rollout keep the previous decision (including its exact override
// semantics) and compare at the point of use. Neither profile enters state.
export async function resolveRunGrants(
  config: unknown, caller: string, override?: CapabilityProfile, auditParent?: CapabilityProfile | null,
) {
  const enforce = process.env.REDBTN_CALLER_GRANTS === 'enforce';
  const candidate = enforce || auditParent === undefined
    ? override : auditParent ?? { name: 'override', capabilities: [] };
  const proposed = await resolveRunProfile(config, caller, candidate);
  const declared = resolveCapabilityProfile(config);
  const legacy = override
    ? constrainProfile(normalizeProfile(override) ?? { name: 'override', capabilities: [] }, declared)
    : declared;
  return {
    capabilityProfile: (enforce ? proposed : legacy) ?? undefined,
    capabilityProfileIsOverride: enforce || !!override,
    callerGrantAudit: enforce ? undefined : { profile: proposed },
    callerGrantsEnforced: enforce,
  };
}

export function recordGrantDifference(tool: string, resource: string, action: string): void {
  // Low cardinality. No arguments, selectors, credentials or principal IDs.
  console.warn(JSON.stringify({ event: 'caller_grant_would_deny', tool, resource, action }));
}
