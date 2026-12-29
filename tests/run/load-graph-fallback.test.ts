import { describe, expect, it, vi } from 'vitest';
import { loadGraph } from '../../src/functions/run';

const refused = Object.assign(new Error("Graph 'mine' requires tier 0 or higher (user has tier 4)"), { name: 'GraphAccessDeniedError' });
const missing = Object.assign(new Error("Graph 'mine' not found for user u1"), { name: 'GraphNotFoundError' });
const red = (error: Error) =>
  ({
    graphRegistry: {
      getGraph: vi.fn(async (graphId: string) => {
        if (graphId === 'mine') throw error;
        return { config: { name: `graph ${graphId}` } };
      }),
    },
  }) as any;

describe('loadGraph when the graph cannot be used', () => {
  it.each([refused, missing])('fails an automation with the reason: $name', async (error) => {
    const r = red(error);
    await expect(loadGraph(r, 'mine', 'u1', { fallback: false })).rejects.toThrow(`Failed to load graph 'mine': ${error.message}`);
    expect(r.graphRegistry.getGraph).toHaveBeenCalledTimes(1);
  });

  it.each([refused, missing])('still answers a chat with the default assistant: $name', async (error) => {
    const loaded = await loadGraph(red(error), 'mine', 'u1');
    expect(loaded.graphId).not.toBe('mine');
  });
});
