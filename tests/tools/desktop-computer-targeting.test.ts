import { describe, test, expect, beforeEach, vi } from 'vitest';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';

const requestDesktopMock = vi.hoisted(() => vi.fn());
const requestDesktopRawMock = vi.hoisted(() => vi.fn());
const loadAndResolveEnvironmentMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/lib/tools/native/desktop-request', () => ({
  requestDesktop: requestDesktopMock,
  requestDesktopRaw: requestDesktopRawMock,
}));

vi.mock('../../src/lib/environments/loadAndResolveEnvironment', () => ({
  loadAndResolveEnvironment: loadAndResolveEnvironmentMock,
}));

import {
  desktopScreenshot,
  desktopClick,
  desktopMove,
  desktopType,
  desktopKey,
  desktopScroll,
  desktopScreenInfo,
  desktopExec,
  desktopSettings,
  desktopPing,
} from '../../src/lib/tools/native/desktop-computer';
import alertDesktopTool from '../../src/lib/tools/native/alert-desktop';
import { RELAY_GRACE_MS } from '../../src/lib/environments/DesktopAgentSession';

function makeContext(userId = 'user_a'): NativeToolContext {
  return {
    publisher: { user: userId, emit: vi.fn() },
    state: { userId },
    runId: 'run_1',
    nodeId: 'node_1',
    toolId: 'tool_1',
    abortSignal: null,
  };
}

function textBody(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content.find((item) => item.type === 'text');
  if (!block?.text) throw new Error('missing text block');
  return JSON.parse(block.text);
}

beforeEach(() => {
  requestDesktopMock.mockReset();
  requestDesktopRawMock.mockReset();
  loadAndResolveEnvironmentMock.mockReset();
  loadAndResolveEnvironmentMock.mockResolvedValue({
    env: {
      environmentId: 'env_desktop',
      userId: 'user_a',
      kind: 'desktop-agent',
      installId: 'install_123',
    },
    sshKey: '',
  });
  requestDesktopMock.mockResolvedValue({ kind: 'computer_result', id: 'req_1', ok: true });
  requestDesktopRawMock.mockResolvedValue({ ok: true, result: { stdout: '', stderr: '', exitCode: 0 } });
});

describe('desktop tools — schema targeting', () => {
  test('all desktop action tools require environmentId', () => {
    expect(desktopScreenshot.inputSchema.required).toEqual(['environmentId']);
    expect(desktopClick.inputSchema.required).toEqual(['environmentId']);
    expect(desktopMove.inputSchema.required).toEqual(['environmentId']);
    expect(desktopType.inputSchema.required).toEqual(['environmentId', 'text']);
    expect(desktopKey.inputSchema.required).toEqual(['environmentId', 'keys']);
    expect(desktopScroll.inputSchema.required).toEqual(['environmentId']);
    expect(desktopScreenInfo.inputSchema.required).toEqual(['environmentId']);
    expect(desktopExec.inputSchema.required).toEqual(['environmentId', 'command']);
    expect(desktopSettings.inputSchema.required).toEqual(['environmentId', 'op']);
    expect(desktopPing.inputSchema.required).toEqual(['environmentId']);
    expect(alertDesktopTool.inputSchema.required).toEqual(['environmentId', 'title', 'body']);
  });

  test('screenshot, click, and move expose an optional integer display selector', () => {
    for (const tool of [desktopScreenshot, desktopClick, desktopMove]) {
      expect(tool.inputSchema.properties?.display).toMatchObject({
        type: 'integer',
        minimum: 0,
      });
      expect(tool.inputSchema.required).not.toContain('display');
    }
  });

  test('click and move treat x and y as optional in schema', () => {
    for (const tool of [desktopClick, desktopMove]) {
      expect(tool.inputSchema.required).not.toContain('x');
      expect(tool.inputSchema.required).not.toContain('y');
    }
  });
});

