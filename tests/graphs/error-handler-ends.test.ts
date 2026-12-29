/**
 * A failed step ends in the graph's own error handler once.
 *
 * Every edge checks `data.nextGraph === 'error_handler'` first, and so did the
 * edge that leaves the handler. A graph with its own handler went around in it
 * until the recursion limit: 6,179 times in 30 minutes on 2026-12-29 (beta
 * run_1798583778972_i2qugn). Real compiler, real LangGraph, real nodes, from
 * `dist`: the compiler loads its parts with `require`, which has no TypeScript
 * loader here. Needs `npm run build`; CI builds first and must not skip.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const COMPILER = path.resolve(__dirname, '../../dist/lib/graphs/compiler.js');

const set = (outputField: string, value: string) => ({
  type: 'transform', config: { operation: 'set', outputField, value },
});

function graph(leavingEdges: unknown[]): any {
  return {
    graphId: 'error-handler-ends', name: 'error-handler-ends', userId: 'u1', tier: 4, isDefault: false,
    nodes: [
      { id: 'work', type: 'universal', config: { steps: [set('data.result', '{{(function(){ throw new Error("boom"); })()}}')] } },
      { id: 'error_handler', type: 'universal', config: { steps: [set('data.handled', '{{(state.data.handled || 0) + 1}}')] } },
      { id: 'after', type: 'universal', config: { steps: [set('data.after', '{{(state.data.after || 0) + 1}}')] } },
    ],
    edges: [{ from: '__start__', to: 'work' }, { from: 'work', to: 'after' }, { from: 'after', to: '__end__' }, ...leavingEdges],
  };
}

const run = (config: any) => {
  const { graph: compiled } = createRequire(import.meta.url)(COMPILER).compileGraphFromConfig(config);
  compiled.checkpointer = undefined; // it writes to MongoDB, which this test does not need
  return compiled.invoke({ data: { runId: 'r1', userId: 'u1' } }, { recursionLimit: 12 });
};

describe.skipIf(!existsSync(COMPILER) && !process.env.CI)('the error handler of a graph', () => {
  it('runs once and then follows its plain edge to the end', async () => {
    const out = await run(graph([{ from: 'error_handler', to: '__end__' }]));
    expect(out.data.handled).toBe(1);
    expect(out.data.after).toBeUndefined();
    expect(String(out.data.nodeError?.message ?? out.data.nodeError ?? '')).toMatch(/boom/);
  });

  it('runs once and then follows its conditional edge', async () => {
    const out = await run(graph([
      { from: 'error_handler', condition: 'state.data.handled', targets: { '1': '__end__' }, fallback: '__end__' },
    ]));
    expect(out.data.handled).toBe(1);
  });
});
