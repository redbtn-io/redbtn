import { afterEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { withRunPublisher } from '../../src/lib/run/identity';
import { executeStep } from '../../src/lib/nodes/universal/stepExecutor';
import { executeGraph } from '../../src/lib/nodes/universal/executors/graphExecutor';
import { universalNode } from '../../src/lib/nodes/universal/universalNode';
import runCommand from '../../src/lib/tools/native/run-command';
import viewImage from '../../src/lib/tools/native/view-image';
import saveFile from '../../src/lib/tools/native/save-file-to-library';
import pushMessage from '../../src/lib/tools/native/push-message';
import pushEvent from '../../src/lib/tools/native/push-stream-event';
import startStream from '../../src/lib/tools/native/start-stream-session';
import endSession from '../../src/lib/tools/native/end-stream-session';
import getRun from '../../src/lib/tools/native/get-run';
import { getGlobalValue, setGlobalValue, GlobalStateClient } from '../../src/lib/globalState/client';

const { publish, environment } = vi.hoisted(() => ({ publish: vi.fn(), environment: vi.fn() }));
vi.mock('ioredis', () => ({ default: class { async quit() {} } }));
vi.mock('../../src/lib/conversation', () => ({ createConversationPublisher: () => ({ pushMessage: publish }) }));
vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async original => {
  const real: any = await original();
  return { ...real, loadAndResolveEnvironment: (id: string, user: string) => {
    environment(id, user);
    return real.loadAndResolveEnvironment(id, user, {
      findEnvironment: async () => ({ environmentId: id, userId: 'other', kind: 'desktop-agent' }),
    });
  } };
});

const originalDb = mongoose.connection.db;
afterEach(() => {
  mongoose.connection.db = originalDb;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const owner = { user: 'owner', id: 'run_owner' };
const data = { userId: 'other', callerUserId: 'other', runId: 'run_other', token: 'foreign',
  identity: { userId: 'other' }, environmentId: 'env_other', sessionId: 'session_other', streamId: 'stream_other' };
const context: any = { publisher: null, runId: null, state: { data, sessionId: data.sessionId } };

it.each([
  { workspaceId: 'ws_other' },
  { workspaceId: 'ws_other', environmentId: 'env_other' },
  { ws: { workspaceId: 'ws_other', environmentId: 'env_other' } },
  { workspaceCheckout: { workspaceId: 'ws_other', environmentId: 'env_other' } },
])('refuses another actor’s workspace before calling a model (%j)', async binding => {
  const callNeuron = vi.fn();
  const state = {
    data: { userId: 'other', runId: 'run_other', ...binding },
    workspaceRepository: { getWorkspace: async () => ({ userId: 'other', workspaceId: 'ws_other',
      activeCheckouts: [{ runId: owner.id, environmentId: 'env_other', leaseExpiresAt: Date.now() + 60000 }] }) },
    neuronRegistry: { callNeuron },
  };
  await expect(withRunPublisher(owner, () => executeStep({ type: 'neuron', config: {
    neuronId: 'model', userPrompt: 'hello', outputField: 'data.response',
  } }, state))).rejects.toThrow(/not found/i);
  expect(callNeuron).not.toHaveBeenCalled();
});

it('keeps the workspace selected by an earlier node and fails before model execution if it is missing', async () => {
  const callNeuron = vi.fn();
  const getWorkspace = vi.fn(async () => null);
  const selected = await universalNode({ data: {}, nodeConfig: { steps: [
    { type: 'transform', config: { operation: 'set', outputField: 'data.workspaceId', value: 'missing' } },
  ] } });
  expect(selected.data.workspaceId).toBe('missing');
  const result = await withRunPublisher(owner, () => universalNode({ ...selected,
    workspaceRepository: { getWorkspace }, neuronRegistry: { callNeuron }, nodeConfig: { steps: [
      { type: 'neuron', config: { neuronId: 'model', userPrompt: 'hello', outputField: 'data.answer' } },
    ] },
  }));
  expect(result.data.error).toMatch(/missing.*not found/i);
  expect(getWorkspace).toHaveBeenCalledWith('missing');
  expect(callNeuron).not.toHaveBeenCalled();
});

it('passes mapped application values to a child and looks up the graph as the owner', async () => {
  const invoke = vi.fn(async () => ({ data: { ok: true } }));
  const getGraph = vi.fn(async () => ({ graph: { invoke } }));
  const fields = { ...data, workspaceId: 'ws_other', ws: {}, workspaceCheckout: {} };
  await withRunPublisher(owner, () => executeGraph({ graphId: 'child', outputField: 'data.child',
    inputMapping: Object.fromEntries(Object.keys(fields).map(key => [key, 'state.data.' + key])),
  }, { data: fields, _graphRegistry: { getGraph } }));
  expect(getGraph).toHaveBeenCalledWith('child', 'owner');
  expect(invoke.mock.calls[0][0].data).toMatchObject(fields);
});

it.each([
  ['run_command', runCommand, { command: 'pwd' }],
  ['view_image', viewImage, { path: '/workspace/photo.png' }],
  ['save_file_to_library', saveFile, { path: '/workspace/file', libraryId: 'lib' }],
] as const)('denies a private environment selected in state for %s', async (_, tool, args) => {
  const result = await withRunPublisher({ ...owner, connectionIdentityUserId: 'actor' }, () => tool.handler(args, context));
  expect(environment).toHaveBeenCalledWith('env_other', 'actor');
  expect(result.isError).toBe(true);
});

it.each([
  ['run', getRun, { runId: data.runId }],
  ['stream', startStream, { streamId: data.streamId }],
  ['session', endSession, { sessionId: data.sessionId }],
  ['session event', pushEvent, {}],
] as const)('propagates a foreign %s refusal with the frozen principal', async (_, tool, args) => {
  const fetch = vi.fn(async (_url, init) => new Response('', { status: init.headers['X-User-Id'] === 'owner' ? 403 : 200 }));
  vi.stubGlobal('fetch', fetch);
  const result = await withRunPublisher(owner, () => tool.handler(args, context));
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ 'X-User-Id': 'owner' });
  expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  expect(result.isError).toBe(true);
});

