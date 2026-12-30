/** Model the run-state script for publisher fixtures without a Redis server. */
export function runStateEval(values: Map<string, string>, onWrite?: (key: string, value: string, ttl: number) => void) {
  return async (_script: string, _count: number, key: string, ownerKey: string, eventsKey: string,
    owner: string, value: string, ttl: number, mode: string, revision: string, expected?: string) => {
    const old = values.get(key);
    const prior = values.get(ownerKey);
    if (prior !== undefined ? !prior.startsWith(owner) : old !== undefined) return 0;
    if (expected !== undefined && expected !== prior) return 0;
    if (mode === 'init') values.delete(eventsKey);
    values.set(key, value);
    values.set(ownerKey, owner + revision);
    onWrite?.(key, value, ttl);
    return old === undefined ? 1 : 2;
  };
}
