/**
 * A command that may have run is never repeated by an automatic retry.
 *
 * When the answer of a runner is lost, the error says "check before you run it
 * again". The layers above must act on that: `errorHandling.retry` and
 * `retryOnError` of a tool step. The first part drives the real step executor,
 * tool, session and relay across a simulated hub and counts what the runner ran.
 * The second checks that every tool which changes something passes the mark on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisClient, RedisStandIn, HubStandIn, ConnectorStandIn } from '../environments/_relay-world';

const world = vi.hoisted(() => ({ redis: null as any }));
vi.mock('ioredis', () => ({ default: function () { return new RedisClient(world.redis); } }));
vi.mock('../../src/lib/environments/desktop-presence', async (original) => {
  const real = await original<typeof import('../../src/lib/environments/desktop-presence')>();
  return {
    ...real,
    probeDesktopPresence: (args: Parameters<typeof real.probeDesktopPresence>[0]) =>
      real.probeDesktopPresence(args, () => new RedisClient(world.redis)),
  };
});
vi.mock('../../src/lib/environments/loadAndResolveEnvironment', async (original) => ({
  ...(await original<object>()),
  loadAndResolveEnvironment: vi.fn(async () => ({
    env: { environmentId: 'env_1', installId: 'cli-abc', host: 'h', user: 'u' }, sshKey: '',
  })),
}));
vi.mock('../../src/lib/environments/EnvironmentManager', async (original) => ({
  ...(await original<object>()),
  environmentManager: { acquire: vi.fn() },
}));

import { executeTool } from '../../src/lib/nodes/universal/executors/toolExecutor';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { DesktopAgentError, DesktopAgentSession } from '../../src/lib/environments/DesktopAgentSession';
import { environmentManager } from '../../src/lib/environments/EnvironmentManager';
import runCommand from '../../src/lib/tools/native/run-command';
import sshShell from '../../src/lib/tools/native/ssh-shell';
import sshRunAsync, { __setRedisClientForTests } from '../../src/lib/tools/native/ssh-run-async';
import sshKill from '../../src/lib/tools/native/ssh-kill';
import sshCopy from '../../src/lib/tools/native/ssh-copy';
import writeFile from '../../src/lib/tools/native/write-file';
import editFile from '../../src/lib/tools/native/edit-file';
import readFile from '../../src/lib/tools/native/read-file';
import { desktopExec } from '../../src/lib/tools/native/desktop-computer';
import { buildEnv } from '../environments/_helpers';

const ADDRESS = { userId: 'user_1', installId: 'cli-abc' };
const STATE = () => ({ runId: 'run_1', userId: 'user_1', data: { environmentId: 'env_1' } }) as any;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let redis: RedisStandIn;
let hub: HubStandIn;
let connector: ConnectorStandIn;

beforeEach(() => {
  vi.useFakeTimers();
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  redis = world.redis = new RedisStandIn();
  connector = new ConnectorStandIn({ build: { ms: 60_000, parts: ['ok'] } });
  hub = connector.hubUp = new HubStandIn(redis, ADDRESS);
  connector.connect();
  vi.mocked(environmentManager.acquire).mockResolvedValue(new DesktopAgentSession(
    buildEnv({ environmentId: 'env_1', kind: 'cli', ...ADDRESS }), ADDRESS.userId, ADDRESS.installId, 600_000,
  ));
  // Under another name, so that the permission checks for commands stay out of it.
  getNativeRegistry().register('test_run_command', runCommand);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Run the step and keep how it ended. */
function step(config: object): { value?: any; error?: any } {
  const seen: { value?: any; error?: any } = {};
  executeTool(
    { toolName: 'test_run_command', parameters: { command: 'build' }, outputField: 'data.out', ...config } as any,
    STATE(),
  ).then((v) => { seen.value = v; }, (e) => { seen.error = e; });
  return seen;
}

