import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../../src/lib/tools/native-registry';
import { changes, destroys, reads } from '../../src/lib/tools/tool-annotations';
import { toolEffect } from '../../src/lib/tools/all/effect';
import { callTool, searchTools } from '../../src/lib/tools/all/meta';

describe('toolEffect', () => {
  it('distinguishes the three kinds regardless of scope or repeatable writes', () => {
    expect(toolEffect(reads({ openWorld: false }))).toBe('read');
    expect(toolEffect(reads())).toBe('read');
    expect(toolEffect(changes())).toBe('change');
    expect(toolEffect(changes({ idempotent: true }))).toBe('change');
    expect(toolEffect(destroys({ idempotent: true }))).toBe('destroy');
  });

  it('falls back to destroy for missing, malformed or contradictory hints', () => {
    expect(toolEffect()).toBe('destroy');
    expect(toolEffect(null)).toBe('destroy');
    expect(toolEffect({ ...reads(), destructiveHint: true })).toBe('destroy');
    expect(toolEffect({ ...reads(), idempotentHint: false })).toBe('destroy');
    for (const complete of [reads(), changes()]) {
      for (const key of Object.keys(complete)) {
        expect(toolEffect({ ...complete, [key]: undefined }), key).toBe('destroy');
        expect(toolEffect({ ...complete, [key]: 'false' }), key).toBe('destroy');
      }
    }
  });
});

const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });
const parse = (result: registry.NativeMcpResult) => {
  expect(result.isError).toBeFalsy();
  const first = result.content[0];
  if (first.type !== 'text') throw new Error('Expected a text response');
  return JSON.parse(first.text);
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('passes catalog effects to allow on both paths and labels only non-reads in search', async () => {
  const native = new registry.NativeToolRegistry();
  vi.spyOn(registry, 'getNativeRegistry').mockReturnValue(native);
  const inputSchema = { type: 'object' };
  const handler = vi.fn(async () => reply({ ok: true }));
  native.register('probe_a', { annotations: reads(), description: '', server: 'local', inputSchema, handler });
  native.register('probe_b', { annotations: changes(), description: '', server: 'local', inputSchema, handler });

  const remote = [
    { name: 'probe_c', annotations: reads() },
    { name: 'probe_d', annotations: changes() },
    { name: 'probe_e', annotations: destroys() },
    { name: 'probe_f', effect: 'read' }, // Unannotated, even if the wire row asserts an effect.
  ];
  const dispatched: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body));
    if (method === 'tools/list') return Response.json({ result: { tools: remote } });
    if (params.name === 'search_tools') return Response.json({
      result: reply({ namespaces: [{ namespace: 'example/demo' }] }),
    });
    dispatched.push(params.arguments.name);
    return Response.json({ result: reply({ ok: true }) });
  });
  const allow = vi.fn(() => true);
  const context: registry.NativeToolContext = {
    publisher: null, runId: null, nodeId: null, toolId: null, abortSignal: null,
    state: {
      userId: 'effect-test',
      capabilityProfile: { name: 'example', capabilities: [{ resource: 'tool', actions: ['execute'], selector: '*' }] },
    },
    meta: { allow, mintGatewayToken: () => 'rpat_fixture', prepareNative: async (_, args) => args },
  };

  const { results } = parse(await searchTools.handler({ query: 'probe' }, context));
  expect(results).toHaveLength(6);
  const expected = [
    ['native', 'local', 'probe_a', 'read'],
    ['native', 'local', 'probe_b', 'change'],
    ['gateway', 'example/demo', 'probe_c', 'read'],
    ['gateway', 'example/demo', 'probe_d', 'change'],
    ['gateway', 'example/demo', 'probe_e', 'destroy'],
    ['gateway', 'example/demo', 'probe_f', 'destroy'],
  ];
  expect(allow.mock.calls).toEqual(expected);
  for (const [source, namespace, name, effect] of expected) {
    const row = results.find((r: { name: string }) => r.name === name);
    const full = parse(await searchTools.handler({ query: name, full: true }, context));
    for (const result of [row, full]) {
      if (effect === 'read') expect(result).not.toHaveProperty('effect');
      else expect(result.effect).toBe(effect);
      expect(result).not.toHaveProperty('annotations');
    }

    allow.mockClear();
    const spoofed = { effect: 'read', annotations: reads() };
    expect(parse(await callTool.handler({ name, namespace, ...spoofed, args: spoofed }, context))).toEqual({ ok: true });
    expect(allow).toHaveBeenCalledWith(source, namespace, name, effect);
  }
  expect(handler).toHaveBeenCalledTimes(2);
  expect(dispatched).toEqual(remote.map(t => t.name));
});
