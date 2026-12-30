/**
 * @file Tool Resolver Tests
 * @description Verify resolveTools handles native, MCP-stub, and graph refs.
 *
 * The resolver itself is tested in isolation — we don't actually invoke any
 * tools. We just verify the resolved shape (name, description, source,
 * inputSchema, invoke fn presence).
 */

import { reads } from '../../src/lib/tools/tool-annotations';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  resolveTools,
  toBindToolsPayload,
} from '../../src/lib/tools/tool-resolver';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { isModelDrivenState } from '../../src/lib/tools/caller-trust';

describe('resolveTools', () => {
  beforeAll(() => {
    // Register a fake native tool we can resolve against without depending on
    // any of the heavyweight built-ins.
    const reg = getNativeRegistry();
    if (!reg.has('test_echo_tool')) {
      reg.register('test_echo_tool', {
        annotations: reads(),
        description: 'Echo the input back as a string',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
        handler: async (args) => ({
          content: [{ type: 'text', text: String(args.value ?? '') }],
        }),
      });
    }
  });

  describe('native resolution', () => {
    it('resolves a bare string ref via native registry', async () => {
      const resolved = await resolveTools(['test_echo_tool'], {});
      expect(resolved).toHaveLength(1);
      expect(resolved[0].name).toBe('test_echo_tool');
      expect(resolved[0].source).toBe('native');
      expect(resolved[0].description).toContain('Echo');
      expect(resolved[0].inputSchema).toEqual({
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      });
      expect(typeof resolved[0].invoke).toBe('function');
    });

    it('honors object-form description override', async () => {
      const resolved = await resolveTools(
        [{ name: 'test_echo_tool', description: 'My custom description' }],
        {},
      );
      expect(resolved[0].description).toBe('My custom description');
    });

    it('throws when native tool is not registered', async () => {
      await expect(resolveTools(['definitely_not_a_real_tool'], {})).rejects.toThrow(
        /native tool 'definitely_not_a_real_tool' not found/,
      );
    });

    it('forces native source via object form', async () => {
      const resolved = await resolveTools(
        [{ name: 'test_echo_tool', source: 'native' }],
        {},
      );
      expect(resolved[0].source).toBe('native');
    });
  });

  describe('MCP resolution', () => {
    it('resolves a mcp: prefixed ref', async () => {
      // MCP resolution is lazy — we don't fail at resolve time when the
      // registry isn't in state, only when invoke is called.
      const resolved = await resolveTools(['mcp:my-server.lookup'], {});
      expect(resolved).toHaveLength(1);
      expect(resolved[0].source).toBe('mcp');
      // LLM-facing name uses double-underscore separator to avoid colliding
      // with the dot-separated server.tool form
      expect(resolved[0].name).toBe('my-server__lookup');
    });

    it('resolves a mcp ref without server prefix', async () => {
      const resolved = await resolveTools(['mcp:standalone_tool'], {});
      expect(resolved[0].name).toBe('standalone_tool');
      expect(resolved[0].source).toBe('mcp');
    });

    it('invoke throws when McpRegistry is missing from state', async () => {
      const resolved = await resolveTools(['mcp:my-server.lookup'], {});
      await expect(
        resolved[0].invoke({}, {
          state: {},
          runId: null,
          toolId: 'test',
          abortSignal: null,
        }),
      ).rejects.toThrow(/McpRegistry not available/);
    });
  });

  describe('graph resolution', () => {
    it('throws when GraphRegistry is missing from state', async () => {
      await expect(
        resolveTools(['graph:my-research'], {}),
      ).rejects.toThrow(/GraphRegistry not available/);
    });

    it('throws when graph is not published as tool', async () => {
      const fakeRegistry = {
        getConfig: async () => ({
          graphId: 'my-graph',
          // publishAsTool not set
        }),
      };
      await expect(
        resolveTools(['graph:my-graph'], { _graphRegistry: fakeRegistry, data: { userId: 'u1' } }),
      ).rejects.toThrow(/not published as a tool/);
    });

    it('resolves a published graph as a tool', async () => {
      const fakeRegistry = {
        getConfig: async () => ({
          graphId: 'my-research',
          publishAsTool: true,
          toolDescription: 'Research a topic in depth',
          inputSchema: {
            type: 'object',
            properties: { topic: { type: 'string' } },
            required: ['topic'],
          },
        }),
      };
      const resolved = await resolveTools(
        ['graph:my-research'],
        { _graphRegistry: fakeRegistry, data: { userId: 'u1' } },
      );
      expect(resolved).toHaveLength(1);
      expect(resolved[0].name).toBe('my-research');
      expect(resolved[0].source).toBe('graph');
      expect(resolved[0].description).toBe('Research a topic in depth');
      expect(resolved[0].inputSchema).toEqual({
        type: 'object',
        properties: { topic: { type: 'string' } },
        required: ['topic'],
      });
    });

    /**
     * SECURITY. `untrustedCaller` is a per-call context flag; a graph-as-tool
     * starts a whole sub-graph run, whose `tool` steps build their own
     * contexts, so the flag cannot travel with it. Without an explicit marker
     * on the synthesised state, a neuron re-escalates to the platform service
     * key through any published sub-graph that fetches a templated URL:
     * `toolExecutor` would see an author-written step in an ordinary run and
     * attach `X-Internal-Key`.
     *
     * `markStateModelDriven` stamps `_modelDrivenArgs` at the top level AND
     * inside `data` (sub-executors rebuild the outer object but copy `data`
     * forward), and `resolveToolStepTrust` reads it for every tool step at any
     * depth.
     */
    it('taints the sub-graph state so trust does not cross the graph-as-tool boundary', async () => {
      const seen: Record<string, unknown>[] = [];
      vi.doMock('../../src/lib/nodes/universal/executors/graphExecutor', () => ({
        executeGraph: async (_cfg: unknown, state: Record<string, unknown>) => {
          seen.push(state);
          return { _subgraphResult: { ok: true } };
        },
      }));

      const fakeRegistry = {
        getConfig: async () => ({ graphId: 'sub-graph', publishAsTool: true }),
      };
      const resolved = await resolveTools(
        ['graph:sub-graph'],
        { _graphRegistry: fakeRegistry, data: { userId: 'u1' } },
      );

      await resolved[0].invoke(
        { topic: 'anything' },
        { state: { runId: 'r1', data: { userId: 'u1' } }, runId: 'r1', toolId: 't1', abortSignal: null } as any,
      );

      expect(seen).toHaveLength(1);
      expect(isModelDrivenState(seen[0])).toBe(true);
      // Marked on the copy that survives into nested executors, too.
      expect(isModelDrivenState({ data: (seen[0] as any).data })).toBe(true);
      // The args still reached the sub-graph as its input.
      expect((seen[0] as any).data.input.topic).toBe('anything');

      vi.doUnmock('../../src/lib/nodes/universal/executors/graphExecutor');
    });
  });

  describe('mixed resolution', () => {
    it('resolves a mix of native, mcp, and graph refs', async () => {
      const fakeRegistry = {
        getConfig: async () => ({
          graphId: 'my-research',
          publishAsTool: true,
          toolDescription: 'Do research',
          inputSchema: { type: 'object', properties: {} },
        }),
      };
      const resolved = await resolveTools(
        ['test_echo_tool', 'mcp:foo.bar', 'graph:my-research'],
        { _graphRegistry: fakeRegistry, data: { userId: 'u1' } },
      );
      expect(resolved.map((r) => r.source)).toEqual(['native', 'mcp', 'graph']);
    });
  });
});

