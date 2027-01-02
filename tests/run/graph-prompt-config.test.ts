import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DIST, graph, loadEngine, tool } from './_real-run';

describe.skipIf(!existsSync(DIST) && !process.env.CI)('compiled graphs', () => {
  it('keeps the parent prefix and initial message out of an unconfigured subgraph', async () => {
    const engine = loadEngine();
    const seen: unknown[] = [];
    engine.probe('inspect_prompt', ({ state }) => {
      seen.push([state.systemPrefix, state.data.systemMessage]);
      return 'done';
    });
    const parent = graph('parent', [[tool('inspect_prompt'), {
      type: 'graph', config: { graphId: 'child', outputField: 'data.child' },
    }]], { config: { nodeSystemPrefix: 'Prefix {{ordinal}}', initialSystemMessage: 'Parent' } });
    const child = graph('child', [[tool('inspect_prompt')]]);
    const result = await engine.run([parent, child]);
    expect(result.status).toBe('completed');
    expect(seen).toEqual([['Prefix 1st', 'Parent'], ['', '']]);
  });

  it('uses the caller zone for the receipt time and keeps labels out of state and run events', async () => {
    const engine = loadEngine();
    const accounts = engine.load('lib/accounts/account-doc.js');
    const lookup = vi.spyOn(accounts, 'loadAccountDoc').mockImplementation(async id => ({
      settings: { timeZone: id === 'caller' ? 'America/New_York' : 'Asia/Tokyo' },
    }));
    const sent: any[][] = [];
    const neuronRegistry = {
      getConfig: async () => ({ provider: 'custom', model: 'example' }),
      getModel: async () => ({}),
      callNeuron: async (_id: string, _owner: string, messages: any[]) => {
        sent.push(messages);
        return [{ content: 'ok' }];
      },
    };
    const chat = graph('chat', [[{
      type: 'neuron', config: { neuronId: 'n', userPrompt: '{{state.data.messages}}', outputField: 'data.answer' },
    }]], { config: { messageTimes: { enabled: true } } });
    try {
      const input = { message: 'hi', messageTimestamp: '2027-01-01T19:20:00Z' };
      const result = await engine.run([chat], { connectionIdentityUserId: 'caller' }, input, { neuronRegistry });
      expect(result.status).toBe('completed');
      expect(sent[0][1].content).toBe('[Fri, Jan 1, 2:20 PM] hi');
      expect(JSON.stringify([result.events, result.state, input])).not.toContain('[Fri,');
      await engine.run([chat], {}, input, { neuronRegistry });
      expect(sent[1][1].content).toBe('[Sat, Jan 2, 4:20 AM] hi');
    } finally {
      lookup.mockRestore();
    }
  });

  it.each([[undefined, 'Parent'], ['Child', 'Child'], ['', '']])(
    'keeps an explicit systemMessage mapping unless the child specifies a template (%s)', async (template, expected) => {
      const engine = loadEngine();
      const seen: unknown[] = [];
      engine.probe('read_mapped', ({ state }) => {
        seen.push(state.data.systemMessage);
        return 'done';
      });
      const parent = graph('parent', [[{
        type: 'graph', config: { graphId: 'child', outputField: 'data.child',
          inputMapping: { systemMessage: 'state.data.systemMessage' } },
      }]], { config: { initialSystemMessage: 'Parent' } });
      const child = graph('child', [[tool('read_mapped')]], { config: { initialSystemMessage: template } });
      expect((await engine.run([parent, child])).status).toBe('completed');
      expect(seen).toEqual([expected]);
    },
  );

  it('uses the account choice unless the caller overrides it and never substitutes for an automation', async () => {
    const engine = loadEngine();
    const accounts = engine.load('lib/accounts/account-doc.js');
    const settings = vi.spyOn(accounts, 'loadAccountDoc').mockResolvedValue({ defaultGraphId: 'account' });
    const graphs = ['account', 'caller'].map(id => graph(id, [[tool('inspect_id')]]));
    engine.probe('inspect_id', () => 'done');
    const unavailable = { graphRegistry: {
      getGraph: async (id: string) => {
        if (id === 'lost') throw Object.assign(new Error('missing graph'), { name: 'GraphNotFoundError' });
        return engine.load('lib/graphs/compiler.js').compileGraphFromConfig(graphs.find(g => g.graphId === id));
      },
    } };
    try {
      const chat = (options = {}) => engine.run(graphs, { graphId: 'lost', ...options }, {}, unavailable);
      expect((await chat({ graphId: undefined })).graphId).toBe('account');
      expect((await chat()).graphId).toBe('account');
      expect((await chat({ fallbackGraphId: 'caller' })).graphId).toBe('caller');
      await expect(chat({ fallbackGraphId: null })).rejects.toThrow('missing graph');
      await expect(chat({ automationRunId: 'a' })).rejects.toThrow('missing graph');
      settings.mockResolvedValue(null);
      await expect(chat({ graphId: undefined, fallbackGraphId: 'caller' })).rejects.toThrow('no default graph');
      expect((await chat({ graphId: 'caller' })).graphId).toBe('caller');
    } finally {
      settings.mockRestore();
    }
  });
});
