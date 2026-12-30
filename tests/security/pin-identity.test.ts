import { reads } from '../../src/lib/tools/tool-annotations';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { withPrivateDesktopRun } from '../../src/lib/run/private-desktops';
import { pinRunIdentity } from '../../src/lib/run/pin-identity';
import { getRunPublisher } from '../../src/lib/run/contextLookup';
import { executeStep } from '../../src/lib/nodes/universal/stepExecutor';
import { universalNode } from '../../src/lib/nodes/universal/universalNode';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { executeTool } from '../../src/lib/nodes/universal/executors/toolExecutor';
import { getParserRegistry } from '../../src/lib/nodes/universal/executors/parserRegistry';
import { resolveRunOwnerUserId, resolveRunUserId } from '../../src/lib/tools/native/_run-identity';

const inRun = <T>(identity: any, fn: () => T, runPublisher?: unknown): T =>
  withPrivateDesktopRun(runControlRegistry.register('mine', 'w', { identity, runPublisher } as any), fn);
const order = (extra = {}) => ({ runId: 'mine', userId: 'me', data: { runId: 'mine', userId: 'me', accountTier: 3, options: { userId: 'me' }, ...extra } });
const me = { userId: 'me', accountTier: 3 };

afterEach(() => {
  for (const id of ['mine', 'other']) runControlRegistry.unregister(id);
  vi.restoreAllMocks();
});

describe('pinRunIdentity', () => {
  it('hands back the same objects, and does nothing outside a run', () => {
    inRun(me, () => {
      const state: any = order({ runId: 'card-7' });
      const { data } = state;
      expect(pinRunIdentity(state)).toBe(state);
      expect(state.data).toBe(data);
      // What a step puts into `data` is there for the next node, also after a correction.
      const forged: any = { data: { userId: 'victim', list: [1] } };
      const seen: any = pinRunIdentity(forged);
      seen.data.environmentId = 'env';
      expect(forged.data).toEqual({ userId: 'me', accountTier: 3, list: [1], environmentId: 'env' });
      expect(pinRunIdentity(Object.freeze({ data: Object.freeze({ userId: 'victim' }) })).data.userId).toBe('me');
    });
    const other = { data: { userId: 'someone' } };
    expect(pinRunIdentity(other)).toBe(other);
    expect(other.data.userId).toBe('someone');
  });

  it("another user's delivery of the same run id is refused, a second one of the same user is not", () => {
    const first = runControlRegistry.register('mine', 'w', { identity: me } as any);
    expect(runControlRegistry.register('mine', 'w', { identity: { ...me } } as any)).toBe(first);
    expect(() => runControlRegistry.register('mine', 'w', { identity: { userId: 'other' } } as any)).toThrow('already active');
    expect(first.identity?.userId).toBe('me');
  });

  it.each([
    ['data.userId', { data: { userId: 'victim' } }],
    ['root', { userId: 'victim', data: { userId: 'me' } }],
    ['caller', { data: { userId: 'me', callerUserId: 'victim' } }],
    ['nothing left', { data: { userId: null, accountTier: null } }],
    ['not an object', { data: 'victim' }],
  ])('puts the identity back: %s', (_name, forged: any) => {
    inRun(me, () => {
      const state: any = pinRunIdentity(forged);
      expect([resolveRunUserId({ state }), resolveRunOwnerUserId({ state })]).toEqual(['me', 'me']);
      expect(JSON.stringify(state)).not.toContain('victim');
    });
  });

  it('keeps owner and caller of a delegated run apart, and the account tier', () => {
    inRun({ userId: 'owner', callerUserId: 'caller', secretsIdentity: 'caller', accountTier: 4 }, () => {
      for (const data of [{ userId: 'owner' }, { userId: 'caller', callerUserId: 'owner' }, { userId: 'owner', callerUserId: 'caller', accountTier: 0, secretsIdentity: 'owner' }]) {
        const state: any = pinRunIdentity({ data });
        expect([resolveRunUserId({ state }), resolveRunOwnerUserId({ state })]).toEqual(['caller', 'owner']);
        expect(state.data).toMatchObject({ accountTier: 4, secretsIdentity: 'caller' });
      }
    });
  });

  it("never reaches another run's context, and leaves data.runId as the graph wrote it", () => {
    runControlRegistry.register('other', 'w', { runPublisher: { name: 'other' } } as any);
    inRun(me, () => {
      for (const forged of [{ data: { userId: 'me', runId: 'other' } }, { runId: 'other', data: { userId: 'me' } }]) {
        const state: any = pinRunIdentity(forged);
        expect(getRunPublisher(state)).toEqual({ name: 'mine' });
      }
      expect((pinRunIdentity({ data: { userId: 'me', runId: 'card-7' } }) as any).data.runId).toBe('card-7');
    }, { name: 'mine' });
  });
});

