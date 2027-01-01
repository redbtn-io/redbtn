// Node 24. Pass a trusted, already built baseline dist directory.
import path from 'node:path';
import assert from 'node:assert/strict';
import { DIST, graph, loadEngine, set } from '../tests/run/_real-run.ts';

const log = console.log;
console.log = console.warn = () => {};
const chat = graph('chat', [
  [set('data.prompt', '{{state.data.input.message || "hello"}}')],
  [{ type: 'neuron', config: { neuronId: 'chat', userPrompt: '{{state.data.prompt}}',
    outputField: 'data.response', tools: ['now'], toolStrategy: 'native' } }],
  [set('response', '{{state.data.response.trim()}}')],
]);

for (const dist of [path.resolve(process.argv[2]), DIST]) {
  const engine = loadEngine(dist);
  engine.load('lib/accounts/account-doc.js').loadAccountDoc = async () => ({});
  let calls = 0;
  const neuronRegistry = {
    getModel: async () => ({ bindTools: () => ({}) }),
    getConfig: async () => ({ model: 'chat', provider: 'openai' }),
    callNeuron: async () => {
      calls++;
      return { content: 'hello there', tool_calls: [] };
    },
  };
  async function batch(n) {
    const start = performance.now();
    const before = calls;
    const times = await Promise.all(Array.from({ length: n }, async () => {
      const result = await engine.run([chat], {}, { message: 'hi' }, { neuronRegistry });
      assert.equal(result.status, 'completed');
      assert.equal(result.content, 'hello there');
      return performance.now() - start;
    }));
    assert.equal(calls - before, n);
    return times.sort((a, b) => a - b);
  }
  await batch(1);
  const serial = [];
  for (let i = 0; i < 9; i++) serial.push(...await batch(1));
  const concurrent = await batch(50);
  log(dist, 'ms serial median / concurrent p50 p95 last',
    ...[serial.sort((a,b) => a-b)[4], concurrent[24], concurrent[47], concurrent[49]].map(n => n.toFixed(1)));
}
