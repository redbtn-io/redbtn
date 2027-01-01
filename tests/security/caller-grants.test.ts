import { expect, it, vi } from 'vitest';
import { graph, loadEngine, tool } from '../run/_real-run';

it('applies current caller grants on each run including engine overrides', async () => {
  vi.stubEnv('REDBTN_CALLER_GRANTS', 'enforce');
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
    vi.unstubAllEnvs();
    accounts.mockRestore();
  }
});

it('counts only new scope denials without widening or blocking the old grant in audit mode', async () => {
  const engine = loadEngine();
  const rights = (selector: string) => ({
    name: 'scope', capabilities: [{ resource: 'state', actions: ['read'], selector }],
  });
  const accounts = vi.spyOn(engine.load('lib/accounts/account-doc.js'), 'loadAccountDoc')
    .mockResolvedValue({ capabilityProfile: rights('team/one') });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: string[] = [];
  engine.probe('get_global_state', (_ctx, args) => { seen.push(args.namespace); });
  vi.stubEnv('REDBTN_CALLER_GRANTS', 'audit');
  try {
    const steps = ['team/one', 'team/two', 'elsewhere'].map(namespace => tool('get_global_state', { namespace, key: 'k' }));
    await engine.run([graph('test-audit', [steps], { capabilities: rights('team/*') })]);
    expect(seen).toEqual(['team/one', 'team/two']);
    const records = warn.mock.calls.filter(([msg]) => String(msg).includes('caller_grant_would_deny'));
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0][0])).toEqual({
      event: 'caller_grant_would_deny', tool: 'get_global_state', resource: 'state', action: 'read',
    });
  } finally {
    vi.unstubAllEnvs();
    warn.mockRestore();
    accounts.mockRestore();
  }
});

it('also gates template and transform state access before contacting the hub', async () => {
  const engine = loadEngine();
  const { withPrivateDesktopRun } = engine.load('lib/run/private-desktops.js');
  const { GlobalStateClient } = engine.load('lib/globalState/client.js');
  const run = engine.runControlRegistry.register('scope-check', 'worker', {
    identity: { userId: 'owner' }, callerGrantsEnforced: true,
    capabilityProfile: { name: 'none', capabilities: [] },
  });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  try {
    await withPrivateDesktopRun(run, async () => {
      const client = new GlobalStateClient();
      await expect(client.resolveTemplatePath('other.key')).rejects.toThrow();
      await expect(client.setValue('other', 'key', 'v')).rejects.toThrow();
      await expect(client.increment('other', 'key', 1)).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    });
  } finally {
    vi.unstubAllGlobals();
    engine.runControlRegistry.unregister('scope-check');
  }
});
