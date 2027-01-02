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
    // The deployment flattens the config envelope into the registry document.
    const triage = read('ops/red-ops/red-ops-triage.node.json');
    const registry = new Map([[triage.nodeId, triage.config]]);
    for (const path of ['ops/workspace-task/workspace-task.graph.json', 'ops/red-ops/red-coordinator.graph.after.json', 'data/graphs/autonomous-workspace-agent.json']) {
      const graph = read(path);
      expect(graph.config.nodeSystemPrefix).toBe(template);
      delete graph.config.nodeSystemPrefix;
      expect(inspectGraph(graph, registry).fields.nodeSystemPrefix).toBe(template);
    }
    expect(read('data/graphs/claude-agent.json').config.nodeSystemPrefix).toBeUndefined();
    const date = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    expect(getNodeSystemPrefix(11, 'Review', template)).toBe('You are a Review node and the 11th node in a cognition graph for artificial intelligence named Red. Today is ' + date + '.');
    expect(getNodeSystemPrefix(1, 'Copy')).toBe('');
    expect(initialSystemMessage()).toBe('');
    expect(initialSystemMessage('{{device}} / {{application}}', { device: '{{application}}' })).toBe('{{application}} / unknown');
  });

  it('keeps the exact legacy prefix on migration, including the changing ordinal', () => {
    const legacy = 'You are a {{nodeName}} node and the {{ordinal}} node in a cognition graph for artificial intelligence named Red. Today is {{date}}.';
    const single = { type: 'neuron', config: { userPrompt: 'hello' } };
    for (const node of [{ id: 'shared' }, { id: 'inline', config: single }, { id: 'direct', ...single }]) {
      const result = inspectGraph({ nodes: [node] }, new Map([['shared', single]]));
      expect(result.missing).toEqual([]);
      expect(result.fields.nodeSystemPrefix).toBe(legacy);
    }
    const stable = 'You are a {{nodeName}} node.';
    expect(getNodeSystemPrefix(1, 'Review', stable)).toBe(getNodeSystemPrefix(2, 'Review', stable));
    expect(getNodeSystemPrefix(1, 'Review', legacy)).not.toBe(getNodeSystemPrefix(2, 'Review', legacy));
  });

  it('finds startup reads in registry defaults, node overrides and graph parameters', () => {
    const parameters = { instructions: { type: 'string', default: '{{state.data.systemMessage}}' } };
    const lookup = { id: 'shared' };
    for (const [graph, node] of [
      [{ nodes: [lookup] }, { parameters }],
      [{ nodes: [{ ...lookup, config: { parameters } }] }, {}],
      [{ nodes: [lookup], parameters }, {}],
    ]) {
      const result = inspectGraph(graph, new Map([['shared', { steps: [], ...node }]]));
      expect(result.fields.initialSystemMessage).toBeTruthy();
    }
  });

  it('ignores a conditional destination and the implicit error handler', () => {
    const registry = new Map([['error_handler', read('data/nodes/error_handler.json')]]);
    const step = { type: 'conditional', config: { setField: 'data.systemMessage', trueValue: 'ok' } };
    const nodes = [{ id: 'write', config: { steps: [step] } }];
    expect(inspectGraph({ nodes }, registry).fields).toEqual({});
    expect(inspectGraph(read('data/graphs/claude-agent.json'), registry).fields).toEqual({});
    expect(inspectGraph({ nodes: [{ id: 'error_handler' }] }, registry).fields.nodeSystemPrefix).toBeTruthy();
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

  it('keeps the date and the rules, but no name, for graphs chosen as nameless', () => {
    const nodes = new Map([['respond', read('data/nodes/respond.json').steps]]);
    const mine = { graphId: 'mine', userId: 'private', nodes: [{ id: 'respond' }] };
    const shared = { ...mine, graphId: 'shared-flow', userId: 'system' };
    expect(inspectGraph(mine, nodes)).toMatchObject({ eligible: false, nameless: false });
    for (const result of [inspectGraph(mine, nodes, [], ['all']), inspectGraph(shared, nodes, ['shared-flow'], ['shared-flow'])]) {
      expect(result).toMatchObject({ eligible: true, nameless: true });
      expect(result.fields.nodeSystemPrefix).toBe('Today is {{date}}.');
      expect(result.fields.initialSystemMessage).toContain('Current date: {{date}}');
      expect(JSON.stringify(result.fields)).not.toMatch(/\bRed\b/);
    }
    expect(inspectGraph(shared, nodes, [], ['all']).fields.nodeSystemPrefix).toContain('named Red');
    expect(inspectGraph(mine, nodes, ['mine'], ['all']).fields.nodeSystemPrefix).toContain('named Red');
  });
});

