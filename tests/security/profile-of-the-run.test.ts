import { afterEach, describe, expect, it } from 'vitest';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { withPrivateDesktopRun } from '../../src/lib/run/private-desktops';
import { getCapabilityProfile } from '../../src/lib/run/contextLookup';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import runCommandTool from '../../src/lib/tools/native/run-command';

const wide = { name: 'wide', capabilities: ['exec:execute@*'] };
const narrow = { name: 'narrow', capabilities: ['state:read@*'] };
const context = (extra = {}) => ({
  publisher: null, runId: 'mine', nodeId: 'n', toolId: 't', abortSignal: null,
  state: { runId: 'mine', userId: 'me', data: { runId: 'mine', userId: 'me' }, ...extra },
}) as any;
const inRun = <T>(capabilityProfile: unknown, fn: () => T): T => withPrivateDesktopRun(
  runControlRegistry.register('mine', 'w', { identity: { userId: 'me' }, capabilityProfile } as any), fn);

afterEach(() => runControlRegistry.unregister('mine'));

describe('the profile of a run', () => {
  it('comes from the run, also when the run has none and a step wrote one', () => {
    inRun(undefined, () => expect(getCapabilityProfile(context({ capabilityProfile: wide }).state)).toBeUndefined());
    runControlRegistry.unregister('mine');
    inRun(narrow, () => expect(getCapabilityProfile(context({ capabilityProfile: wide }).state)).toMatchObject({ name: 'narrow' }));
  });

  it('gives run_command no permission through the state', async () => {
    getNativeRegistry().register('run_command', runCommandTool);
    const args = { command: 'true', environmentId: 'env' };
    const call = (extra = {}) => inRun(undefined, () => getNativeRegistry().callTool('run_command', args, context(extra)))
      .then((r) => JSON.stringify(r), (e: Error) => e.message);
    const without = await call();
    runControlRegistry.unregister('mine');
    expect(await call({ capabilityProfile: wide })).toBe(without);
    expect(without).toMatch(/capabilit|permission|not allowed|denied/i);
  });

  it('still comes from the caller outside a run, such as a voice session', () => {
    const state = { userId: 'me', sessionId: 's', capabilityProfile: narrow };
    expect(getCapabilityProfile(state)).toMatchObject({ name: 'narrow' });
  });
});
