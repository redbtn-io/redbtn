import { expect, it } from 'vitest';
import { universalNode } from '../../src/lib/nodes/universal/universalNode';

it('keeps dotted step outputs off inherited objects', async () => {
  const inherited = {};
  Object.defineProperty(Object.prototype, 'inheritedOutputForTest', { value: inherited, configurable: true, writable: true });
  try {
    const steps = [{ type: 'transform', config: {
      operation: 'set', value: 7, outputField: 'data.inheritedOutputForTest.value',
    } }];
    const result = await universalNode({ nodeConfig: { steps }, data: {}, userId: 'a' } as any);
    expect(inherited).toEqual({});
    expect(result.data?.inheritedOutputForTest?.value).toBe(7);
  } finally {
    Reflect.deleteProperty(Object.prototype, 'inheritedOutputForTest');
  }
});
