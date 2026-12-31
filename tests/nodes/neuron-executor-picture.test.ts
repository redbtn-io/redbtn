/** A message with a picture reaches the model on the plain (no tools) path. */
import { describe, expect, it, vi } from 'vitest';
import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor';

const PICTURE = 'data:image/png;base64,iVBORw0KGgo=';

describe('neuronExecutor: a message with a picture', () => {
  for (const stream of [true, false]) {
    it(`sends picture and text to the model (stream: ${stream})`, async () => {
      const calls: any[][] = [];
      const state: any = {
        neuronRegistry: {
          getConfig: vi.fn(async () => ({ provider: 'google', model: 'test-model' })),
          getModel: vi.fn(async () => ({ bindTools: vi.fn() })),
          callNeuron: vi.fn(async (_id: any, _user: any, messages: any[]) => {
            calls.push(messages);
            return (async function* () { yield { content: 'red' }; })();
          }),
        },
        data: { runId: 'run_picture_test', input: { attachments: [{ kind: 'image', mimeType: 'image/png', url: PICTURE }] } },
        parameters: {},
      };

      await executeNeuron({
        neuronId: 'test-neuron', systemPrompt: 'You are an assistant.', userPrompt: 'Which colour is this?',
        outputField: 'data.out', stream,
      } as any, state);

      expect(calls).toHaveLength(1);
      const parts = calls[0][calls[0].length - 1].content;
      expect(parts).toEqual([
        { type: 'image_url', image_url: { url: PICTURE } },
        { type: 'text', text: 'Which colour is this?' },
      ]);
    });
  }
});
