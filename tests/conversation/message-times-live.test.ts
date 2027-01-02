import { expect, it } from 'vitest';
import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';

// Opt in with an OpenAI-compatible chat endpoint. Use synthetic text only.
const endpoint = process.env.MESSAGE_TIMES_TEST_URL;
const model = process.env.MESSAGE_TIMES_TEST_MODEL;
it.skipIf(!endpoint || !model)('uses a send time without copying the label into either reply', async () => {
  const neuron = { provider: 'custom', model, endpoint, apiKey: process.env.MESSAGE_TIMES_TEST_KEY, maxTokens: 256 };
  const client = NeuronRegistry.prototype.createModel.call({}, neuron as any);
  const messages: Array<{ role: string; content: string; timestamp?: string }> = [];
  const state = {
    userId: 'test', data: { messages },
    neuronRegistry: {
      getConfig: async () => neuron,
      getModel: async () => client,
      callNeuron: NeuronRegistry.prototype.callNeuron,
    },
  };
  for (const [timestamp, content, expected] of [
    ['2027-01-01T14:20:00Z', 'What is two plus two? Use a digit.', '4'],
    ['2027-01-01T14:27:00Z', 'How many minutes passed between my two messages? Use a digit.', '7'],
  ]) {
    messages.push({ role: 'user', timestamp, content });
    const result = await executeNeuron({
      neuronId: 'test', userPrompt: '{{state.data.messages}}', outputField: 'data.out', messageTimes: { enabled: true },
    }, state);
    expect(result['data.out']).toContain(expected);
    expect(result['data.out']).not.toMatch(/\[\w{3}, [^\]]*\d:\d\d[^\]]*\]/);
    messages.push({ role: 'assistant', content: result['data.out'] });
  }
});
