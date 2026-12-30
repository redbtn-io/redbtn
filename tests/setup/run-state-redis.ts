/** Model the run-state script for publisher fixtures without a Redis server. */
export function runStateEval(values: Map<string, string>, onWrite?: (key: string, value: string, ttl: number) => void) {
  return async (_script: string, _count: number, key: string, ownerKey: string, eventsKey: string,
    ...args: any[]) => {
    const staged = _count === 4 ? args.shift() : undefined;
    const [owner, raw, ttl, mode, revision, expected] = args;
    const value = staged ? values.get(staged)! : raw;
    if (staged) values.delete(staged);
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
