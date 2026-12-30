import { afterEach, expect, it, vi } from 'vitest';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { executeStep } from '../../src/lib/nodes/universal/stepExecutor';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { executeTool } from '../../src/lib/nodes/universal/executors/toolExecutor';
import { getParserRegistry } from '../../src/lib/nodes/universal/executors/parserRegistry';
import { createRunIdentity, resolveRunOwnerUserId, resolveRunUserId, withRunContext } from '../../src/lib/run/identity';

const inRun = <T>(identity: any, fn: () => T, runPublisher?: unknown): T =>
  withRunContext(runControlRegistry.register('mine', 'w', { identity: createRunIdentity({ ...identity, runId: 'mine' }), runPublisher } as any), fn);
const order = (extra = {}) => ({ runId: 'mine', userId: 'me', data: { runId: 'mine', userId: 'me', accountTier: 3, options: { userId: 'me' }, ...extra } });
const me = { userId: 'me', accountTier: 3 };

afterEach(() => {
  for (const id of ['mine', 'other']) runControlRegistry.unregister(id);
  vi.restoreAllMocks();
});

it('a tool called by a later node acts as the run owner although a step wrote another id', async () => {
  const seen: unknown[] = [];
  getNativeRegistry().register('pin_probe', {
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
  });
  expect(seen).toEqual([['me', 'me', 'mine'], ['me', 'me', 'mine'], ['me', 'me', 'mine']]);
});

it('output of a shared connection is handled as the run that asked for it, not the one that opened it', async () => {
  // The session is pooled per environment and calls back in the context of the
  // run that opened it. Here `opener` belongs to somebody else.
  const opener = runControlRegistry.register('other', 'w', { identity: createRunIdentity({ userId: 'opener', runId: 'other' }) } as any);
  const seen: unknown[] = [];
  const register = (name: string, handler: (args: any, context: any) => Promise<unknown>) =>
    getNativeRegistry().register(name, { description: 'test', inputSchema: { type: 'object', properties: {} }, server: 'test', handler } as any);
  register('pin_store', async (_args, context) => {
    seen.push([resolveRunUserId(context), context.runId]);
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  register('pin_session', async (_args, context) => {
    await withRunContext(opener, () => context.onChunk('value', 'stdout'));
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