describe('engineConfig.prompts', () => {
  it('overlays known fields individually and preserves raw user input', () => {
    const { resume, memory, empty } = mergePrompts(SHIPPED_PROMPTS, { resume: { tag: '[stop]', notice: '{{tag}} {{message}}' } },
      { resume: { tag: '[end]', unfinished: 'partial {{text}}' }, memory: { interruption: '<{{details}}>', partial: '{{text}}' }, empty: { retries: -1 } });
    expect(empty.retries).toBe(1);
    expect(mergePrompts(SHIPPED_PROMPTS, { lane: { idleMs: 1, graceMs: 2000 } }).lane).toMatchObject({ idleMs: SHIPPED_PROMPTS.lane.idleMs, graceMs: 2000 });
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
  const seed = { userId: 'system', nodes: [{ id: 'invoke' }] };
  const graphs = ['a', 'b'].map(graphId => ({ ...seed, graphId, _id: graphId, config: { lane: true } }));
  const original = structuredClone(graphs);
  const saved: any[] = [];
  const db = { collection(name: string) {
    switch (name) {
      case 'nodes': return { find: (_: any, { projection }: any) => {
        expect(projection).toMatchObject({ type: 1, config: 1, parameters: 1 });
        return [{ nodeId: 'invoke', type: 'neuron', config: { userPrompt: 'hello' } }];
      } };
      case 'engineConfig': return { findOne: () => ({ _id: 'prompts' }) };
      case 'graph_seed_backups': return {
        find: () => [...saved],
        insertOne(row: any) { saved.push({ ...row, _id: row.graph }); return { insertedId: row.graph }; },
        deleteOne({ _id }: any) { saved.splice(saved.findIndex(row => row._id === _id), 1); },
      };
      case 'graphs': return {
        find: () => graphs,
        findOne: (filter: any) => graphs.find(row => row._id === filter._id && JSON.stringify(row.config) === JSON.stringify(filter.config)),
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
  for (const apply of [false, true]) {
    const log: any[] = [];
    await migrate(db, { apply, undo: true }, (...args: any[]) => log.push(args));
    expect(log).toEqual([
      [apply ? 'undo' : 'would undo', 'a', ['nodeSystemPrefix']],
      ['skipped changed or missing document', 'b'],
    ]);
    if (!apply) expect(saved).toHaveLength(2);
  }
  expect(graphs[0]).toEqual(original[0]);
  expect(graphs[1].config.lane).toBe(false);
  expect(saved.map(b => b.graph)).toEqual(['b']);
});

describe('engineConfig seed and rollback', () => {
  function fixture() {
    const saved: any[] = [];
    const records = new Map<string, any>();
    const db = { collection(name: string) {
      if (name === 'graph_seed_backups') return {
        find: () => [...saved],
        insertOne(row: any) { saved.push(structuredClone(row)); return { insertedId: 1 }; },
        deleteOne() { saved.pop(); },
      };
      if (name === 'engineConfig') return {
        findOne: () => records.get('prompts'),
        insertOne(doc: any) {
          // Mongo puts _id first. The backup must already match the stored order.
          const stored = { _id: doc._id, ...doc };
          expect(JSON.stringify(saved[0].added)).toBe(JSON.stringify(stored));
          if (records.has('prompts')) throw Object.assign(new Error('duplicate'), { code: 11000 });
          records.set('prompts', structuredClone(stored));
        },
        deleteOne(filter: any) {
          const match = JSON.stringify(records.get('prompts')) === JSON.stringify(filter.$expr.$eq[1].$literal);
          return { deletedCount: Number(match && records.delete('prompts')) };
        },
      };
      return { find: () => [] };
    } };
    return { saved, records, run: (options = {}) => migrate(db, { apply: true, ...options }, () => {}) };
  }

  it.each([true, false])('backs up before writing, reruns and undoes legacyImages=%s', async legacyImages => {
    const { run, saved, records } = fixture();
    await run({ legacyImages });
    await run({ legacyImages });
    expect(saved).toHaveLength(1);
    expect(records.get('prompts').image.prompt).toBe(legacyImages
      ? read('ops/migrations/agent-prompts.legacy.json').imagePrompt : SHIPPED_PROMPTS.image.prompt);
    if (!legacyImages) await expect(run({ legacyImages: true })).rejects.toThrow('--legacy-images');
    await run({ undo: true });
    expect(records.size).toBe(0);
    expect(saved).toHaveLength(0);
  });

  it('cannot undo a competing insert after a duplicate key', async () => {
    const { run, saved, records } = fixture();
    const attempt = run();
    records.set('prompts', { _id: 'prompts', ...SHIPPED_PROMPTS });
    await expect(attempt).rejects.toThrow('duplicate');
    await run({ undo: true });
    expect(saved).toHaveLength(0);
    expect(records.size).toBe(1);
  });
});