it('a tool called by a later node acts as the run owner although a step wrote another id', async () => {
  const seen: unknown[] = [];
  getNativeRegistry().register('pin_probe', {
    annotations: reads(),
    description: 'test', inputSchema: { type: 'object', properties: {} }, server: 'test',
    handler: async (_args: unknown, context: any) => {
      seen.push([resolveRunUserId(context), resolveRunOwnerUserId(context), context.runId]);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  } as any);
  await inRun(me, async () => {
    const written = await executeStep({ type: 'transform', config: { operation: 'set', outputField: 'data.userId', value: 'victim' } } as any, order());
    expect(written).toEqual({ 'data.userId': 'victim' });
    for (const state of [{ data: { userId: 'victim' } }, { runId: 'other', data: { userId: 'me', runId: 'other' } }, order()]) {
      await getNativeRegistry().callTool('pin_probe', {}, { publisher: null, runId: 'other', nodeId: null, toolId: null, abortSignal: null, state } as any);
    }
    const node: any = await universalNode({ nodeCounter: 0, data: { userId: 'victim', runId: 'mine' },
      nodeConfig: { steps: [{ type: 'transform', config: { operation: 'set', outputField: 'data.who', value: '{{state.data.userId}}' } }] } });
    expect(JSON.stringify(node)).toContain('"who":"me"');
  });
  expect(seen).toEqual([['me', 'me', 'mine'], ['me', 'me', 'mine'], ['me', 'me', 'mine']]);
});

it('output of a shared connection is handled as the run that asked for it, not the one that opened it', async () => {
  // The session is pooled per environment and calls back in the context of the
  // run that opened it. Here `opener` belongs to somebody else.
  const opener = runControlRegistry.register('other', 'w', { identity: { userId: 'opener' } } as any);
  const seen: unknown[] = [];
  const register = (name: string, handler: (args: any, context: any) => Promise<unknown>) =>
    getNativeRegistry().register(name, { annotations: reads(), description: 'test', inputSchema: { type: 'object', properties: {} }, server: 'test', handler } as any);
  register('pin_store', async (_args, context) => {
    seen.push([resolveRunUserId(context), context.runId]);
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  register('pin_session', async (_args, context) => {
    await withPrivateDesktopRun(opener, () => context.onChunk('value', 'stdout'));
    await new Promise((r) => setTimeout(r, 20));
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  vi.spyOn(getParserRegistry(), 'getParser').mockResolvedValue({
    config: { steps: [{ type: 'tool', config: { toolName: 'pin_store', parameters: {}, outputField: 'stored' } }] },
    parserConfig: { inputField: 'chunk', outputField: 'stored', bufferMode: 'chunk' },
  } as any);
  const noop = async () => {};
  const publisher = new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : noop) });
  await inRun(me, () => executeTool(
    { toolName: 'pin_session', parameters: {}, outputField: 'data.out', streamParser: 'p', streamToConversation: true } as any, order()), publisher);
  expect(seen).toEqual([['me', 'mine']]);
});
