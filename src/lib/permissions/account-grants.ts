/**
 * What the account a run acts for may do: `capabilityProfile` on its account
 * document, set by an operator. It has the shape of a graph's `capabilities`
 * and is a ceiling over them: a graph declares what it uses, the account says
 * what may be granted.
 *
 * @module lib/permissions/account-grants
 */
import { loadAccountDoc } from '../accounts/account-doc';
import { intersectProfiles, withinCeiling, withoutFailClosed } from './constrain';
import { normalizeProfile } from './enforce';
import type { CapabilityProfile } from './types';

const nothing = (name: string): CapabilityProfile => ({ name, capabilities: [] });

/**
 * Null when the account has no grants configured. A profile that cannot be
 * read or parsed grants nothing.
 */
export async function loadAccountProfile(accountId: string): Promise<CapabilityProfile | null> {
  try {
    const raw = (await loadAccountDoc(accountId))?.capabilityProfile;
    if (raw === undefined || raw === null) return null;
    const profile = normalizeProfile(raw);
    if (profile) return profile;
    console.warn(`[permissions] account '${accountId}' has a malformed capabilityProfile, granting nothing`);
    return nothing('invalid-account-profile');
  } catch (error) {
    console.error(`[permissions] could not read the grants of account '${accountId}', granting nothing:`, error);
    return nothing('unreadable-account-profile');
  }
}

/**
 * The profile of a run: the graph's declaration, inside the engine's override
 * (null: the parent run has no profile), inside the account's grants. The
 * fail-closed resources need a grant from the account. Null: unprofiled.
 */
export function resolveRunProfile(
  declared: CapabilityProfile | null,
  override: CapabilityProfile | null | undefined,
  account: CapabilityProfile | null,
): CapabilityProfile | null {
  let wanted = declared;
  if (override === null) {
    wanted = declared && withoutFailClosed(declared);
  } else if (override) {
    const handed = normalizeProfile(override) ?? nothing('override');
    wanted = declared ? intersectProfiles(handed, declared) : handed;
  }
  if (wanted) return withinCeiling(wanted, account);
  return account && withoutFailClosed(account);
}