describe('toBindToolsPayload', () => {
  it('converts ResolvedTool[] to LangChain bindTools shape', async () => {
    const resolved = await resolveTools(['test_echo_tool'], {});
    const payload = toBindToolsPayload(resolved);
    expect(payload).toEqual([
      {
        name: 'test_echo_tool',
        description: 'Echo the input back as a string',
        schema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Hosted-ref partition (2026-08-11, Become board card 6a7aa658)
// ---------------------------------------------------------------------------

import { partitionToolRefs } from '../../src/lib/tools/tool-resolver';

describe('partitionToolRefs — hosted vs client refs', () => {
  it('splits hosted: strings out of a mixed list', () => {
    const { clientRefs, hostedCapabilities } = partitionToolRefs([
      'web_search',
      'hosted:web_search',
      'mcp:server.tool',
      'hosted:code_execution',
    ]);
    expect(clientRefs).toEqual(['web_search', 'mcp:server.tool']);
    expect(hostedCapabilities).toEqual(['web_search', 'code_execution']);
  });

  it('honours object form with explicit source: hosted', () => {
    const { clientRefs, hostedCapabilities } = partitionToolRefs([
      { name: 'web_search', source: 'hosted' },
      { name: 'scrape_url' },
    ]);
    expect(clientRefs).toEqual([{ name: 'scrape_url' }]);
    expect(hostedCapabilities).toEqual(['web_search']);
  });

  it('sniffs the hosted: prefix inside object names', () => {
    const { hostedCapabilities } = partitionToolRefs([{ name: 'hosted:url_context' }]);
    expect(hostedCapabilities).toEqual(['url_context']);
  });

  it('dedupes repeated hosted capabilities', () => {
    const { hostedCapabilities } = partitionToolRefs(['hosted:web_search', 'hosted:web_search']);
    expect(hostedCapabilities).toEqual(['web_search']);
  });

  it('all-client lists pass through untouched', () => {
    const { clientRefs, hostedCapabilities } = partitionToolRefs(['a', 'graph:g']);
    expect(clientRefs).toEqual(['a', 'graph:g']);
    expect(hostedCapabilities).toEqual([]);
  });
});
