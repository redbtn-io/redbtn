/** The platform's own provider keys go to the provider, never to an address a neuron names. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NeuronRegistry } from '../../src/lib/neurons/NeuronRegistry';

const PLATFORM = 'platform-key-must-stay-home';
const ENV = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENCODE_ZEN_API_KEY'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let server: Server;
let address = '';
let seen: string[] = [];

beforeAll(async () => {
  for (const k of ENV) process.env[k] = PLATFORM;
  server = createServer((req, res) => {
    seen.push(JSON.stringify(req.headers));
    res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"no"}}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => {
  for (const k of ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  server.close();
});

const create = (config: Record<string, unknown>): any =>
  Object.create(NeuronRegistry.prototype).createModel({ id: 'n', name: 'n', model: 'm', maxTokens: 16, ...config });

describe('platform keys', () => {
  it.each(['openai', 'anthropic', 'zen'])('%s: another address never receives the platform key', async (provider) => {
    seen = [];
    const model = create({ provider, endpoint: address });
    model.caller && (model.caller.maxRetries = 0);
    await expect(model.invoke('hi')).rejects.toBeTruthy();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join()).not.toContain(PLATFORM);
  });

  it("sends the neuron's own key to its own address", async () => {
    seen = [];
    await expect(create({ provider: 'openai', endpoint: address, apiKey: 'own-key' }).invoke('hi')).rejects.toBeTruthy();
    expect(seen.join()).toContain('own-key');
    expect(seen.join()).not.toContain(PLATFORM);
  });

  it.each([
    ['openai', undefined], ['openai', 'https://api.openai.com/v1'],
    ['anthropic', undefined], ['anthropic', 'https://api.anthropic.com'],
  ])('%s at %s still uses the platform key', (provider, endpoint) => {
    const model = create({ provider, endpoint });
    expect(JSON.stringify([model.apiKey, model.anthropicApiKey, model.openAIApiKey, model.clientConfig?.apiKey])).toContain(PLATFORM);
  });

  it.each([
    'http://api.openai.com/v1', 'https://api.openai.com.evil.example/v1', 'https://api.openai.com@evil.example/v1',
    'https://api.openai.com:8443/v1', 'https://evil.example/api.openai.com', 'not an address',
  ])('does not take %s for the provider', (endpoint) => {
    const model = create({ provider: 'openai', endpoint });
    expect(JSON.stringify([model.apiKey, model.openAIApiKey, model.clientConfig?.apiKey])).not.toContain(PLATFORM);
  });
});