describe('a step whose command lost its answer', () => {
  it('is not repeated by errorHandling.retry, and the error keeps its code', async () => {
    const seen = step({ errorHandling: { retry: 2, retryDelay: 500, onError: 'continue' } });
    await pass(5_000);
    connector.crash();
    await pass(180_000);
    expect(connector.runs).toEqual(['build']);
    expect(seen.value['data.out']).toMatchObject({ _stepError: true, code: 'COMMAND_LOST', attempts: 1 });
    expect(seen.value['data.out'].error).toMatch(/may have run/);
  });

  it('is not repeated by retryOnError', async () => {
    const seen = step({ retryOnError: true, maxRetries: 2 });
    await pass(5_000);
    connector.crash();
    await pass(180_000);
    expect(connector.runs).toEqual(['build']);
    expect(seen.error.message).toMatch(/may have run/);
  });

  for (const retry of [{ errorHandling: { retry: 1 } }, { retryOnError: true, maxRetries: 1 }]) {
    it(`is repeated when the step says it is safe (${Object.keys(retry)[0]})`, async () => {
      const seen = step({ ...retry, safeToRepeat: true });
      await pass(5_000);
      connector.crash();
      await pass(180_000);
      expect(connector.runs).toEqual(['build', 'build']);
      expect(seen.value['data.out'].stdout).toBe('ok');
    });
  }

  it('is repeated when the command was never sent', async () => {
    connector.hubUp = null;
    hub.stop({ forgets: true });
    const seen = step({ errorHandling: { retry: 1 } });
    await pass(120_500); // the first attempt is over, the second begins a second later
    connector.hubUp = new HubStandIn(redis, ADDRESS);
    connector.connect();
    await pass(180_000);
    expect(connector.runs).toEqual(['build']);
    expect(seen.value['data.out'].stdout).toBe('ok');
  });
});

describe('a command stopped by the idle watchdog', () => {
  const hang = async (toolName: string) => {
    const call = vi.spyOn(getNativeRegistry(), 'callTool').mockImplementation(() => new Promise(() => {}));
    step({ toolName, idleTimeoutMs: 1_000, errorHandling: { retry: 1 } });
    await pass(10_000);
    return call;
  };
  it('is not repeated', async () => {
    getNativeRegistry().register('run_command', runCommand);
    expect(await hang('run_command')).toHaveBeenCalledTimes(1);
  });
  it('is repeated when it only reads', async () => {
    getNativeRegistry().register('read_file', readFile);
    expect(await hang('read_file')).toHaveBeenCalledTimes(2);
  });
});

describe('the mark reaches the result of every tool that changes something', () => {
  const lost = async () => { throw new DesktopAgentError('COMMAND_LOST', 'It may have run', true); };
  const context = () => ({
    publisher: null, state: STATE(), runId: null, nodeId: null, toolId: null, abortSignal: null,
  }) as any;
  const at = { environmentId: 'env_1' };
  const session = { exec: lost, sftpRead: async () => Buffer.from('a'), sftpWrite: lost };

  const tools: Array<[string, any, object, object?]> = [
    ['run_command', runCommand, { command: 'x' }],
    ['ssh_shell', sshShell, { command: 'x' }],
    ['ssh_run_async', sshRunAsync, { command: 'x' }],
    ['ssh_kill', sshKill, { jobId: 'job_1' }],
    ['ssh_copy', sshCopy, { remotePath: '/d/f', content: 'x' }, { exec: async () => ({ exitCode: 0 }) }],
    ['write_file', writeFile, { path: '/f', content: 'x' }],
    ['edit_file', editFile, { path: '/f', oldString: 'a', newString: 'aa' }],
  ];
  for (const [name, tool, args, ops] of tools) {
    it(name, async () => {
      vi.mocked(environmentManager.acquire).mockResolvedValue({ ...session, ...ops } as any);
      __setRedisClientForTests({ hget: async () => JSON.stringify({ jobId: 'job_1', pid: 42 }), on: () => {} });
      const result = await tool.handler({ ...at, ...args }, context());
      __setRedisClientForTests(null);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ mayHaveRun: true });
    });
  }

  it('desktop_exec, which names it in its error; and not when nobody listened', async () => {
    const run = async () => {
      const result = desktopExec.handler({ ...at, command: 'build', timeoutMs: 1_000 }, context());
      await pass(32_000);
      return JSON.parse((await result as any).content[0].text).error;
    };
    expect(await run()).toMatchObject({ code: 'desktop_failed', mayHaveRun: true });
    connector.hubUp = null;
    hub.stop({ forgets: true });
    expect(await run()).not.toHaveProperty('mayHaveRun');
  });
});
