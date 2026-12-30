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
const base = { runId: 'r', userId: 'owner', trigger: { type: 'chat' as const }, runtimeInput: {} };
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
    const result = await enrichInput({ ...base, trigger: { type }, runtimeInput: {
      ...input, _configOverrides: { step: { prompt: 'override' } }, _secrets: {}, _state: {},
    } });
    expect(result.input).toEqual({ ...input, _trigger: { type } });
    expect(resolve).not.toHaveBeenCalled();
    expect(getValue).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('storedInput'));
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('KEY');
  });

  it('logs each old source once without logging its payload or logging split jobs', async () => {
    for (const platform of ['test-form', 'test-form', 'test-event']) {
      const trigger = { type: 'webhook' as const, source: { platform } };
      await enrichInput({ ...base, trigger, runtimeInput: {} });
      await enrichInput({ ...base, trigger, input: { message: 'private' }, runtimeInput: undefined });
    }
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ['[run] Legacy merged input from', 'graph/webhook/test-form'],
      ['[run] Legacy merged input from', 'graph/webhook/test-event'],
    ]);
  });

  it('ignores the merged copy during the transition and accepts old merged jobs', async () => {
    const job = { ...base, input: { task: secret, text: 'merged', _configOverrides: { n: {} } },
      storedInput: { task: secret }, runtimeInput: { text: ref } };
    expect((await enrichInput(job)).input).toMatchObject({ task: 'value', text: ref });
    resolve.mockClear();
    expect((await enrichInput({ ...job, runtimeInput: undefined })).input).toMatchObject({
      task: 'value', text: 'merged', _configOverrides: { n: {} },
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(getValue).not.toHaveBeenCalled();
  });

  it.each([true, false])('expands owner and system graph defaults outside chat (system=%s)', async system => {
    const id = new mongoose.Types.ObjectId();
    (mongoose.connection as any).db = { collection: () => ({
      findOne: async () => ({ userId: system ? '000000000000000000000001' : id,
        inputSchema: [{ key: 'schema', default: ref }, { key: 'literal', default: secret }] }),
    }) };
    const { input } = await enrichInput({ ...base, graphId: 'g', userId: String(id), runtimeInput: { literal: secret } });
    expect(input).toMatchObject({ schema: '{"count":3}', literal: secret });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses invalid references and missing secrets but expands missing state as empty', async () => {
    await expect(enrichInput({ ...base, storedInput: { key: 'prefix ' + secret } })).rejects.toThrow(/invalid reference/);
    getValue.mockResolvedValue(undefined);
    expect((await enrichInput({ ...base, storedInput: { key: ref, inline: 'a' + ref + 'b' } })).input)
      .toMatchObject({ key: '', inline: 'ab' });
    resolve.mockResolvedValue({});
    await expect(enrichInput({ ...base, storedInput: { key: secret } })).rejects.toThrow(/secret.*unavailable/);
  });

  it('resolves state placeholders as text while leaving the state map typed', async () => {
    getValue.mockResolvedValue(73);
    const { input } = await enrichInput({ ...base, storedInput: { result: ref } });
    expect(input).toMatchObject({ result: '73', _state: { 'ns.key': 73 } });
  });

  it('accepts an ObjectId automation owner and uses the org principal without a separate org option', async () => {
    const id = new mongoose.Types.ObjectId();
    const doc = { automationId: 'a', userId: id, inputMapping: { title: secret } };
    models.Automation = { findOne: () => ({ lean: async () => doc }) };
    expect((await enrichInput({ ...base, userId: String(id), automationId: 'a' })).input.title).toBe('value');
    expect(resolve.mock.calls[0][1].userId).toBe(String(id));
    Object.assign(doc, { ownerKind: 'org', orgId: id });
    resolve.mockClear();
    expect((await enrichInput({ ...base, userId: 'org:' + id, automationId: 'a' })).input.title).toBe('value');
    expect(resolve.mock.calls[0][1]).toMatchObject({ userId: 'org:' + id, scope: 'org' });
  });

  it('preserves mapped lists and parent node settings on whole-input mapping', async () => {
    const invoke = vi.fn(async (s: any) => s);
    const input = { _configOverrides: { node: { model: 'saved' } }, items: [1, 2] };
    const state = { data: { input }, _graphRegistry: { getGraph: async () => ({ graph: { invoke } }) } };
    for (const field of ['input.items', 'input']) {
      await executeGraph({ graphId: 'g', outputField: 'out', inputMapping: { input: 'state.data.' + field } }, state);
    }
    expect(invoke.mock.calls[0][0].data.input).toEqual([1, 2]);
    expect(invoke.mock.calls[1][0].data.input._configOverrides).toEqual(input._configOverrides);
    expect(input).not.toHaveProperty('_trigger');
  });

  it('resolves only original stored text and preserves exact text and inline values', async () => {
    const storedInput = { key: secret, item: ref, text: 'count ' + ref, nested: { item: ref }, timeout: 25 };
    const result = await enrichInput({ ...base, storedInput, runtimeInput: { message: secret, copy: ref } });
    expect(result.input).toMatchObject({ key: 'value', item: '{"count":3}', text: 'count {"count":3}',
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
      runtimeInput: { title: secret, task: ref, _configOverrides: { node: { max: 9 } } } });
    expect(result.input).toMatchObject({ title: secret, task: ref, a: 'custom', item: '{"count":3}',
      _configOverrides: { node: { max: 1 } }, _secrets: { KEY: 'value' } });
    expect(resolve.mock.calls[0][1]).toMatchObject({ names: ['KEY'], scopeId: 'a', userId: 'owner' });
    expect(result.graphId).toBe('g');
  });

  it('never looks up shadowed names or promotes a conversation or schema default to owner text', async () => {
    models.Conversation = { findById: () => ({ lean: async () => ({
      userId: 'other', graphInputs: { chat: secret, _configOverrides: { node: {} } }, configOverrides: { n: {} },
    }) }) };
    const result = await enrichInput({ ...base, graphId: 'graph', conversationId: '1234567890abcdef12345678',
      storedInput: { task: secret, key: ref }, runtimeInput: { task: secret, key: null } });
    expect(result.input).toEqual({ schema: ref, task: secret, key: null, _trigger: base.trigger });
    expect(resolve).not.toHaveBeenCalled();
    expect(getValue).not.toHaveBeenCalled();
  });

  it('requires field provenance even in a chat owned by this user', async () => {
    const id = new mongoose.Types.ObjectId();
    models.Conversation = { findById: () => ({ lean: async () => ({
      userId: id, graphInputs: { prompt: secret, name: ref }, configOverrides: { model: { temperature: 0.6 } },
    }) }) };
    const job = { ...base, userId: String(id), conversationId: String(id) };
    expect((await enrichInput({ ...job, storedInput: { prompt: secret } })).input.name).toBe(ref);
    const result = await enrichInput({ ...job, storedInput: { prompt: secret, name: 'saved' } });
    expect(result.input).toMatchObject({ prompt: 'value', name: 'saved', _configOverrides: { model: { temperature: 0.6 } } });
    expect(getValue).not.toHaveBeenCalled();
  });

  it('uses the explicitly stored agent settings and keeps the message literal', async () => {
    const storedInput = { task: secret, _configOverrides: { n: { prompt: 'owner setting' } } };
    const { input } = await enrichInput({ ...base, storedInput,
      runtimeInput: { message: secret, _configOverrides: { n: { prompt: 'runtime' } } } });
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
    const options = { ...base, automationId: 'a', runtimeInput: { message: secret } };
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
    const options = { ...base, secretsIdentityUserId: 'caller', runtimeInput: { message: secret } };
    await expect(enrichInput(options)).resolves.toMatchObject({ secretsInjected: 0 });
    await expect(enrichInput({ ...options, storedInput: { key: secret } })).rejects.toBeInstanceOf(SecretsDelegationError);
    expect(resolve.mock.calls[0][1]).toMatchObject({ scopeId: 'caller', userId: 'caller' });
  });

  it('runtime values cannot clear the model flag', async () => {
    const { input } = await enrichInput({ ...base, storedInput: { _modelDrivenArgs: true },
      runtimeInput: { _modelDrivenArgs: false } });
    expect(input._modelDrivenArgs).toBe(true);
  });

  it.each([
    ['other', undefined, undefined], ['other', [], undefined],
    ['owner', [], undefined], ['owner', undefined, { KEY: 'value' }],
  ] as const)('selects child secrets for %s with list %j', async (userId, secretNames, expected) => {
    const invoke = vi.fn(async (s: any) => s);
    const input = { _secrets: { KEY: 'value' }, _state: { k: 1 }, _automation: { automationId: 'a' } };
    const state = { data: { input }, _graphRegistry: { getGraph: async () => ({ config: { userId }, graph: { invoke } }) } };
    await executeGraph({ graphId: 'g', outputField: 'out', inputMapping: { input: 'state.data.input' },
      secretNames: secretNames && [...secretNames] }, state);
    const child = invoke.mock.calls[0][0].data.input;
    expect(child._secrets).toEqual(expected);
    expect(child._state).toEqual(input._state);
    expect(child._automation).toEqual(input._automation);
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
