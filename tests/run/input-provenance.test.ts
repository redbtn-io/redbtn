import { useRun } from '../setup/run';
useRun('owner');

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { enrichInput, SecretsDelegationError } from '../../src/lib/run/enrich-input';
import { executeGraph } from '../../src/lib/nodes/universal/executors/graphExecutor';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('@redbtn/redsecrets', () => ({ repository: { resolve } }));
const getValue = vi.fn();
const models = mongoose.models as any;
const original = { db: mongoose.connection.db, ...models };
const base = { runId: 'r', userId: 'owner', trigger: { type: 'chat' as const }, input: {} };
const secret = '{{secret:KEY}}';
const ref = '{{state:ns.key}}';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resolve.mockReset().mockResolvedValue({ KEY: 'value' });
  getValue.mockReset().mockResolvedValue({ count: 3 });
  models.GlobalStateNamespace = { getValue };
  (mongoose.connection as any).db = { collection: () => ({
    findOne: async () => ({ inputSchema: [{ key: 'schema', default: ref }] }),
  }) };
});

afterEach(() => {
  vi.restoreAllMocks();
  (mongoose.connection as any).db = original.db;
  for (const key of ['GlobalStateNamespace', 'Automation', 'Conversation']) {
    if (original[key]) models[key] = original[key];
    else delete models[key];
  }
});