describe('desktop computer-use tools — strict target handling', () => {
  test('missing environmentId fails before resolving or publishing', async () => {
    const result = await desktopScreenInfo.handler({}, makeContext());

    expect(textBody(result)).toEqual({
      ok: false,
      error: {
        code: 'computer_failed',
        message: 'environmentId is required to target a desktop instance.',
      },
    });
    expect(loadAndResolveEnvironmentMock).not.toHaveBeenCalled();
    expect(requestDesktopMock).not.toHaveBeenCalled();
  });

  test('missing installId fails without publishing', async () => {
    loadAndResolveEnvironmentMock.mockResolvedValueOnce({
      env: { environmentId: 'env_desktop', userId: 'user_a', kind: 'desktop-agent' },
      sshKey: '',
    });

    const result = await desktopClick.handler(
      { environmentId: 'env_desktop', x: 10, y: 20 },
      makeContext(),
    );

    expect(textBody(result)).toEqual({
      ok: false,
      error: {
        code: 'computer_failed',
        message: 'Target environment env_desktop does not have an active desktop connection (missing installId).',
      },
    });
    expect(requestDesktopMock).not.toHaveBeenCalled();
  });

  test('resolves environmentId and passes installId to requestDesktop', async () => {
    await desktopClick.handler(
      { environmentId: 'env_desktop', x: 10, y: 20, button: 'right', timeoutMs: 5000 },
      makeContext(),
    );

    expect(loadAndResolveEnvironmentMock).toHaveBeenCalledWith('env_desktop', 'user_a');
    expect(requestDesktopMock).toHaveBeenCalledWith({
      userId: 'user_a',
      installId: 'install_123',
      timeoutMs: 5000,
      request: {
        action: 'mouse',
        op: 'click',
        x: 10,
        y: 20,
        button: 'right',
        double: false,
      },
    });
  });

  test('window-targeted click without x/y is valid with normalized coordinates', async () => {
    await desktopClick.handler(
      { environmentId: 'env_desktop', window: 'my_window', nx: 0.5, ny: 0.5 },
      makeContext(),
    );

    expect(loadAndResolveEnvironmentMock).toHaveBeenCalledWith('env_desktop', 'user_a');
    expect(requestDesktopMock).toHaveBeenCalledWith({
      userId: 'user_a',
      installId: 'install_123',
      timeoutMs: undefined,
      request: {
        action: 'mouse',
        op: 'click',
        button: 'left',
        double: false,
        nx: 0.5,
        ny: 0.5,
        window: 'my_window',
      },
    });
    const lastCall = requestDesktopMock.mock.calls.at(-1)?.[0];
    expect(lastCall.request.x).toBeUndefined();
    expect(lastCall.request.y).toBeUndefined();
  });

  test('click and move fail when neither absolute nor normalized coordinates are provided', async () => {
    const clickResult = await desktopClick.handler(
      { environmentId: 'env_desktop' },
      makeContext(),
    );
    expect(textBody(clickResult)).toEqual({
      ok: false,
      error: {
        code: 'computer_failed',
        message: 'x and y or nx and ny must be finite numbers',
      },
    });

    const moveResult = await desktopMove.handler(
      { environmentId: 'env_desktop' },
      makeContext(),
    );
    expect(textBody(moveResult)).toEqual({
      ok: false,
      error: {
        code: 'computer_failed',
        message: 'x and y or nx and ny must be finite numbers',
      },
    });
    expect(requestDesktopMock).not.toHaveBeenCalled();
  });

  test('click and move forward the selected display index', async () => {
    await desktopClick.handler(
      { environmentId: 'env_desktop', x: 10, y: 20, display: 2 },
      makeContext(),
    );
    await desktopMove.handler(
      { environmentId: 'env_desktop', x: 30, y: 40, display: 1 },
      makeContext(),
    );

    expect(requestDesktopMock).toHaveBeenNthCalledWith(1, expect.objectContaining({
      request: expect.objectContaining({ action: 'mouse', op: 'click', display: 2 }),
    }));
    expect(requestDesktopMock).toHaveBeenNthCalledWith(2, expect.objectContaining({
      request: expect.objectContaining({ action: 'mouse', op: 'move', display: 1 }),
    }));
  });

  test('screenshot forwards display and echoes captured display geometry', async () => {
    requestDesktopMock.mockResolvedValueOnce({
      kind: 'computer_result',
      id: 'req_1',
      ok: true,
      image: {
        format: 'png',
        base64: 'abc123',
        width: 1366,
        height: 768,
        sourceWidth: 1920,
        sourceHeight: 1080,
        clickSpace: { w: 1366, h: 768 },
        display: { index: 1, id: 222, x: 1920, y: 0 },
      },
    });

    const result = await desktopScreenshot.handler(
      { environmentId: 'env_desktop', display: 1 },
      makeContext(),
    );

    expect(requestDesktopMock).toHaveBeenCalledWith(expect.objectContaining({
      request: { action: 'screenshot', format: 'png', display: 1 },
    }));
    expect(textBody(result)).toMatchObject({
      sourceWidth: 1920,
      sourceHeight: 1080,
      clickSpace: { w: 1366, h: 768 },
      display: { index: 1, id: 222, x: 1920, y: 0 },
    });
  });

  test('screenshot returns image content after targeted request succeeds', async () => {
    requestDesktopMock.mockResolvedValueOnce({
      kind: 'computer_result',
      id: 'req_1',
      ok: true,
      image: { format: 'jpeg', base64: 'abc123', width: 640, height: 360 },
    });

    const result = await desktopScreenshot.handler(
      { environmentId: 'env_desktop', format: 'jpeg' },
      makeContext(),
    );

    expect(result.content[0]).toEqual({ type: 'image', data: 'abc123', mimeType: 'image/jpeg' });
    expect(textBody(result)).toMatchObject({
      ok: true,
      format: 'jpeg',
      width: 640,
      height: 360,
      mimeType: 'image/jpeg',
      base64: 'abc123',
    });
  });
});

