import { describe, it, expect } from 'vitest';
import { inspectGraph, migrate } from '../../ops/migrations/agent-prompts.mjs';
import { readFileSync } from 'node:fs';
import { mergePrompts, SHIPPED_PROMPTS } from '../../src/lib/config/prompts';
import { getNodeSystemPrefix, initialSystemMessage } from '../../src/lib/utils/node-helpers';
import { Lane } from '../../src/lib/run/lane';
import { noticeFor, StepResumeTracker, unfinishedText } from '../../src/lib/run/step-resume';
import { formatInterruptedTurnNote } from '../../src/lib/conversation/response-kind';

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

describe('graph-owned identity', () => {
  it('matches the exact old sentence in the seeds that call a model and otherwise adds nothing', () => {
    const template = read('ops/run-agent/run-agent.graph.json').config.nodeSystemPrefix;
    for (const path of ['ops/workspace-task/workspace-task.graph.json', 'ops/red-ops/red-coordinator.graph.after.json', 'data/graphs/autonomous-workspace-agent.json']) {
      expect(read(path).config.nodeSystemPrefix).toBe(template);
    }
    expect(read('data/graphs/claude-agent.json').config.nodeSystemPrefix).toBe(template);
    const date = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    expect(getNodeSystemPrefix(11, 'Review', template)).toBe('You are a Review node and the 11th node in a cognition graph for artificial intelligence named Red. Today is ' + date + '.');
    expect(getNodeSystemPrefix(1, 'Copy')).toBe('');
    expect(initialSystemMessage()).toBe('');
    expect(initialSystemMessage('{{device}} / {{application}}', { device: '{{application}}' })).toBe('{{application}} / unknown');
  });

  it('distinguishes the shared respond node from a node which only writes systemMessage', () => {
    const inspect = (nodeId: string) => inspectGraph({ nodes: [{ id: nodeId }] },
      new Map([[nodeId, read('data/nodes/' + nodeId + '.json').steps]])).fields;
    expect(inspect('respond').initialSystemMessage).toBeTruthy();
    expect(inspect('redbtn-cli-router').initialSystemMessage).toBeUndefined();
  });

  it('scans published registry steps and skips forks and explicit opt-outs', () => {
    const nodes = new Map([['shared', [{ type: 'neuron' }]]]);
    const g = { userId: 'system', nodes: [], published: { nodes: [{ config: { nodeId: 'shared' } }] } };
    expect(inspectGraph(g, nodes)).toMatchObject({ eligible: true, fields: { nodeSystemPrefix: expect.any(String) } });
    expect(inspectGraph({ ...g, forkedFrom: 'mine' }, nodes).eligible).toBe(false);
    expect(inspectGraph({ ...g, userId: 'private' }, nodes).eligible).toBe(false);
    expect(inspectGraph({ ...g, config: { nodeSystemPrefix: '' } }, nodes).fields).toEqual({});
    expect(inspectGraph({ ...g, published: { nodes: [] } }, nodes).fields).toEqual({});
  });
});

describe('engineConfig.prompts', () => {
  it('overlays known fields individually and preserves raw user input', () => {
    const { resume, memory, empty } = mergePrompts(SHIPPED_PROMPTS, { resume: { tag: '[stop]', notice: '{{tag}} {{message}}' } },
      { resume: { tag: '[end]', unfinished: 'partial {{text}}' }, memory: { interruption: '<{{details}}>', partial: '{{text}}' }, empty: { retries: -1 } });
    expect(empty.retries).toBe(1);
    expect(unfinishedText('work ', resume)).toBe('partial work');
    expect(noticeFor('$& {{tag}}', 'run', resume)).toBe('[end] $& {{tag}}');
    expect(formatInterruptedTurnNote({ content: 'half' }, memory)).toBe('<half>');
  });

  it('passes the graph and step settings to CLI and API continuation', async () => {
    const state = { graphConfig: { prompts: { resume: { notice: 'graph {{message}}', interrupted: 'stopped' } } } };
    for (const kind of ['api', 'cli'] as const) {
      const tracker = await StepResumeTracker.create(state, { prompts: { resume: { notice: 'step {{message}}' } } }, kind, undefined, { redis: null });
      tracker.resumed = { messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'x', name: 'test', args: {} }] }] } as any;
      expect(tracker.userPrompt('new')).toBe('step new');
      expect(tracker.seed([{ role: 'user', content: 'new' }]).map(m => m.content)).toEqual(['', 'stopped', 'step new']);
    }
  });

  it('uses the configured idle and grace periods and follow-up count', () => {
    const lane = new Lane('test', { ...SHIPPED_PROMPTS.lane, idleMs: 100, graceMs: 20, retries: 2 });
    try {
      const at = lane.lastActivity;
      expect([99, 100, 119, 120, 139, 140].map(t => lane.expired(at + t))).toEqual([false, false, false, false, false, true]);
    } finally { lane.close(); }
  });
});

it('previews, applies once and undoes only unchanged graph settings', async () => {
  const seed = { userId: 'system', nodes: [{ id: 'invoke', config: { steps: [] } }] };
  const graphs = ['a', 'b'].map(graphId => ({ ...seed, graphId, _id: graphId, config: { lane: true } }));
  const original = structuredClone(graphs);
  const saved: any[] = [];
  const db = { collection(name: string) {
    switch (name) {
      case 'nodes': return { find: () => [read('data/nodes/error_handler.json')] };
      case 'engineConfig': return { findOne: () => ({ _id: 'prompts' }) };
      case 'graph_seed_backups': return {
        find: () => [...saved],
        insertOne(row: any) { saved.push({ ...row, _id: row.graph }); return { insertedId: row.graph }; },
        deleteOne({ _id }: any) { saved.splice(saved.findIndex(row => row._id === _id), 1); },
      };
      case 'graphs': return {
        find: () => graphs,
        updateOne(filter: any, update: any) {
          const g = graphs.find(row => row._id === filter._id && JSON.stringify(row.config) === JSON.stringify(filter.config));
          if (g) g.config = structuredClone(update.$set.config);
          return { matchedCount: Number(!!g) };
        },
      };
    }
  } };
  const quiet = () => {};
  await migrate(db, {}, quiet);
  expect(graphs).toEqual(original);
  expect(saved).toHaveLength(0);
  await migrate(db, { apply: true }, quiet);
  await migrate(db, { apply: true }, quiet);
  expect(saved).toHaveLength(2);
  expect(graphs[0].config).toHaveProperty('nodeSystemPrefix');
  graphs[1].config.lane = false;
  await migrate(db, { apply: true, undo: true }, quiet);
  expect(graphs[0]).toEqual(original[0]);
  expect(graphs[1].config.lane).toBe(false);
  expect(saved.map(b => b.graph)).toEqual(['b']);
});