describe('stored and runtime run inputs', () => {
  it.each(['chat', 'webhook', 'cron', 'subgraph'] as const)('keeps %s runtime text literal without lookups', async type => {
    const input = {
      message: secret, task: 'before ' + ref, body: ref, title: secret, formField: ref,
      event: { value: secret }, storedInput: { message: secret }, _modelDrivenArgs: true,
      connectionId: 'c', environmentId: 'e', fileId: 'f', libraryId: 'l',
      expression: '{{state.data.input.key}}',
    };
    const result = await enrichInput({ ...base, trigger: { type }, input: {
      ...input, _configOverrides: { step: { prompt: 'override' } }, _secrets: {}, _state: {},
    } });
    expect(result.input).toEqual({ ...input, _trigger: { type } });
    expect(resolve).not.toHaveBeenCalled();
    expect(getValue).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('storedInput'));
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('KEY');
  });

  it('resolves only original stored text and preserves exact types and inline values', async () => {
    const storedInput = { key: secret, item: ref, text: 'count ' + ref, nested: { item: ref }, timeout: 25 };
    const result = await enrichInput({ ...base, storedInput, input: { message: secret, copy: ref } });
    expect(result.input).toMatchObject({ key: 'value', item: { count: 3 }, text: 'count {"count":3}',
      nested: { item: ref }, message: secret, copy: ref, _secrets: { KEY: 'value' }, _state: { 'ns.key': { count: 3 } } });
    expect(getValue).toHaveBeenCalledExactlyOnceWith('owner', 'ns', 'key');
    expect(storedInput.key).toBe(secret);
    expect(result.timeoutMs).toBe(25);
  });

  it('does not reinterpret results of either lookup', async () => {
    resolve.mockResolvedValue({ KEY: '{{state:other.key}}' });
    getValue.mockResolvedValue(secret);
    const result = await enrichInput({ ...base, storedInput: { a: secret, b: ref } });
    expect(result.input).toMatchObject({ a: '{{state:other.key}}', b: secret });
    expect(getValue).toHaveBeenCalledTimes(1);
  });

  it('skips shadowed defaults even if values coincide, and keeps declared secrets and owner mappings', async () => {
    models.Automation = { findOne: () => ({ lean: async () => ({
      automationId: 'a', userId: 'owner', graphId: 'g', secretNames: ['KEY'],
      inputMapping: { title: secret, item: ref, a: '{{secret:OTHER}}' }, configOverrides: { node: { max: 1 } },
    }) }) };
    const result = await enrichInput({ ...base, automationId: 'a', storedInput: { a: 'custom', task: ref },
      input: { title: secret, task: ref, _configOverrides: { node: { max: 9 } } } });
    expect(result.input).toMatchObject({ title: secret, task: ref, a: 'custom', item: { count: 3 },
      _configOverrides: { node: { max: 1 } }, _secrets: { KEY: 'value' } });
    expect(resolve.mock.calls[0][1]).toMatchObject({ names: ['KEY'], scopeId: 'a', userId: 'owner' });
    expect(result.graphId).toBe('g');
  });

  it('never looks up shadowed names or promotes a conversation or schema default to owner text', async () => {
    models.Conversation = { findById: () => ({ lean: async () => ({
      userId: 'other', graphInputs: { chat: secret, _configOverrides: { node: {} } }, configOverrides: { n: {} },
    }) }) };
    const result = await enrichInput({ ...base, graphId: 'graph', conversationId: '1234567890abcdef12345678',
      storedInput: { task: secret, key: ref }, input: { task: secret, key: null } });
    expect(result.input).toEqual({ chat: secret, schema: ref, task: secret, key: null, _trigger: base.trigger });
    expect(resolve).not.toHaveBeenCalled();
    expect(getValue).not.toHaveBeenCalled();
  });

  it('uses the explicitly stored agent settings and keeps the message literal', async () => {
    const storedInput = { task: secret, _configOverrides: { n: { prompt: 'owner setting' } } };
    const { input } = await enrichInput({ ...base, storedInput,
      input: { message: secret, _configOverrides: { n: { prompt: 'runtime' } } } });
    expect(input).toMatchObject({ task: 'value', message: secret, _configOverrides: storedInput._configOverrides });
  });

  it('does not use mappings or declared names from another automation owner', async () => {
    models.Automation = { findOne: () => ({ lean: async () => ({
      automationId: 'a', userId: 'other', inputMapping: { title: secret }, secretNames: ['KEY'],
    }) }) };
    await expect(enrichInput({ ...base, automationId: 'a' })).rejects.toThrow(/execution identity/);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('uses only the verified organization for a stored automation mapping', async () => {
    models.Automation = { findOne: () => ({ lean: async () => ({
      automationId: 'a', ownerKind: 'org', orgId: 'org1', userId: 'creator', inputMapping: { key: secret },
    }) }) };
    const options = { ...base, automationId: 'a', input: { message: secret } };
    await expect(enrichInput({ ...options, secretsOrgId: 'other' })).rejects.toThrow(/execution identity/);
    expect(resolve).not.toHaveBeenCalled();
    const { input } = await enrichInput({ ...options, secretsOrgId: 'org1' });
    expect(input).toMatchObject({ key: 'value', message: secret });
    expect(resolve.mock.calls.map(([, args]) => args)).toMatchObject([
      { scope: 'org', scopeId: 'org1', userId: 'org:org1', scopedOnly: true },
      { scope: 'automation', scopeId: 'a', userId: 'org:org1', scopedOnly: true },
    ]);
  });

  it('preserves delegated fail-closed resolution for configured names only', async () => {
    resolve.mockResolvedValue({});
    const options = { ...base, secretsIdentityUserId: 'caller', input: { message: secret } };
    await expect(enrichInput(options)).resolves.toMatchObject({ secretsInjected: 0 });
    await expect(enrichInput({ ...options, storedInput: { key: secret } })).rejects.toBeInstanceOf(SecretsDelegationError);
    expect(resolve.mock.calls[0][1]).toMatchObject({ scopeId: 'caller', userId: 'caller' });
  });

  it('retains graph configuration and the requested secret subset across a child call', async () => {
    const invoke = vi.fn(async (s: any) => s);
    const input = { _secrets: { KEY: 'value', SECOND: 'second' }, message: 'parent' };
    const state = { data: { userId: 'owner', input }, _graphRegistry: { getGraph: async () => ({ graph: { invoke } }) } };
    const configOverrides = { n: { x: 3 } };
    await executeGraph({ graphId: 'g', outputField: 'out', secretNames: ['KEY'], configOverrides }, state,
      { input: { message: secret, _configOverrides: { n: { x: 4 } }, _secrets: {} } });
    const child = invoke.mock.calls[0][0].data.input;
    expect(child._secrets).toEqual({ KEY: 'value' });
    expect(child._configOverrides).toEqual(configOverrides);
    expect(child.message).toBe(secret);
    expect(input).toEqual({ _secrets: { KEY: 'value', SECOND: 'second' }, message: 'parent' });
  });
});
