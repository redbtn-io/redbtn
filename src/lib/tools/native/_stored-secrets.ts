/**
 * The stored fields that hold a secret, named in one place, and what the
 * automation tools do with them: left out on reading, kept on writing when the
 * caller leaves them out.
 *
 * By field, from the schemas, never by the looks of a value. Names stay visible
 * (`secretNames`, `secretName`, `secretRef`). A stream session declares no such
 * field, the tools for neurons, environments, streams and workspaces answer with
 * other fields, and no native tool returns a connection.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/** In `config` of each of an automation's `triggers`, and of `trigger`, the first of them. */
export const TRIGGER_SECRETS = {
  /** The old single one, in plain text. */
  plain: 'secret',
  /** Those made in the web app, as a list. Only the web app adds and revokes them. */
  hashed: 'secrets',
} as const;

const { plain, hashed } = TRIGGER_SECRETS;

const isObject = (value: unknown): value is AnyObject =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const hasHashed = (trigger: AnyObject): boolean =>
  Array.isArray(trigger.config?.[hashed]) && trigger.config[hashed].some((entry: AnyObject) => entry?.isActive !== false);

const hasSecret = (trigger: AnyObject): boolean => !!trigger.config?.[plain] || hasHashed(trigger);

function triggerWithoutSecrets(trigger: unknown): unknown {
  if (!isObject(trigger) || !isObject(trigger.config)) return trigger;
  const { [plain]: _plain, [hashed]: _hashed, ...config } = trigger.config;
  return { ...trigger, config: hasSecret(trigger) ? { ...config, hasSecret: true } : config };
}

/** The automation as a tool may show it. */
export function withoutStoredSecrets(automation: unknown): unknown {
  if (!isObject(automation)) return automation;
  const shown = { ...automation };
  if (Array.isArray(shown.triggers)) shown.triggers = shown.triggers.map(triggerWithoutSecrets);
  if ('trigger' in shown) shown.trigger = triggerWithoutSecrets(shown.trigger);
  return shown;
}

/**
 * The triggers as they have to be sent. One that leaves its secret out keeps the
 * stored one, a value replaces it, null removes it.
 *
 * Like the web app's `keepStoredSettings`, a trigger is the stored one with its id
 * and type. The web app gives all others what is left of their type, by place.
 * That can be the secret of a removed trigger, so unless there is only one
 * without an id on both sides, this throws before anything is written.
 */
export function keepStoredSecrets(sent: unknown[], stored: AnyObject[]): unknown[] {
  const same = (a: AnyObject) => (b: unknown) => isObject(b) && b.id === a.id && b.type === a.type;
  const paired = (t: AnyObject) => !!t.id && sent.filter(same(t)).length === 1 && stored.filter(same(t)).length === 1;

  return sent.map((trigger, i) => {
    if (!isObject(trigger)) return trigger;
    // `hasSecret` is what reading says about a secret. It is never stored.
    const { hasSecret: _said, ...config } = isObject(trigger.config) ? trigger.config : ({} as AnyObject);
    let before = paired(trigger) ? stored.find(same(trigger)) : undefined;
    if (!before) {
      const left = (list: unknown[]) => list.filter((t): t is AnyObject => isObject(t) && t.type === trigger.type && !paired(t));
      const rest = left(stored);
      if (rest.length === 1 && left(sent).length === 1 && !rest[0].id && !trigger.id) [before] = rest;
      else if (rest.some((s) => hasHashed(s) || (hasSecret(s) && !(plain in config)))) {
        throw new Error(
          `Nothing was changed: it is not certain which stored trigger triggers[${i}] (${trigger.type}) is, and a stored secret could get lost or end up with the wrong one. ` +
            'Send every trigger with its id from get_automation. To replace a trigger by a new one, remove the old one first and add the new one in a second call.',
        );
      }
    }
    if (!isObject(trigger.config)) return trigger; // the web app keeps the whole config
    if (!(plain in config) && before?.config?.[plain]) config[plain] = before.config[plain];
    return { ...trigger, config };
  });
}
