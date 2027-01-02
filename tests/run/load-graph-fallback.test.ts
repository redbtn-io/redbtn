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
    await expect(loadGraph(r, 'mine', 'u1', { fallbackGraphId: null })).rejects.toThrow(`Failed to load graph 'mine': ${error.message}`);
    expect(r.graphRegistry.getGraph).toHaveBeenCalledTimes(1);
  });

  it.each([refused, missing])('requires an explicit fallback for a chat: $name', async (error) => {
    const r = red(error);
    await expect(loadGraph(r, 'mine', 'u1')).rejects.toThrow(error.message);
    expect(r.graphRegistry.getGraph).toHaveBeenCalledTimes(1);
    const loaded = await loadGraph(r, 'mine', 'u1', { fallbackGraphId: 'backup' });
    expect(loaded.graphId).toBe('backup');
    expect(r.graphRegistry.getGraph).toHaveBeenLastCalledWith('backup', 'u1');
  });

  it('does not mask compilation failures or recurse on a missing fallback', async () => {
    const r = red(new Error('step not found'));
    await expect(loadGraph(r, 'mine', 'u1', { fallbackGraphId: 'backup' })).rejects.toThrow('step not found');
    expect(r.graphRegistry.getGraph).toHaveBeenCalledTimes(1);
    r.graphRegistry.getGraph.mockRejectedValue(missing);
    await expect(loadGraph(r, 'mine', 'u1', { fallbackGraphId: 'backup' })).rejects.toThrow("graph 'backup'");
    expect(r.graphRegistry.getGraph).toHaveBeenCalledTimes(3);
  });
});
