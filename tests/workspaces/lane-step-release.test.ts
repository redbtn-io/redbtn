import { afterEach, describe, it, expect, vi } from 'vitest';

// The neuron step tells its workspace release whether the lane ended normally.
// Only an abnormal end (failure, cancel, stuck) may rescue; a normal end never
// pushes anything by itself. A check-in keeps the step's prompt untouched.
const h = vi.hoisted(() => ({
  release: vi.fn(async (_opts?: { rescue?: boolean }) => {}),
  acquire: vi.fn(),
  step: vi.fn(),
  endJobs: vi.fn(async (_lane: unknown, _run: unknown, _released: boolean) => {}),
}));

function session() {
  return {
    environmentId: 'env_lane',
    rescue: [] as unknown[],
    acquired: {
      workspace: { workspaceId: 'ws_lane', config: {} },
      checkout: { checkoutId: 'chk_lane', runId: 'run-lane', mode: 'branch' },
      environmentId: 'env_lane', nodeId: '10.0.0.5', containerName: 'c', volumeName: 'v', installId: 'i', acquiredInMs: 1,
    },
    release: h.release,
    startRenewing: vi.fn(),
    stopRenewing: vi.fn(),
  };
}

vi.mock('../../src/lib/workspaces/WorkspaceLifecycle.js', async (orig) => {
  const m: any = await orig();
  return { ...m, acquireWorkspace: (...args: unknown[]) => h.acquire(...args) };
});

vi.mock('../../src/lib/nodes/universal/executors/claudeCodeExecutor.js', async (orig) => {
  const m: any = await orig();
  return { ...m, runClaudeCodeStep: (opts: any) => h.step(opts) };
});

vi.mock('../../src/lib/run/background-jobs', async (orig) => ({ ...(await orig() as object), endLaneJobs: h.endJobs }));

import { executeNeuron } from '../../src/lib/nodes/universal/executors/neuronExecutor.js';
import { inOwnContainer, Lane, LANE_IDLE_MS } from '../../src/lib/run/lane';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';

function state(runId: string) {
  return {
    runId,
    userId: 'user-lane',
    _abortController: new AbortController(),
    neuronRegistry: {
      getConfig: vi.fn(async (id: string) => ({ id, neuronId: id, provider: 'claude-code', model: 'claude-code' })),
      getModel: vi.fn(async () => ({})),
      callNeuron: vi.fn(),
    },
    data: { workspaceId: 'ws_lane' },
    parameters: {},
    workspaceDb: {
      collection: () => ({
        findOne: async () => ({ workspaceId: 'ws_lane', userId: 'user-lane', activeCheckouts: [], config: {} }),
      }),
    },
  } as any;
}
const config = () => ({ neuronId: 'cli', outputField: 'data.result', userPrompt: '{{state.data.task}}' }) as any;

