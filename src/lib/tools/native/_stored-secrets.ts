/**
 * The fields of stored documents that hold a secret itself, named in one place,
 * and what the automation tools do with them: left out on reading, kept on
 * writing when the caller leaves them out.
 *
 * By field, from the schemas, never by the looks of a value. `secretNames`,
 * `secretName` and `secretRef` hold names and stay visible. The neuron, stream,
 * environment and workspace tools answer with a fixed set of other fields.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

export const STORED_SECRETS = {
  /** In `config` of every entry of `triggers`, and of the old single `trigger`. */
  triggerConfig: 'secret',
  /** On the automation itself. */
  automation: 'secrets',
} as const;

const SECRET = STORED_SECRETS.triggerConfig;

const isObject = (value: unknown): value is AnyObject =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isSet = (value: unknown): boolean =>
  value && typeof value === 'object' ? Object.keys(value).length > 0 : value != null && value !== '';

/** Stored with a secret, whether the web app hands it out or only says so. */
const holdsSecret = (trigger: AnyObject): boolean =>
  isObject(trigger.config) && (isSet(trigger.config[SECRET]) || trigger.config.hasSecret === true);

function triggerWithoutSecret(trigger: unknown): unknown {
  if (!isObject(trigger) || !isObject(trigger.config)) return trigger;
  const { [SECRET]: _secret, hasSecret: _said, ...config } = trigger.config;
  return { ...trigger, config: holdsSecret(trigger) ? { ...config, hasSecret: true } : config };
}

/** The automation as a tool may show it. */
export function withoutStoredSecrets(automation: unknown): unknown {
  if (!isObject(automation)) return automation;
  const { [STORED_SECRETS.automation]: secrets, ...shown } = automation;
  if (Array.isArray(shown.triggers)) shown.triggers = shown.triggers.map(triggerWithoutSecret);
  if ('trigger' in shown) shown.trigger = triggerWithoutSecret(shown.trigger);
  if (isSet(secrets)) shown.secretsSet = [STORED_SECRETS.automation];
  return shown;
}

/** It is not certain which stored trigger is meant, so nothing may be written. */
export class UncertainTriggerError extends Error {}

/** By id. Two without one can only be told apart by their type. */
const same = (a: AnyObject, b: AnyObject): boolean => (a.id || b.id ? a.id === b.id : a.type === b.type);

/**
 * The triggers as they have to be sent. One that leaves its secret out keeps the
 * one stored for it; a value replaces it; null removes it. Throws if a stored
 * secret could be lost or end up with another trigger.
 */
export function keepStoredSecrets(triggers: unknown[], stored: unknown[]): unknown[] {
  const sent = triggers.filter(isObject);
  const known = stored.filter(isObject);

  return triggers.map((trigger, i) => {
    if (!isObject(trigger) || (trigger.config && !isObject(trigger.config))) return trigger;
    // `hasSecret` is what reading says about a secret. It is never stored.
    const { hasSecret: _said, ...config } = (trigger.config ?? {}) as AnyObject;
    const asSent = trigger.config ? { ...trigger, config } : trigger;
    if (SECRET in config) return asSent;

    const own = known.filter((s) => same(s, trigger));
    // Stored with a secret, and nothing that is sent says it is that one.
    const unclaimed = known.filter((s) => holdsSecret(s) && s.type === trigger.type && !sent.some((t) => same(s, t)));
    if (own.length === 1 && sent.filter((t) => same(t, trigger)).length === 1 && (trigger.id || !unclaimed.length)) {
      const secret = own[0].config?.[SECRET];
      return isSet(secret) ? { ...trigger, config: { ...config, [SECRET]: secret } } : asSent;
    }
    if (![...own, ...unclaimed].some(holdsSecret)) return asSent; // a new one
    throw new UncertainTriggerError(
      `Nothing was changed: triggers[${i}] (${trigger.type}) leaves out its secret and it is not certain which stored trigger it is. ` +
        'Give the id from get_automation to keep the stored secret, or set config.secret: a new value, or null for none.',
    );
  });
}