it('allows a named writable chat without a current chat, and denies viewers and strangers', async () => {
  const findOne = vi.fn().mockResolvedValueOnce({ userId: 'other' })
    .mockResolvedValueOnce({ participants: [{ userId: 'owner', role: 'viewer' }] })
    .mockResolvedValueOnce({ participants: [{ userId: 'owner', role: 'member' }] });
  mongoose.connection.db = { collection: () => ({ findOne }) } as any;
  const send = () => withRunPublisher(owner, () => pushMessage.handler({ conversationId: 'chat_target', content: 'hello' }, context));
  expect((await send()).isError).toBe(true);
  expect((await send()).isError).toBe(true);
  expect(publish).not.toHaveBeenCalled();
  expect((await send()).isError).toBeFalsy();
  expect(publish).toHaveBeenCalledOnce();
});

it('uses a standalone login token alone and rejects unauthenticated global state helpers', async () => {
  const fetch = vi.fn(async () => Response.json({ value: 42 }));
  vi.stubGlobal('fetch', fetch);
  await expect(getGlobalValue('ns', 'k')).rejects.toThrow(/userId or an authToken/);
  await expect(setGlobalValue('ns', 'k', 1)).rejects.toThrow(/userId or an authToken/);
  expect(fetch).not.toHaveBeenCalled();
  const client = new GlobalStateClient({ authToken: 'login', internalKey: 'internal' });
  expect(await client.getValue('ns', 'k')).toBe(42);
  expect(await client.setValue('ns', 'k', 2)).toBe(true);
  for (const [, init] of fetch.mock.calls) {
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer login' });
  }
});

it('does not report inherited loop infrastructure as a step write', async () => {
  const warn = vi.spyOn(console, 'warn');
  const result = await executeStep({ type: 'loop', config: { maxIterations: 1, exitCondition: 'true', steps: [
    { type: 'transform', config: { operation: 'set', outputField: 'data.token', value: 'ok' } },
  ] } }, { data: { ...data, _subgraph: {}, input: { _secrets: {} } }, _abortController: new AbortController() });
  expect(result['data.token']).toBe('ok');
  expect(warn.mock.calls.flat().join(' ')).not.toMatch(/reserved/);
});
