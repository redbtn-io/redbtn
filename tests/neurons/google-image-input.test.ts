import { afterEach, describe, expect, it, vi } from 'vitest';
import { HumanMessage } from '@langchain/core/messages';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';
import type { NeuronConfig } from '../../src/lib/types/neuron';

const image = 'data:image/png;base64,iVBORw0KGgo=';

async function send(model: string, capabilities?: NeuronConfig['capabilities']) {
  const fetch = vi.fn(async (..._args: any[]) => new Response(JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
  }), { headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetch);
  const chat = NeuronRegistry.prototype.createModel.call({}, {
    id: 'n', provider: 'google', endpoint: '', model, apiKey: 'k', maxTokens: 16, capabilities,
  } as unknown as NeuronConfig);
  await chat.invoke([new HumanMessage({
    content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: image } }],
  })]);
  return JSON.stringify(JSON.parse(String(fetch.mock.calls[0][1].body)).contents);
}

describe('images to Google models', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends an image to a model whose name the SDK does not know', async () => {
    expect(await send('gemini-helium')).toContain('iVBORw0KGgo=');
  });

  it('still sends an image to a model the SDK knows', async () => {
    expect(await send('gemini-2.5-flash')).toContain('iVBORw0KGgo=');
  });

  it('follows the neuron when it says the model takes no images', async () => {
    await expect(send('gemini-helium', { vision: false })).rejects.toThrow('does not support images');
  });
});
