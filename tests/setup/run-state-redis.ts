/** Model the run-state script for publisher fixtures without a Redis server. */
export function runStateEval(values: Map<string, string>, onWrite?: (key: string, value: string, ttl: number) => void) {
  return async (_script: string, _count: number, key: string, userId: string, value: string, ttl: number, expected?: string) => {
    const old = values.get(key);
    if (expected !== undefined && expected !== old) return 0;
    if (old !== undefined) {
      try {
        if (JSON.parse(old)?.userId !== userId) return 0;
      } catch {
        return 0;
      }
    }
    values.set(key, value);
    onWrite?.(key, value, ttl);
    return old === undefined ? 1 : 2;
  };
}
