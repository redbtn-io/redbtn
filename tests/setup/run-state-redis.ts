/** Model the run-state script for publisher fixtures without a Redis server. */
export function runStateEval(values: Map<string, string>, onWrite?: (key: string, value: string, ttl: number) => void) {
  return async (_script: string, _count: number, key: string, ownerKey: string, eventsKey: string,
    ...args: any[]) => {
    const staged = _count === 4 ? args.shift() : undefined;
    const [owner, raw, ttl, mode, revision, expected, userPrefix] = args;
    let prefix = owner;
    const value = staged ? values.get(staged)! : raw;
    if (staged) values.delete(staged);
    const old = values.get(key);
    const prior = values.get(ownerKey);
    if (userPrefix === 'legacy') {
      if (prior !== undefined || old !== expected) return 0;
    } else if (mode === 'fail-saved' || mode === 'fail-exact') {
      if (old !== expected || (prior && !prior.startsWith(userPrefix))) return 0;
      if (prior) prefix = prior.slice(0, prior.lastIndexOf(':') + 1);
    } else {
      if (prior !== undefined && !prior.startsWith(owner)) return 0;
      if (prior === undefined && old !== undefined) return expected === undefined ? old : 0;
      if (expected !== undefined && expected !== prior) return 0;
    }
    if (mode === 'init') values.delete(eventsKey);
    values.set(key, value);
    values.set(ownerKey, prefix + revision);
    onWrite?.(key, value, ttl);
    return old === undefined ? 1 : 2;
  };
}
