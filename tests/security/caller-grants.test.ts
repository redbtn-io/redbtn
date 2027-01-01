import { expect, it, vi } from 'vitest';
import { graph, loadEngine, tool } from '../run/_real-run';

it('applies current caller grants on each run including engine overrides', async () => {
  const engine = loadEngine();
  const broad = { name: 'wide', capabilities: [{ resource: 'exec', actions: ['execute'], selector: '*' }] };
  const narrow = { name: 'one', capabilities: [{ ...broad.capabilities[0], selector: 'env_a' }] };
  const config = graph('caller', [[tool('inspect_profile')]], { capabilities: broad });
  let current: unknown = narrow;
  const accounts = vi.spyOn(engine.load('lib/accounts/account-doc.js'), 'loadAccountDoc')
    .mockImplementation(async id => ({ capabilityProfile: id === 'caller' ? current : broad }));
  const seen: unknown[] = [];
  engine.probe('inspect_profile', context => {
    seen.push(engine.runControlRegistry.get(context.runId)?.capabilityProfile?.capabilities);
  });
  try {
    const options = { connectionIdentityUserId: 'caller' };
    await engine.run([config], options);
    current = { capabilities: [] };
    await engine.run([config], { ...options, capabilityProfileOverride: broad });
    current = undefined;
    await engine.run([config], options);
    expect(seen).toEqual([narrow.capabilities, [], []]);
  } finally {
    accounts.mockRestore();
  }
});