describe('lane step release', () => {
  afterEach(() => {
    h.release.mockClear();
    h.acquire.mockReset();
    h.step.mockReset();
    vi.useRealTimers();
  });

  it('a lane that ended normally releases without a rescue', async () => {
    const lane = new Lane('run-normal');
    h.acquire.mockResolvedValue(session());
    h.step.mockResolvedValue({ 'data.result': 'done' });
    await executeNeuron(config(), state('run-normal'));
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release.mock.calls[0][0]).toMatchObject({ rescue: false });
    lane.close();
  });

  it('a failed lane step asks for a rescue', async () => {
    const lane = new Lane('run-failed');
    h.acquire.mockResolvedValue(session());
    h.step.mockRejectedValue(new Error('model failed'));
    await expect(executeNeuron(config(), state('run-failed'))).rejects.toThrow(/model failed/);
    expect(h.release.mock.calls[0][0]).toMatchObject({ rescue: true });
    lane.close();
  });

  it('a cancelled lane asks for a rescue even when the step returns', async () => {
    const lane = new Lane('run-cancel');
    const s = state('run-cancel');
    h.acquire.mockResolvedValue(session());
    h.step.mockImplementation(async () => {
      s._abortController.abort();
      return { 'data.result': 'partial' };
    });
    await executeNeuron(config(), s).catch(() => {});
    expect(h.release.mock.calls[0][0]).toMatchObject({ rescue: true });
    lane.close();
  });

  it.each([['done', false], ['failed', true]])('what is left of its commands ends before the workspace is released (%s)', async (how, rescue) => {
    const runId = `run-left-${how}`;
    const lane = new Lane(runId);
    const run = runControlRegistry.register(runId, 'worker');
    h.acquire.mockResolvedValue(session());
    if (rescue) h.step.mockRejectedValue(new Error('model failed'));
    else h.step.mockResolvedValue({ 'data.result': 'done' });
    h.endJobs.mockClear();
    h.endJobs.mockImplementationOnce(async () => {
      await new Promise(r => setTimeout(r, 50));
      expect(h.release).not.toHaveBeenCalled();
    });
    await executeNeuron(config(), state(runId)).catch(() => {});
    expect(h.endJobs.mock.calls).toEqual([[lane, run, true]]);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release.mock.calls[0][0]).toMatchObject({ rescue });
    runControlRegistry.unregister(runId);
    lane.close();
  });

  it('its own container is the one it has checked out, until that is released', async () => {
    const lane = new Lane('run-own');
    expect(inOwnContainer('run-own', 'env_lane')).toBe(false);
    h.acquire.mockResolvedValue(session());
    const seen: boolean[] = [];
    const look = () => seen.push(inOwnContainer('run-own', 'env_lane'), inOwnContainer('run-own', 'env_other'), inOwnContainer('run-other', 'env_lane'));
    h.step.mockImplementation(async () => { look(); return { 'data.result': 'done' }; });
    h.endJobs.mockImplementationOnce(async () => { look(); });
    await executeNeuron(config(), state('run-own'));
    expect(seen).toEqual([true, false, false, true, false, false]);
    expect(inOwnContainer('run-own', 'env_lane')).toBe(false);

    // Checked out by an earlier step of the same run, or before its engine was restarted.
    const held = state('run-own');
    const checkout = { checkoutId: 'chk', runId: 'run-own', environmentId: 'env_held', leaseExpiresAt: new Date(Date.now() + 60_000) };
    const workspace = { workspaceId: 'ws_lane', userId: 'user-lane', config: {} };
    held.workspaceDb = { collection: () => ({ findOne: async () => ({ ...workspace, activeCheckouts: [checkout] }) }) };
    h.step.mockImplementation(async () => { seen.push(inOwnContainer('run-own', 'env_held')); return { 'data.result': 'done' }; });
    await executeNeuron(config(), held);
    expect(seen.at(-1)).toBe(true);
    // An environment that was only named is somebody else's.
    const named = state('run-own');
    named.data = { environmentId: 'env_named' };
    h.step.mockImplementation(async () => { seen.push(inOwnContainer('run-own', 'env_named')); return { 'data.result': 'done' }; });
    await executeNeuron(config(), named);
    expect(seen.at(-1)).toBe(false);
    lane.close();
  });

  it('an ordinary run never rescues', async () => {
    h.acquire.mockResolvedValue(session());
    h.step.mockResolvedValue({ 'data.result': 'done' });
    await executeNeuron(config(), state('run-plain'));
    expect(h.release.mock.calls[0][0]).toMatchObject({ rescue: false });
  });

  it('a checkout error keeps its "Neuron step failed" wrapping and cause', async () => {
    h.acquire.mockRejectedValue(Object.assign(new Error('mongo is down'), { code: 'ECONNREFUSED' }));
    const error: any = await executeNeuron(config(), state('run-acquire')).catch(e => e);
    expect(error.message).toBe('Neuron step failed: mongo is down');
    expect(error.cause?.code).toBe('ECONNREFUSED');
  });

  it('a check-in sends a flag, never an edited prompt template', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    const lane = new Lane('run-checkin');
    h.acquire.mockResolvedValue(session());
    const seen: Array<{ laneCheckIn?: boolean; userPrompt: string }> = [];
    let first = true;
    h.step.mockImplementation(async ({ config: c, abortSignal }: any) => {
      seen.push({ laneCheckIn: c.laneCheckIn, userPrompt: c.userPrompt });
      if (!first) return { 'data.result': 'still working' };
      first = false;
      await new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    });
    const done = executeNeuron(config(), state('run-checkin'));
    for (let i = 0; i < 200 && seen.length < 1; i++) await new Promise(r => setTimeout(r, 10));
    vi.setSystemTime(t0 + LANE_IDLE_MS + 1);
    expect(lane.expired()).toBe(false); // asks: aborts the silent attempt
    await done;
    expect(seen).toEqual([
      { laneCheckIn: undefined, userPrompt: '{{state.data.task}}' },
      { laneCheckIn: true, userPrompt: '{{state.data.task}}' },
    ]);
    expect(h.release.mock.calls[0][0]).toMatchObject({ rescue: false });
    lane.close();
  });

  it('a lane waiting for a busy workspace is not idle', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    const lane = new Lane('run-queued');
    let grant!: (s: unknown) => void;
    h.acquire.mockReturnValue(new Promise(resolve => { grant = resolve; }));
    h.step.mockResolvedValue({ 'data.result': 'done' });
    const done = executeNeuron(config(), state('run-queued'));
    for (let i = 0; i < 200 && !h.acquire.mock.calls.length; i++) await new Promise(r => setTimeout(r, 10));
    for (let minutes = 30; minutes <= 6 * 60; minutes += 30) {
      vi.setSystemTime(t0 + minutes * 60_000);
      expect(lane.expired()).toBe(false);
    }
    grant(session());
    await done;
    lane.close();
  });

  it('graph config cannot set the internal check-in flag', async () => {
    h.acquire.mockResolvedValue(session());
    h.step.mockResolvedValue({ 'data.result': 'done' });
    await executeNeuron({ ...config(), laneCheckIn: true }, state('run-flag'));
    expect(h.step.mock.calls[0][0].config.laneCheckIn).toBeUndefined();
  });
});