describe('desktop exec/settings tools — strict target handling', () => {
  test('desktop_exec resolves target and passes installId to requestDesktopRaw', async () => {
    await desktopExec.handler(
      {
        environmentId: 'env_desktop',
        command: 'echo',
        args: ['hello'],
        cwd: '/tmp',
        timeoutMs: 7000,
      },
      makeContext(),
    );

    expect(requestDesktopRawMock).toHaveBeenCalledWith({
      userId: 'user_a',
      installId: 'install_123',
      kind: 'exec',
      // The RELAY wait, not the command budget: this used to be 7000 on both,
      // so a command that hit its 7 s hard kill raced the engine's 7 s give-up
      // and lost, surfacing as `No desktop responded within 7000ms` — a
      // presence error for a connector that was present and replying.
      timeoutMs: 7000 + RELAY_GRACE_MS,
      payload: {
        command: 'echo',
        args: ['hello'],
        cwd: '/tmp',
        // The CONNECTOR's hard-kill budget, unchanged and verbatim.
        timeoutMs: 7000,
      },
    });
  });

  test('desktop_exec never sends the relay wait and the command budget as one number', async () => {
    await desktopExec.handler(
      { environmentId: 'env_desktop', command: 'sleep', args: ['999'], timeoutMs: 120_000 },
      makeContext(),
    );
    const call = requestDesktopRawMock.mock.calls.at(-1)?.[0];
    expect(call.payload.timeoutMs).toBe(120_000);
    expect(call.timeoutMs).toBeGreaterThan(call.payload.timeoutMs);
  });

  test('desktop_exec with no timeoutMs sets neither clock', async () => {
    // No hard kill was requested, so there is no second clock to clear and the
    // relay keeps desktop-request's own presence-detector default.
    await desktopExec.handler(
      { environmentId: 'env_desktop', command: 'echo', args: ['hi'] },
      makeContext(),
    );
    const call = requestDesktopRawMock.mock.calls.at(-1)?.[0];
    expect(call.timeoutMs).toBeUndefined();
    expect(call.payload.timeoutMs).toBeUndefined();
  });

  test('desktop_exec ignores an unusable timeoutMs on both clocks', async () => {
    await desktopExec.handler(
      { environmentId: 'env_desktop', command: 'echo', timeoutMs: -1 },
      makeContext(),
    );
    const call = requestDesktopRawMock.mock.calls.at(-1)?.[0];
    // A negative relay wait would fire on the next tick; resolveTimeoutMs
    // rejects it, and the grace must not resurrect it as 29999.
    expect(call.timeoutMs).toBeUndefined();
  });

  test('desktop_settings resolves target and passes installId to requestDesktopRaw', async () => {
    await desktopSettings.handler(
      {
        environmentId: 'env_desktop',
        op: 'set',
        patch: { computerUseEnabled: true },
      },
      makeContext(),
    );

    expect(requestDesktopRawMock).toHaveBeenCalledWith({
      userId: 'user_a',
      installId: 'install_123',
      kind: 'settings',
      timeoutMs: undefined,
      payload: {
        op: 'set',
        patch: { computerUseEnabled: true },
      },
    });
  });
});

describe('alert_desktop — strict target handling', () => {
  test('missing environmentId fails validation', async () => {
    const result = await alertDesktopTool.handler({ title: 'Hi', body: 'There' }, makeContext());

    expect(result.isError).toBe(true);
    expect(textBody(result)).toEqual({
      code: 'VALIDATION',
      error: 'environmentId, title, and body are required non-empty strings',
    });
    expect(loadAndResolveEnvironmentMock).not.toHaveBeenCalled();
  });
});

describe('desktop_ping tool', () => {
  test('ping success returns latency and ok', async () => {
    requestDesktopRawMock.mockResolvedValueOnce({
      ok: true,
      settings: { computerUseRequireConsent: false },
    });

    const result = await desktopPing.handler(
      { environmentId: 'env_desktop', timeoutMs: 5000 },
      makeContext(),
    );

    expect(requestDesktopRawMock).toHaveBeenCalledWith({
      userId: 'user_a',
      installId: 'install_123',
      kind: 'settings',
      payload: { op: 'get' },
      timeoutMs: 5000,
    });
    const body = textBody(result);
    expect(body.ok).toBe(true);
    expect(body.latencyMs).toBeLessThanOrEqual(1000);
    expect(body.message).toContain('Pong!');
  });
});
