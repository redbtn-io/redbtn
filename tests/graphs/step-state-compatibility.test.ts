/**
 * To compare every node with npm, unpack @redbtn/redbtn@alpha inside
 * the checkout and set REDBTN_ALPHA_DIR to the extracted package root.
 * Without the package the same graphs still run in the offline suite.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StateGraph, START, END } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { RedGraphState } from '../../src/lib/graphs/state';
import { createConditionFunction } from '../../src/lib/graphs/conditionEvaluator.js';
import { universalNode } from '../../src/lib/nodes/universal/universalNode';
import { withRunPublisher } from '../../src/lib/run/identity';

// Keep the graph, step dispatcher, conditions, transforms, templates and
// reducers real. Only calls to models and external tools use fixtures.
async function external(config: any) {
  const replies: Record<string, unknown> = {
    workspace_by_name: { workspaceId: 'ws_example', name: 'example' },
    workspace_for_repo: { workspaceId: 'ws_example', name: 'example' },
    list_libraries: { libraries: [{ id: 'lib_example', name: 'Agent reports' }] },
    create_library: { libraryId: 'lib_example' },
    add_document: { documentId: 'doc_example' },
    get_global_state: { value: 'notes' },
    set_global_state: { success: true },
    fetch_url: { body: '{"output":"done"}' },
  };
  return { [config.outputField]: replies[config.toolName] ?? 'done' };
}
vi.mock('../../src/lib/nodes/universal/executors/neuronExecutor', () => ({ executeNeuron: external }));
vi.mock('../../src/lib/nodes/universal/executors/toolExecutor', () => ({ executeTool: external }));

const current = { universalNode, RedGraphState, createConditionFunction };
function loadAlpha(dir: string) {
  const load = createRequire(resolve(dir, 'dist/lib/index.js'));
  load('./nodes/universal/executors/neuronExecutor').executeNeuron = external;
  load('./nodes/universal/executors/toolExecutor').executeTool = external;
  return {
    universalNode: load('./nodes/universal/universalNode').universalNode,
    RedGraphState: load('./graphs/state').RedGraphState,
    createConditionFunction: load('./graphs/conditionEvaluator').createConditionFunction,
  };
}
const alpha = process.env.REDBTN_ALPHA_DIR && loadAlpha(process.env.REDBTN_ALPHA_DIR);

async function trace(engine: typeof current, graph: any, input: any) {
  const builder: any = new StateGraph(engine.RedGraphState);
  for (const { id, config } of graph.nodes) {
    builder.addNode(id, (state: any) => engine.universalNode({
      ...state, nodeConfig: { ...structuredClone(config), graphNodeId: id },
      parameters: structuredClone(graph.parameters ?? {}),
    }));
  }
  for (const edge of graph.edges) {
    if (edge.condition) builder.addConditionalEdges(edge.from,
      engine.createConditionFunction(edge.condition, edge.targets, edge.fallback));
    else builder.addEdge(edge.from, edge.to);
  }
  const states = [];
  const stream = await builder.compile().stream({
    data: { userId: 'owner', runId: 'run_fixture', input: structuredClone(input), currentDateISO: '2026-12-29T12:00:00Z' },
  }, { streamMode: 'values' });
  for await (const state of stream) states.push(structuredClone(state));
  return states.slice(1); // skip the initial input
}

async function compare(graph: any, input = {}) {
  const actual = await withRunPublisher({ user: 'owner', id: 'run_fixture' }, () => trace(current, graph, input));
  expect(actual.length).toBeGreaterThan(0);
  for (const state of actual) expect(state.data.error ?? '').not.toMatch(/Step \d+ .*failed:/);
  if (alpha) expect(actual).toStrictEqual(await trace(alpha, graph, input));
  return actual;
}

it.each([
  'ops/run-agent/run-agent.graph.json',
  'ops/workspace-task/workspace-task.graph.json',
  'data/graphs/autonomous-workspace-agent.json',
  'data/graphs/claude-agent.json',
])('preserves each seeded node state in %s', async file => {
  const graph = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const states = await compare(graph, { task: 'Check the project', prompt: 'Check the project',
    workspaceName: 'example', workspaceId: 'ws_example', checkoutKey: 'task', host: 'example.com', email: 'test@example.com' });
  if (graph.graphId === 'run-agent') {
    const failed = await compare(graph, {});
    expect([...states, ...failed].some(s => s.data.failed)).toBe(true);
    expect([...states, ...failed].some(s => s.data.agentOutput === 'done')).toBe(true);
  } else expect(states).toHaveLength(graph.nodes.length);
});

it.each(['environmentId', 'workspaceId', 'ws', 'workspaceCheckout', 'identity', 'runId', 'sessionId',
  'token', 'userId', 'tokens', 'orgId', 'messageId', 'memory', 'conversationId', 'streamId'])(
  'reads data.%s back in the next node', async name => {
    const value = ['ws', 'workspaceCheckout', 'identity'].includes(name) ? { id: 'result' } : 'result';
    const node = (id: string, field: string, value: unknown) => ({ id, config: { steps: [
      { type: 'transform', config: { operation: 'set', outputField: 'data.' + field, value } },
    ] } });
    const states = await compare({
      nodes: [node('write', name, value), node('read', 'received', '{{state.data.' + name + '}}')],
      edges: [{ from: START, to: 'write' }, { from: 'write', to: 'read' }, { from: 'read', to: END }],
    });
    expect(states).toHaveLength(2);
    expect(states[0].data[name]).toEqual(value);
    expect(states[1].data.received).toEqual(value);
  });
