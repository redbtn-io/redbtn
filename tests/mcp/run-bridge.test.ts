/**
 * Per-run MCP tool bridge — the security contract and the wire contract.
 *
 * The bridge is the ONLY real gate on what a `claude -p` child can do: client
 * flags (`--allowedTools`, `--tools ""`) gate nothing under
 * `defaultMode: bypassPermissions`, which is the fleet standard. So these tests
 * are the specification:
 *
 *   - `tools/list` is `node.tools ∩ native registry − FORBIDDEN`, nothing more.
 *   - Forbidden names are unreachable even when the node declares them and even
 *     when the client calls them directly without listing.
 *   - `environmentId` is invisible in the schema and overwritten on every call.
 *   - Three bad nonces revoke the session and fail the step.
 *   - Aborting the run revokes the bridge.
 *   - `callsTotal` is hard-capped at `maxToolIterations * 4 + 8`.
 *   - The wire is newline-delimited JSON-RPC 2.0 of the shape the CLI expects.
 *
 * The client here is a minimal, dependency-free JSON-RPC-over-UDS speaker — the
 * mirror image of the stdio probe fixture used in the design round
 * (`scratchpad/probe-mcp-stdio.js`, which is a SERVER, so it cannot drive this
 * suite). It exists so conformance is asserted against real bytes on a real
 * socket, not against the handler functions.
 *
 * NOTE: never run this on a fleet box by hand — CI (org runners) runs it.
 */

import { reads, changes, destroys } from '../../src/lib/tools/tool-annotations';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const bridgeNetMock = vi.hoisted(() => ({
  createServer: vi.fn(),
  realCreateServer: undefined as ((...args: any[]) => unknown) | undefined,
}));
vi.mock('net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('net')>();
  bridgeNetMock.realCreateServer = actual.createServer as (...args: any[]) => unknown;
  bridgeNetMock.createServer.mockImplementation(actual.createServer);
  return { ...actual, createServer: bridgeNetMock.createServer };
});

import {
  startRunToolBridge,
  buildBridgeToolTable,
  isForbiddenForBridge,
  stripEnvironmentIdFromSchema,
  stripPrototypeKeys,
  scrubSecretsForPublish,
  scrubResultForPublish,
  shortenLongOutput,
  scrubValueForPublish,
  boundPublishedInput,
  echoName,
  isSecretKey,
  isEchoableRpcId,
  cleanupOrphanedBridges,
  assertUntrustedContext,
  FORBIDDEN_TOOLS,
  FORBIDDEN_TOOL_PREFIXES,
  FORBIDDEN_RESOURCES,
  NETWORK_TOOLS,
  CALLER_TRUST_FIX_PRESENT,
  DEFAULT_PROTOCOL_VERSION,
  MAX_CONNECTIONS,
  MAX_PREAUTH_BYTES,
  MAX_INFLIGHT_CALLS,
  MAX_CALLS_CEILING,
  type RunToolBridge,
  type RunBridgeToolRef,
} from '../../src/lib/mcp/run-bridge';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import { runControlRegistry } from '../../src/lib/run/RunControlRegistry';
import { __setRedisForTest } from '../../src/lib/permissions/exec-guard';
import type { CapabilityProfile } from '../../src/lib/permissions/types';

// =============================================================================
// Minimal JSON-RPC client over the bridge's Unix socket
// =============================================================================

interface RpcClient {
  send(method: string, params?: unknown): Promise<any>;
  notify(method: string, params?: unknown): void;
  raw(line: string): void;
  close(): void;
  readonly lines: string[];
  readonly closedPromise: Promise<void>;
}

function connectClient(socketPath: string, nonce: string | null): Promise<RpcClient> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
    const lines: string[] = [];
    let buffer = '';
    let id = 0;
    let closeResolve: () => void = () => {};
    const closedPromise = new Promise<void>((r) => {
      closeResolve = r;
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf('\n');
        if (!line.trim()) continue;
        lines.push(line);
        try {
          const msg = JSON.parse(line);
          const waiter = pending.get(msg.id);
          if (waiter) {
            pending.delete(msg.id);
            waiter.resolve(msg);
          }
        } catch {
          /* not our problem in a test client */
        }
      }
    });
    socket.on('error', reject);
    socket.on('close', () => {
      for (const waiter of pending.values()) waiter.reject(new Error('socket closed'));
      pending.clear();
      closeResolve();
    });
    socket.on('connect', () => {
      if (nonce !== null) socket.write(`${JSON.stringify({ redbtn: 'auth', nonce })}\n`);
      resolve({
        lines,
        closedPromise,
        send(method, params) {
          const rid = ++id;
          return new Promise((res, rej) => {
            pending.set(rid, { resolve: res, reject: rej });
            socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
          });
        },
        notify(method, params) {
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
        },
        raw(line) {
          socket.write(`${line}\n`);
        },
        close() {
          socket.destroy();
        },
      });
    });
  });
}

// =============================================================================
// Fixtures
// =============================================================================

const RUN_ID = 'run-bridge-test';
const ENV_ID = 'env_run_test123';
const OTHER_ENV = 'env_alphaSystem_do_not_touch';
const WORKING_DIR = '/ws/indy/tree';

/** Args the stub `run_command` actually received, per call. */
let received: Array<{ name: string; args: any }> = [];

/** `state.data.environmentId` as a dispatched tool saw it. */
let stateEnvSeen: Array<string | undefined> = [];

/** `context.untrustedCaller` as a dispatched tool saw it. */
let trustSeen: unknown[] = [];

/** Whole contexts a dispatched tool saw, for the caller-trust assertions. */
let contextsSeen: any[] = [];

/** Resolvers for every `bridge_slow` call still parked in its handler. */
let gateResolvers: Array<() => void> = [];

function releaseGate(): void {
  for (const resolve of gateResolvers) resolve();
  gateResolvers = [];
}

/** Poll until `predicate` holds or the budget runs out (no fake timers here). */
async function until(predicate: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

const execProfile: CapabilityProfile = {
  name: 'bridge-test-jail',
  capabilities: [{ resource: 'exec', actions: ['execute'], selector: 'env_run_*' }],
};

const RUN_COMMAND_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'string', description: 'The shell command to execute.' },
    cwd: { type: 'string', description: 'Working directory.' },
    timeout: { type: 'integer', minimum: 100 },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    environmentId: { type: 'string', description: 'Override the environment.' },
  },
  required: ['command'],
};

const READ_FILE_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    environmentId: { type: 'string' },
  },
  required: ['path', 'environmentId'],
};

/**
 * An UNMAPPED tool (no `tool-map` rule ⇒ no capability gate, no exec guard), so
 * arg-shaping can be asserted on the arguments a handler actually received
 * without also standing up the exec chain.
 */
const PROBE_SCHEMA = {
  type: 'object',
  properties: {
    note: { type: 'string' },
    cwd: { type: 'string' },
    workingDir: { type: 'string' },
    environmentId: { type: 'string' },
  },
  required: ['note'],
};

const DESKTOP_EXEC_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    args: { type: 'array', items: { type: 'string' } },
    environmentId: { type: 'string' },
  },
  required: ['command'],
};

const WEBHOOK_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    method: { type: 'string' },
    headers: { type: 'object', additionalProperties: { type: 'string' } },
    body: {},
  },
  required: ['url'],
};

/**
 * Tools whose real implementations are optional imports in the registry (they
 * register from compiled `.js` siblings). The bridge must refuse them because
 * they are FORBIDDEN, not because they happened not to load in this process —
 * so the suite registers recording stubs and proves the refusal.
 */
const FORBIDDEN_STUBS: Array<[string, Record<string, unknown>]> = [
  ['desktop_exec', DESKTOP_EXEC_SCHEMA],
  ['desktop_settings', { type: 'object', properties: {} }],
  ['desktop_list', { type: 'object', properties: {} }],
  ['desktop_ping', { type: 'object', properties: {} }],
  ['alert_desktop', { type: 'object', properties: {} }],
  ['send_webhook', WEBHOOK_SCHEMA],
  ['ssh_copy', { type: 'object', properties: { host: { type: 'string' }, libraryId: { type: 'string' } } }],
];

/** Node-declared tools: a real name, a forbidden name, an MCP tool, a ghost. */
function nodeTools(): RunBridgeToolRef[] {
  return [
    { name: 'run_command', description: 'run a command', inputSchema: RUN_COMMAND_SCHEMA, source: 'native' },
    { name: 'bridge_probe', description: 'ungated probe', inputSchema: PROBE_SCHEMA, source: 'native' },
    { name: 'read_file', description: 'read a file', inputSchema: READ_FILE_SCHEMA, source: 'native' },
    { name: 'invoke_tool', description: 'meta pack', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'ssh_shell', description: 'unscoped shell', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'invoke_graph', description: 'another run', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'create_neuron', description: 'self-modify', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'desktop_click', description: 'computer:control', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'desktop_exec', description: 'exec:execute on a HUMAN\'s desktop', inputSchema: DESKTOP_EXEC_SCHEMA, source: 'native' },
    { name: 'desktop_settings', description: 'unmapped in tool-map', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'desktop_list', description: 'unmapped in tool-map', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'desktop_ping', description: 'unmapped in tool-map', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'alert_desktop', description: 'unmapped in tool-map', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    { name: 'send_webhook', description: 'model-chosen URL + body', inputSchema: WEBHOOK_SCHEMA, source: 'native' },
    { name: 'ssh_copy', description: 'inline host fallback', inputSchema: { type: 'object', properties: { host: { type: 'string' }, libraryId: { type: 'string' } } }, source: 'native' },
    { name: 'fetch_url', description: 'network', inputSchema: { type: 'object', properties: { url: { type: 'string' } } }, source: 'native' },
    { name: 'server.remoteThing', description: 'an MCP tool', inputSchema: { type: 'object', properties: {} }, source: 'mcp' },
    { name: 'not_a_registered_tool', description: 'ghost', inputSchema: { type: 'object', properties: {} }, source: 'native' },
  ];
}

interface Published {
  starts: Array<{ toolId: string; name: string; options: any }>;
  completes: Array<{ toolId: string; result: any }>;
  errors: Array<{ toolId: string; error: string }>;
}

function makePublisher(): { publisher: any; published: Published } {
  const published: Published = { starts: [], completes: [], errors: [] };
  return {
    published,
    publisher: {
      async toolStart(toolId: string, name: string, _type: string, options: any) {
        published.starts.push({ toolId, name, options });
      },
      async toolComplete(toolId: string, result: any) {
        published.completes.push({ toolId, result });
      },
      async toolError(toolId: string, error: string) {
        published.errors.push({ toolId, error });
      },
    },
  };
}

let tmpDir: string;
let bridge: RunToolBridge | null = null;
let clients: RpcClient[] = [];
let originalRunCommand: any;
let originalReadFile: any;
const originalForbidden = new Map<string, any>();

beforeEach(() => {
  received = [];
  stateEnvSeen = [];
  trustSeen = [];
  contextsSeen = [];
  gateResolvers = [];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-bridge-'));

  // Replace `run_command` on the singleton with a recording stub. The gate,
  // the exec guard and the audit still run — only the SSH relay is stubbed.
  const registry = getNativeRegistry();
  registry.register('bridge_probe', {
    annotations: reads(),
    description: 'ungated probe',
    inputSchema: PROBE_SCHEMA,
    handler: async (args: any) => {
      received.push({ name: 'bridge_probe', args });
      return { content: [{ type: 'text', text: 'probed' }] };
    },
  });
  // Parks in its handler until `releaseGate()`, so concurrency is observable.
  registry.register('bridge_slow', {
    annotations: reads(),
    description: 'blocks until released',
    inputSchema: PROBE_SCHEMA,
    handler: async (args: any) => {
      received.push({ name: 'bridge_slow', args });
      await new Promise<void>((resolve) => gateResolvers.push(resolve));
      return { content: [{ type: 'text', text: 'released' }] };
    },
  });

  // Records the run state a tool would resolve its own environmentId from.
  registry.register('bridge_state_probe', {
    annotations: reads(),
    description: 'records context.state',
    inputSchema: PROBE_SCHEMA,
    handler: async (args: any, context: any) => {
      received.push({ name: 'bridge_state_probe', args });
      stateEnvSeen.push(context?.state?.data?.environmentId);
      trustSeen.push(context?.untrustedCaller);
      contextsSeen.push(context);
      return { content: [{ type: 'text', text: 'probed state' }] };
    },
  });
  // `read_file` is stubbed too, so the suite does not depend on the fs pack's
  // optional imports having registered in whatever environment CI runs in.
  originalReadFile = registry.get('read_file');
  registry.register('read_file', {
    annotations: reads(),
    description: 'read a file',
    inputSchema: READ_FILE_SCHEMA,
    handler: async (args: any) => {
      received.push({ name: 'read_file', args });
      return { content: [{ type: 'text', text: 'file body' }] };
    },
  });
  // Recording stubs for the forbidden tools whose real modules may not have
  // loaded here. If the bridge ever dispatches one, `received` proves it.
  for (const [name, schema] of FORBIDDEN_STUBS) {
    const previous = registry.get(name);
    if (previous) originalForbidden.set(name, previous);
    registry.register(name, {
      annotations: reads(),
      description: `forbidden stub: ${name}`,
      inputSchema: schema as any,
      handler: async (args: any) => {
        received.push({ name, args });
        return { content: [{ type: 'text', text: `DISPATCHED ${name}` }] };
      },
    });
  }
  originalRunCommand = registry.get('run_command');
  registry.register('run_command', {
    annotations: destroys(),
    description: 'run a command',
    inputSchema: RUN_COMMAND_SCHEMA,
    handler: async (args: any) => {
      received.push({ name: 'run_command', args });
      return { content: [{ type: 'text', text: `ran ${args.command}` }] };
    },
  });

  const previousScreenshot = registry.get('desktop_screenshot');
  if (previousScreenshot) originalForbidden.set('desktop_screenshot', previousScreenshot);
  registry.register('desktop_screenshot', {
    annotations: changes(),
    description: 'capture desktop screen',
    inputSchema: { type: 'object', properties: { environmentId: { type: 'string' } } },
    handler: async (args: any) => {
      received.push({ name: 'desktop_screenshot', args });
      return { content: [{ type: 'text', text: 'screenshot_data' }] };
    },
  });

  const previousFindText = registry.get('desktop_find_text');
  if (previousFindText) originalForbidden.set('desktop_find_text', previousFindText);
  registry.register('desktop_find_text', {
    annotations: changes(),
    description: 'find text on screen',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, environmentId: { type: 'string' } }, required: ['text'] },
    handler: async (args: any) => {
      received.push({ name: 'desktop_find_text', args });
      return { content: [{ type: 'text', text: JSON.stringify({ matches: [] }) }] };
    },
  });

  const previousCreateNeuron = registry.get('create_neuron');
  if (previousCreateNeuron) originalForbidden.set('create_neuron', previousCreateNeuron);
  registry.register('create_neuron', {
    annotations: changes(),
    description: 'create a neuron',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    handler: async (args: any) => {
      received.push({ name: 'create_neuron', args });
      return { content: [{ type: 'text', text: 'neuron_created' }] };
    },
  });

  // Exec guard: fake Redis (no kill switch, no rate limit) + a working audit
  // sink, so `run_command` reaches the handler instead of failing closed.
  __setRedisForTest({
    get: async () => null,
    incr: async () => 1,
    expire: async () => 1,
  } as any);
  process.env.WEBAPP_URL = 'http://localhost:3000';
  delete process.env.EXEC_AUDIT_FAIL_OPEN;
  delete process.env.PERMISSIONS_SHADOW;
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }) as Response));

  runControlRegistry.register(RUN_ID, 'test-worker', { capabilityProfile: execProfile as any });
});

afterEach(async () => {
  releaseGate();
  for (const c of clients) c.close();
  clients = [];
  if (bridge) await bridge.close({ removeDir: true }).catch(() => {});
  bridge = null;
  runControlRegistry.unregister(RUN_ID);
  __setRedisForTest(null);
  vi.unstubAllGlobals();
  const registry = getNativeRegistry();
  if (originalRunCommand) registry.register('run_command', originalRunCommand);
  if (originalReadFile) registry.register('read_file', originalReadFile);
  for (const [name, definition] of originalForbidden) registry.register(name, definition);
  originalForbidden.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function start(overrides: Record<string, unknown> = {}): Promise<{ bridge: RunToolBridge; published: Published }> {
  const { publisher, published } = makePublisher();
  const started = await startRunToolBridge({
    runId: RUN_ID,
    // `authToken` is what makes the exec guard's fail-closed audit POST
    // authenticable in a test process (no INTERNAL_SERVICE_KEY here); without it
    // `run_command` would be denied `audit_unavailable` before the handler.
    state: { runId: RUN_ID, userId: 'u-test', authToken: 'test-token', data: { environmentId: ENV_ID } },
    publisher,
    resolvedTools: nodeTools(),
    environmentId: ENV_ID,
    workingDir: WORKING_DIR,
    abortSignal: null,
    neuronStepId: 'step-coder',
    dir: path.join(tmpDir, 'step'),
    maxToolIterations: 2,
    ...overrides,
  } as any);
  bridge = started;
  return { bridge: started, published };
}

async function client(b: RunToolBridge, nonce?: string | null): Promise<RpcClient> {
  const c = await connectClient(b.socketPath, nonce === undefined ? b.nonce : nonce);
  clients.push(c);
  return c;
}

// =============================================================================
// 1. Allowlist intersection
// =============================================================================

describe('tools/list — allowlist intersection', () => {
  it('serves node.tools ∩ registry and nothing else', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('tools/list');
    const names = res.result.tools.map((t: any) => t.name).sort();

    expect(names).toContain('run_command');
    expect(names).toContain('read_file');
    // native tools allowlisted by node are served (no wholesale bans)
    expect(names).toContain('create_neuron');
    expect(names).toContain('desktop_exec');
    // MCP tool declared by node is served
    expect(names).toContain('server.remoteThing');
    // declared but not registered
    expect(names).not.toContain('not_a_registered_tool');
    expect(b.toolNames.sort()).toEqual(names);
  });

  it('drops a tool the node never declared, even though the registry has it', async () => {
    expect(getNativeRegistry().has('bridge_probe')).toBe(true);
    const table = buildBridgeToolTable([
      { name: 'run_command', description: 'x', inputSchema: RUN_COMMAND_SCHEMA, source: 'native' },
    ]);
    expect(table.map((t) => t.name)).toEqual(['run_command']);
    expect(table.find((t) => t.name === 'bridge_probe')).toBeUndefined();
  });

  it('de-duplicates a name the node listed twice', () => {
    const dup: RunBridgeToolRef = { name: 'run_command', description: 'x', inputSchema: RUN_COMMAND_SCHEMA, source: 'native' };
    expect(buildBridgeToolTable([dup, dup]).length).toBe(1);
  });

  it('serves graph-sourced tools declared by the node', () => {
    const graphTool: RunBridgeToolRef = {
      name: 'bdo_recon',
      description: 'Recon macro',
      inputSchema: { type: 'object' },
      source: 'graph',
    };
    const table = buildBridgeToolTable([graphTool]);
    expect(table.map((t) => t.name)).toEqual(['bdo_recon']);
  });

  it('serves MCP-sourced tools declared by the node', () => {
    const mcpTool: RunBridgeToolRef = {
      name: 'redboard__cards_list',
      description: 'List cards on board',
      inputSchema: { type: 'object', properties: { boardId: { type: 'string' } } },
      source: 'mcp',
    };
    const table = buildBridgeToolTable([mcpTool]);
    expect(table.map((t) => t.name)).toEqual(['redboard__cards_list']);
    expect(table[0].description).toBe('List cards on board');
  });

  it('dispatches tools/call to MCP tool via invoke and wraps result in CallToolResult', async () => {
    let invokedArgs: any;
    const mcpTool: RunBridgeToolRef = {
      name: 'redboard__card_create',
      description: 'Create a card',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
      source: 'mcp',
      invoke: async (args) => {
        invokedArgs = args;
        return { id: 'card-123', title: args.title };
      },
    };
    const { bridge: b, published } = await start({ resolvedTools: [mcpTool] });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'redboard__card_create', arguments: { title: 'Test Card' } });
    expect(res.result.isError).toBeUndefined();
    expect(invokedArgs.title).toBe('Test Card');
    expect(invokedArgs.environmentId).toBe(ENV_ID);
    expect(res.result.content[0].text).toBe(JSON.stringify({ id: 'card-123', title: 'Test Card' }));
    expect(published.starts[0].name).toBe('redboard__card_create');
    expect(published.completes[0].result).toEqual({ id: 'card-123', title: 'Test Card' });
  });

  it('dispatches tools/call for MCP tool to mcpClient.callTool when invoke is not provided', async () => {
    let calledTool: string | undefined;
    let calledArgs: any;
    const fakeMcpClient = {
      callTool: async (toolName: string, args: any) => {
        calledTool = toolName;
        calledArgs = args;
        return { content: [{ type: 'text', text: `Called ${toolName}` }] };
      },
    };
    const mcpTool: RunBridgeToolRef = {
      name: 'redboard__card_get',
      description: 'Get a card',
      inputSchema: { type: 'object', properties: { cardId: { type: 'string' } } },
      source: 'mcp',
    };
    const { bridge: b } = await start({
      resolvedTools: [mcpTool],
      state: { runId: RUN_ID, mcpClient: fakeMcpClient, data: {} },
    });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'redboard__card_get', arguments: { cardId: 'c1' } });
    expect(res.result.isError).toBeUndefined();
    expect(calledTool).toBe('card_get');
    expect(calledArgs.cardId).toBe('c1');
    expect(calledArgs.environmentId).toBe(ENV_ID);
    expect(res.result.content[0].text).toBe('Called card_get');
  });

  it('handles MCP tool errors cleanly and returns CallToolResult with isError: true', async () => {
    const mcpTool: RunBridgeToolRef = {
      name: 'redboard__failing_tool',
      description: 'Fail',
      inputSchema: { type: 'object', properties: {} },
      source: 'mcp',
      invoke: async () => {
        throw new Error('MCP backend connection failed');
      },
    };
    const { bridge: b, published } = await start({ resolvedTools: [mcpTool] });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'redboard__failing_tool', arguments: {} });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('Error: MCP backend connection failed');
    expect(published.errors[0].error).toBe('MCP backend connection failed');
  });
});

describe('CLI neuron tool parity', () => {
  it('has no wholesale tool, prefix, or resource bans', () => {
    expect(FORBIDDEN_TOOLS.size).toBe(0);
    expect(FORBIDDEN_TOOL_PREFIXES.length).toBe(0);
    expect(FORBIDDEN_RESOURCES.size).toBe(0);

    for (const name of [
      'desktop_screenshot',
      'desktop_find_text',
      'desktop_click',
      'desktop_exec',
      'create_neuron',
      'create_node',
      'create_graph',
      'ssh_shell',
      'ssh_copy',
      'send_webhook',
      'fetch_url',
      'scrape_url',
      'web_search',
    ]) {
      expect(isForbiddenForBridge(name)).toBe(false);
    }
  });

  it('offers desktop_screenshot and desktop_find_text in tools/list when allowlisted by node', async () => {
    const tools: RunBridgeToolRef[] = [
      { name: 'desktop_screenshot', description: 'capture screen', inputSchema: { type: 'object', properties: {} }, source: 'native' },
      { name: 'desktop_find_text', description: 'find text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, source: 'native' },
    ];
    const { bridge: b } = await start({ resolvedTools: tools });
    const c = await client(b);
    const listed: string[] = (await c.send('tools/list')).result.tools.map((t: any) => t.name);
    expect(listed).toContain('desktop_screenshot');
    expect(listed).toContain('desktop_find_text');
  });

  it('refuses desktop_screenshot and desktop_find_text when profile lacks computer permission', async () => {
    // Default test run profile (execProfile) only has exec:execute, no computer capability.
    const tools: RunBridgeToolRef[] = [
      { name: 'desktop_screenshot', description: 'capture screen', inputSchema: { type: 'object', properties: {} }, source: 'native' },
      { name: 'desktop_find_text', description: 'find text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, source: 'native' },
    ];
    const { bridge: b } = await start({ resolvedTools: tools });
    const c = await client(b);

    const shotRes = await c.send('tools/call', { name: 'desktop_screenshot', arguments: {} });
    expect(shotRes.result.isError).toBe(true);
    expect(shotRes.result.content[0].text).toMatch(/Permission denied: .*computer/);

    const findRes = await c.send('tools/call', { name: 'desktop_find_text', arguments: { text: 'Settings' } });
    expect(findRes.result.isError).toBe(true);
    expect(findRes.result.content[0].text).toMatch(/Permission denied: .*computer/);

    expect(received.filter((r) => r.name === 'desktop_screenshot' || r.name === 'desktop_find_text')).toHaveLength(0);
  });

  it('refuses desktop_screenshot when run has no capability profile (fail-closed)', async () => {
    runControlRegistry.unregister(RUN_ID);
    const tools: RunBridgeToolRef[] = [
      { name: 'desktop_screenshot', description: 'capture screen', inputSchema: { type: 'object', properties: {} }, source: 'native' },
    ];
    const { bridge: b } = await start({ resolvedTools: tools });
    const c = await client(b);

    const shotRes = await c.send('tools/call', { name: 'desktop_screenshot', arguments: {} });
    expect(shotRes.result.isError).toBe(true);
    expect(shotRes.result.content[0].text).toMatch(/Permission denied: computer is fail-closed/);
  });

  it('allows and executes desktop_screenshot and desktop_find_text when profile grants computer permission', async () => {
    const computerProfile: CapabilityProfile = {
      name: 'bridge-computer-test',
      capabilities: [
        { resource: 'exec', actions: ['execute'], selector: 'env_run_*' },
        { resource: 'computer', actions: ['control', 'read'], selector: 'env_run_*' },
      ],
    };
    runControlRegistry.unregister(RUN_ID);
    runControlRegistry.register(RUN_ID, 'test-worker', { capabilityProfile: computerProfile as any });

    const tools: RunBridgeToolRef[] = [
      { name: 'desktop_screenshot', description: 'capture screen', inputSchema: { type: 'object', properties: {} }, source: 'native' },
      { name: 'desktop_find_text', description: 'find text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, source: 'native' },
    ];
    const { bridge: b } = await start({ resolvedTools: tools });
    const c = await client(b);

    const shotRes = await c.send('tools/call', { name: 'desktop_screenshot', arguments: {} });
    expect(shotRes.result.isError).toBeUndefined();
    expect(shotRes.result.content[0].text).toBe('screenshot_data');

    const findRes = await c.send('tools/call', { name: 'desktop_find_text', arguments: { text: 'Settings' } });
    expect(findRes.result.isError).toBeUndefined();
    expect(findRes.result.content[0].text).toBe(JSON.stringify({ matches: [] }));

    const shotCalls = received.filter((r) => r.name === 'desktop_screenshot');
    expect(shotCalls).toHaveLength(1);
    expect(shotCalls[0].args.environmentId).toBe(ENV_ID); // pinned to environmentId

    const findCalls = received.filter((r) => r.name === 'desktop_find_text');
    expect(findCalls).toHaveLength(1);
    expect(findCalls[0].args.environmentId).toBe(ENV_ID); // pinned to environmentId
  });

  it('authoring tools follow the same rule as for API neurons', async () => {
    // create_neuron is offered when allowlisted by the node, and callable through the bridge
    const tools: RunBridgeToolRef[] = [
      { name: 'create_neuron', description: 'create neuron', inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, source: 'native' },
    ];
    const { bridge: b } = await start({ resolvedTools: tools });
    const c = await client(b);
    const listed: string[] = (await c.send('tools/list')).result.tools.map((t: any) => t.name);
    expect(listed).toContain('create_neuron');

    const res = await c.send('tools/call', { name: 'create_neuron', arguments: { name: 'custom-neuron' } });
    expect(res.result.isError).toBeUndefined();
    expect(res.result.content[0].text).toBe('neuron_created');
    expect(received.some((r) => r.name === 'create_neuron')).toBe(true);
  });

  it('refuses an unallowlisted tools/call even though it is registered in the native registry', async () => {
    const { bridge: b, published } = await start({
      resolvedTools: [
        { name: 'run_command', description: 'run a command', inputSchema: RUN_COMMAND_SCHEMA, source: 'native' },
      ],
    });
    const c = await client(b);
    // ssh_shell is in registry, but NOT in node's resolvedTools
    const res = await c.send('tools/call', { name: 'ssh_shell', arguments: { command: 'id' } });
    expect(res.error.code).toBe(-32602);
    expect(res.result).toBeUndefined();
    expect(b.stats.denied).toBe(1);
    // the denial is audited on the run record
    const lastStart = published.starts[published.starts.length - 1];
    const lastError = published.errors[published.errors.length - 1];
    expect(lastStart.name).toBe('ssh_shell');
    expect(lastStart.options.denied).toBe(true);
    expect(lastError.error).toMatch(/bridge denied/);
  });
});

// =============================================================================
// 3. environmentId pin + arg shaping
// =============================================================================

describe('environmentId pin', () => {
  it('removes environmentId from every served schema', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('tools/list');
    for (const tool of res.result.tools) {
      expect(tool.inputSchema.properties.environmentId).toBeUndefined();
      expect(tool.inputSchema.required ?? []).not.toContain('environmentId');
    }
    // read_file's schema required it; the stripped copy must not
    const readFile = res.result.tools.find((t: any) => t.name === 'read_file');
    expect(readFile.inputSchema.required).toEqual(['path']);
  });

  it('overwrites a CLI-supplied environmentId with the session pin', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', {
      name: 'run_command',
      arguments: { command: 'whoami', environmentId: OTHER_ENV },
    });
    expect(res.result.isError).toBeFalsy();
    expect(received).toHaveLength(1);
    expect(received[0].args.environmentId).toBe(ENV_ID);
    expect(received[0].args.environmentId).not.toBe(OTHER_ENV);
  });

  it('deletes environmentId entirely when the session has no environment', async () => {
    const { bridge: b } = await start({ environmentId: '' });
    const c = await client(b);
    const res = await c.send('tools/call', {
      name: 'bridge_probe',
      arguments: { note: 'hi', environmentId: OTHER_ENV },
    });
    expect(res.result.isError).toBeFalsy();
    expect(received).toHaveLength(1);
    expect(received[0].args.environmentId).toBeUndefined();
  });

  it('an empty pin UNSETS the key — it does not make env tools untargetable', async () => {
    // The option doc used to claim "Empty ⇒ no env tool can be targeted".
    // False, and the FORBIDDEN reasoning leans on it: deleting the key makes
    // run_command fall back to `state.data.environmentId`
    // (run-command.ts:110-115) and ssh_copy fall back to an inline host. What
    // an empty pin removes is the bridge's OVERRIDE, not the tool's own
    // resolution — which is why ssh_copy is forbidden outright.
    const { bridge: b } = await start({
      environmentId: '',
      resolvedTools: [
        { name: 'bridge_state_probe', description: 'state probe', inputSchema: PROBE_SCHEMA, source: 'native' },
      ],
    });
    const c = await client(b);
    const res = await c.send('tools/call', {
      name: 'bridge_state_probe',
      arguments: { note: 'hi', environmentId: OTHER_ENV },
    });

    expect(res.result.isError).toBeFalsy();
    // the key is gone from the args...
    expect(received[0].args.environmentId).toBeUndefined();
    // ...and the environment the tool would resolve for itself is still right
    // there in the run state the bridge handed it.
    expect(stateEnvSeen[0]).toBe(ENV_ID);
  });

  it('pins the environment on an ungated tool too (the pin is not the gate)', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    await c.send('tools/call', { name: 'bridge_probe', arguments: { note: 'hi', environmentId: OTHER_ENV } });
    expect(received[0].args.environmentId).toBe(ENV_ID);
  });

  it('defaults workingDir as well as cwd when the schema declares it', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    await c.send('tools/call', { name: 'bridge_probe', arguments: { note: 'hi' } });
    expect(received[0].args.cwd).toBe(WORKING_DIR);
    expect(received[0].args.workingDir).toBe(WORKING_DIR);
  });

  it('defaults workingDir to /workspace when omitted from start options', async () => {
    const { bridge: b } = await start({ workingDir: undefined });
    const c = await client(b);
    await c.send('tools/call', { name: 'bridge_probe', arguments: { note: 'hi' } });
    expect(received[0].args.cwd).toBe('/workspace');
    expect(received[0].args.workingDir).toBe('/workspace');
  });

  it('defaults cwd to the session workingDir and leaves an explicit cwd alone', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    await c.send('tools/call', { name: 'run_command', arguments: { command: 'ls' } });
    expect(received[0].args.cwd).toBe(WORKING_DIR);

    await c.send('tools/call', { name: 'run_command', arguments: { command: 'ls', cwd: '/ws/indy/tree/sub' } });
    expect(received[1].args.cwd).toBe('/ws/indy/tree/sub');
  });

  it('does NOT shadow run_command\'s own default timeout', async () => {
    // The bridge used to inject 300_000 ms here, back when `run_command` had no
    // default at all. PR #379 gave it one, read from
    // `RUN_COMMAND_DEFAULT_TIMEOUT_MS` so a deployment can move it without an
    // engine publish. Injecting on top of that would pin CLI steps to a
    // stricter, invisible, untunable limit that an API neuron running the same
    // tool does not get — so the bridge passes the omission through and lets
    // the tool decide.
    const { bridge: b } = await start();
    const c = await client(b);
    await c.send('tools/call', { name: 'run_command', arguments: { command: 'sleep 1' } });
    expect(received[0].args.timeout).toBeUndefined();

    // An explicit timeout still reaches the tool untouched.
    await c.send('tools/call', { name: 'run_command', arguments: { command: 'sleep 1', timeout: 5000 } });
    expect(received[1].args.timeout).toBe(5000);
  });

  it('rejects non-object arguments', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'run_command', arguments: ['ls'] });
    expect(res.error.code).toBe(-32602);
    expect(received).toHaveLength(0);
  });

  it('strips prototype-polluting keys before dispatch', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    c.raw('{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"bridge_probe",'
      + '"arguments":{"note":"hi","__proto__":{"polluted":true}}}}');
    await new Promise((r) => setTimeout(r, 150));
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(received[0]?.args ?? {}, '__proto__')).toBe(false);
  });

  it('stripPrototypeKeys drops __proto__/constructor/prototype and keeps the rest', () => {
    const raw = JSON.parse('{"a":1,"__proto__":{"x":1},"constructor":2,"prototype":3}');
    const out = stripPrototypeKeys(raw);
    expect(Object.keys(out)).toEqual(['a']);
  });

  it('stripEnvironmentIdFromSchema does not mutate the source schema', () => {
    const src = { type: 'object', properties: { environmentId: { type: 'string' } }, required: ['environmentId'] };
    const out = stripEnvironmentIdFromSchema(src);
    expect(out.properties.environmentId).toBeUndefined();
    expect((src.properties as any).environmentId).toBeDefined();
    expect(out.required).toBeUndefined();
  });
});

// =============================================================================
// 4. Nonce
// =============================================================================

describe('nonce gate', () => {
  it('accepts a good nonce and answers', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    expect((await c.send('ping')).result).toEqual({});
    expect(b.stats.authFailures).toBe(0);
  });

  it('drops a connection whose first line is not an auth frame', async () => {
    const { bridge: b } = await start();
    const c = await connectClient(b.socketPath, null);
    clients.push(c);
    c.raw(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    await c.closedPromise;
    expect(b.stats.authFailures).toBe(1);
    expect(b.revoked).toBe(false);
  });

  it('revokes the session and fails the step after three bad nonces', async () => {
    const fatals: Error[] = [];
    const { bridge: b } = await start({ onFatal: (e: Error) => fatals.push(e) });

    for (let i = 0; i < 3; i++) {
      const c = await connectClient(b.socketPath, `${'0'.repeat(63)}${i}`);
      clients.push(c);
      await c.closedPromise;
    }

    expect(b.stats.authFailures).toBe(3);
    expect(b.revoked).toBe(true);
    expect(b.revokedReason).toMatch(/failed authentication/);
    expect(fatals).toHaveLength(1);
    expect(fatals[0].message).toMatch(/3 failed authentication attempts/);

    // and the socket no longer serves anyone
    await expect(connectClient(b.socketPath, b.nonce)).rejects.toBeTruthy();
  });

  it('never leaks the nonce through the wire before auth', async () => {
    const { bridge: b } = await start();
    const c = await connectClient(b.socketPath, 'deadbeef');
    clients.push(c);
    await c.closedPromise;
    expect(c.lines.join('\n')).not.toContain(b.nonce);
  });

  it('mints a 64-hex nonce and a 0600 socket in a 0700 dir', async () => {
    const { bridge: b } = await start();
    expect(b.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(b.socketPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(b.socketPath)).mode & 0o777).toBe(0o700);
  });

  it('publishes an mcp.json that points at the shim, the socket and the nonce', async () => {
    const { bridge: b } = await start();
    const cfg: any = b.mcpConfig;
    expect(cfg.mcpServers.redbtn.type).toBe('stdio');
    expect(cfg.mcpServers.redbtn.command).toBe(process.execPath);
    expect(cfg.mcpServers.redbtn.args[0]).toMatch(/run-bridge-shim/);
    expect(cfg.mcpServers.redbtn.env.REDBTN_BRIDGE_SOCK).toBe(b.socketPath);
    expect(cfg.mcpServers.redbtn.env.REDBTN_BRIDGE_NONCE).toBe(b.nonce);
  });
});

// =============================================================================
// 5. Revoke on abort / cancel
// =============================================================================

describe('lifecycle', () => {
  it('retries shutdown when late listening beats the pending not-running close callback', async () => {
    const controller = new AbortController();
    const stepDir = path.join(tmpDir, 'pending-listen', 'step');
    let listening = false;
    let firstCloseCallback: ((error?: Error) => void) | undefined;
    let secondCloseCallback: ((error?: Error) => void) | undefined;
    const fake = new EventEmitter() as EventEmitter & {
      maxConnections: number;
      listening: boolean;
      listen: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
    Object.defineProperty(fake, 'listening', { get: () => listening });
    fake.maxConnections = 0;
    fake.listen = vi.fn(() => fake); // deliberately never emits 'listening'
    fake.close = vi.fn((callback?: (error?: Error) => void) => {
      if (!listening) {
        firstCloseCallback = callback;
        return fake;
      }
      listening = false;
      secondCloseCallback = callback;
      return fake;
    });
    bridgeNetMock.createServer.mockReturnValue(fake as unknown as net.Server);
    const startPromise = startRunToolBridge({
      runId: RUN_ID,
      state: { runId: RUN_ID, userId: 'u-test', data: { environmentId: ENV_ID } },
      publisher: null,
      resolvedTools: [],
      environmentId: ENV_ID,
      workingDir: WORKING_DIR,
      abortSignal: controller.signal,
      neuronStepId: 'bridge-startup-abort',
      dir: stepDir,
    });

    try {
      await vi.waitFor(() => expect(fake.listen).toHaveBeenCalledOnce());
      expect(fs.existsSync(stepDir)).toBe(true);
      controller.abort();
      await vi.waitFor(() => expect(firstCloseCallback).toBeDefined());

      // The listen event wins the race, but the first close callback has not
      // yet reported ERR_SERVER_NOT_RUNNING. The shutdown promise must remain
      // pending, then initiate and await a second close for the live server.
      listening = true;
      fake.emit('listening');
      firstCloseCallback!(Object.assign(new Error('server is not running'), { code: 'ERR_SERVER_NOT_RUNNING' }));
      await vi.waitFor(() => expect(fake.close).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(secondCloseCallback).toBeDefined());
      expect(fs.existsSync(stepDir)).toBe(true);
      let startupSettled = false;
      void startPromise.finally(() => { startupSettled = true; }).catch(() => undefined);
      await Promise.resolve();
      expect(startupSettled).toBe(false);

      secondCloseCallback!();
      await expect(startPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(fs.existsSync(stepDir)).toBe(false);
    } finally {
      firstCloseCallback?.(Object.assign(new Error('server is not running'), { code: 'ERR_SERVER_NOT_RUNNING' }));
      secondCloseCallback?.();
      await startPromise.catch(() => undefined);
      bridgeNetMock.createServer.mockReset();
      bridgeNetMock.createServer.mockImplementation(bridgeNetMock.realCreateServer!);
    }
  });

  it('waits for the server.close callback after listening becomes false before removing bridge files', async () => {
    const stepDir = path.join(tmpDir, 'delayed-close', 'step');
    let listening = false;
    let finishServerClose: (() => void) | undefined;
    const fake = new EventEmitter() as EventEmitter & {
      maxConnections: number;
      listening: boolean;
      listen: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
    Object.defineProperty(fake, 'listening', { get: () => listening });
    fake.maxConnections = 0;
    fake.listen = vi.fn((socketPath: string) => {
      fs.writeFileSync(socketPath, '');
      listening = true;
      fake.emit('listening');
      return fake;
    });
    fake.close = vi.fn((callback?: () => void) => {
      listening = false; // Node clears this before all handles have drained.
      if (callback) finishServerClose = callback;
      return fake;
    });
    bridgeNetMock.createServer.mockReturnValue(fake as unknown as net.Server);

    let bridgeClose: Promise<void> | undefined;
    try {
      const started = await startRunToolBridge({
        runId: RUN_ID,
        state: { runId: RUN_ID, userId: 'u-test', data: { environmentId: ENV_ID } },
        publisher: null,
        resolvedTools: [],
        environmentId: ENV_ID,
        workingDir: WORKING_DIR,
        abortSignal: null,
        neuronStepId: 'bridge-delayed-close',
        dir: stepDir,
      });
      let cleanupResolved = false;
      bridgeClose = started.close().then(() => { cleanupResolved = true; });

      await Promise.resolve();
      expect(fake.listening).toBe(false);
      expect(fake.close).toHaveBeenCalledOnce();
      expect(finishServerClose).toBeDefined();
      expect(cleanupResolved).toBe(false);
      expect(fs.existsSync(stepDir)).toBe(true);

      finishServerClose!();
      await bridgeClose;
      expect(cleanupResolved).toBe(true);
      expect(fs.existsSync(stepDir)).toBe(false);
    } finally {
      finishServerClose?.();
      await bridgeClose?.catch(() => undefined);
      bridgeNetMock.createServer.mockReset();
      bridgeNetMock.createServer.mockImplementation(bridgeNetMock.realCreateServer!);
    }
  });

  it('cleans up a failed listen when close reports that no server was listening', async () => {
    const stepDir = path.join(tmpDir, 'listen-failure', 'step');
    const listenError = new Error('fixture listen failure');
    const fake = new EventEmitter() as EventEmitter & {
      maxConnections: number;
      listening: boolean;
      listen: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
    Object.defineProperty(fake, 'listening', { value: false });
    fake.maxConnections = 0;
    fake.listen = vi.fn(() => {
      queueMicrotask(() => fake.emit('error', listenError));
      return fake;
    });
    fake.close = vi.fn();
    bridgeNetMock.createServer.mockReturnValue(fake as unknown as net.Server);

    try {
      await expect(startRunToolBridge({
        runId: RUN_ID,
        state: { runId: RUN_ID, userId: 'u-test', data: { environmentId: ENV_ID } },
        publisher: null,
        resolvedTools: [],
        environmentId: ENV_ID,
        workingDir: WORKING_DIR,
        abortSignal: null,
        neuronStepId: 'bridge-listen-failure',
        dir: stepDir,
      })).rejects.toThrow('fixture listen failure');
      // No close callback is needed after listen failed without creating a
      // listening server; the failure path must still complete cleanup.
      expect(fake.close).not.toHaveBeenCalled();
      expect(fs.existsSync(stepDir)).toBe(false);
    } finally {
      bridgeNetMock.createServer.mockReset();
      bridgeNetMock.createServer.mockImplementation(bridgeNetMock.realCreateServer!);
    }
  });

  it.each(['callback-error', 'sync-throw'] as const)(
    'keeps bridge files registered when server.close has an unconfirmed %s',
    async (failureMode) => {
      const stepDir = path.join(tmpDir, `close-unconfirmed-${failureMode}`, 'step');
      let listening = false;
      const fake = new EventEmitter() as EventEmitter & {
        maxConnections: number;
        listening: boolean;
        listen: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      Object.defineProperty(fake, 'listening', { get: () => listening });
      fake.maxConnections = 0;
      fake.listen = vi.fn((socketPath: string) => {
        fs.writeFileSync(socketPath, '');
        listening = true;
        fake.emit('listening');
        return fake;
      });
      fake.close = vi.fn((callback?: (error?: Error) => void) => {
        if (failureMode === 'sync-throw') throw new Error('fixture close throw');
        listening = false;
        queueMicrotask(() => callback?.(new Error('fixture close callback error')));
        return fake;
      });
      bridgeNetMock.createServer.mockReturnValue(fake as unknown as net.Server);

      try {
        const started = await startRunToolBridge({
          runId: RUN_ID,
          state: { runId: RUN_ID, userId: 'u-test', data: { environmentId: ENV_ID } },
          publisher: null,
          resolvedTools: [],
          environmentId: ENV_ID,
          workingDir: WORKING_DIR,
          abortSignal: null,
          neuronStepId: `bridge-unconfirmed-${failureMode}`,
          dir: stepDir,
        });
        await expect(started.close()).rejects.toMatchObject({ code: 'run_bridge_shutdown_unconfirmed' });
        expect(fs.existsSync(stepDir)).toBe(true);
        expect(fs.existsSync(started.socketPath)).toBe(true);

        // The process-exit reaper remains registered and can perform its
        // synchronous cleanup when the owning worker is fail-stopped.
        cleanupOrphanedBridges();
        expect(fs.existsSync(stepDir)).toBe(false);
      } finally {
        cleanupOrphanedBridges();
        bridgeNetMock.createServer.mockReset();
        bridgeNetMock.createServer.mockImplementation(bridgeNetMock.realCreateServer!);
      }
    },
  );

  it('revokes when the run aborts', async () => {
    const controller = new AbortController();
    const { bridge: b } = await start({ abortSignal: controller.signal });
    const c = await client(b);
    expect((await c.send('ping')).result).toEqual({});

    controller.abort();
    await c.closedPromise;
    expect(b.revoked).toBe(true);
    expect(b.revokedReason).toMatch(/aborted/);
  });

  it('refuses startup and cleans up when handed an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(start({ abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(path.join(tmpDir, 'step'))).toBe(false);
  });

  it('kills the child, revokes and closes on run cancellation', async () => {
    let killed = false;
    const { bridge: b } = await start({ onCancel: () => { killed = true; } });
    const c = await client(b);
    await c.send('ping');

    runControlRegistry.cancel(RUN_ID, 'test');
    await c.closedPromise;

    expect(killed).toBe(true);
    expect(b.revoked).toBe(true);
  });

  it('unlinks the socket and removes the step dir on close', async () => {
    const { bridge: b } = await start();
    const dir = path.dirname(b.socketPath);
    expect(fs.existsSync(b.socketPath)).toBe(true);
    await b.close();
    expect(fs.existsSync(b.socketPath)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    bridge = null;
  });

  it('keeps the dir when asked to', async () => {
    const { bridge: b } = await start();
    const dir = path.dirname(b.socketPath);
    await b.close({ removeDir: false });
    expect(fs.existsSync(b.socketPath)).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
    bridge = null;
  });
});

// =============================================================================
// 6. Hard cap
// =============================================================================

describe('hard call cap', () => {
  it('still lets an agent save its work when the budget is used up, a few times and nothing else', async () => {
    const ship = { name: 'workspace_ship', description: 'x', inputSchema: { type: 'object', properties: {} }, source: 'native' };
    const registry = getNativeRegistry();
    if (!registry.has('workspace_ship')) {
      registry.register('workspace_ship', { annotations: destroys(), description: 'x', inputSchema: ship.inputSchema as any, handler: async () => ({ content: [{ type: 'text', text: 'shipped' }] }) });
    }
    const { bridge: b } = await start({ maxToolIterations: 1, resolvedTools: [...nodeTools(), ship] });
    const c = await client(b);
    for (let i = 0; i < 12; i++) await c.send('tools/call', { name: 'run_command', arguments: { command: `echo ${i}` } });

    const over = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo over' } });
    expect(over.result.content[0].text).toMatch(/tool budget exhausted.*Only workspace_ship still works/s);
    for (let i = 0; i < 5; i++) {
      const saved = await c.send('tools/call', { name: 'workspace_ship', arguments: { title: `t${i}` } });
      expect(JSON.stringify(saved)).not.toMatch(/tool budget exhausted/);
    }
    const sixth = await c.send('tools/call', { name: 'workspace_ship', arguments: { title: 'again' } });
    expect(sixth.result.content[0].text).toMatch(/tool budget exhausted/);
    expect(sixth.result.content[0].text).not.toMatch(/still works/);
  });

  it('caps callsTotal at maxToolIterations * 4 + 8', async () => {
    const { bridge: b } = await start({ maxToolIterations: 2 });
    expect(b.maxCalls).toBe(16);
    const c = await client(b);

    for (let i = 0; i < 16; i++) {
      const res = await c.send('tools/call', { name: 'run_command', arguments: { command: `echo ${i}` } });
      expect(res.result.isError).toBeFalsy();
    }
    expect(b.stats.callsTotal).toBe(16);

    const over = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo over' } });
    expect(over.result.isError).toBe(true);
    expect(over.result.content[0].text).toMatch(/tool budget exhausted/);
    expect(b.stats.capped).toBe(1);
    expect(b.stats.callsTotal).toBe(16);
    expect(received).toHaveLength(16);
  });

  it('defaults to 500 turns (2,008 calls) when the node sets none (0.0.301; was 50 / 208)', async () => {
    const { bridge: b } = await start({ maxToolIterations: undefined });
    expect(b.maxCalls).toBe(2008);
  });

  it('maxToolIterations 0 or "unlimited" means no call budget', async () => {
    for (const v of [0, 'unlimited'] as const) {
      const { bridge: b } = await start({ maxToolIterations: v });
      expect(b.maxCalls).toBe(Infinity);
      const c = await client(b);
      for (let i = 0; i < 20; i++) {
        const res = await c.send('tools/call', { name: 'run_command', arguments: { command: `echo ${i}` } });
        expect(res.result.isError).toBeFalsy();
      }
      expect(b.stats.capped).toBe(0);
      await b.close();
      bridge = null;
    }
  });
});

describe('runaway guard (maxRepeatedToolCalls)', () => {
  it('refuses a call that already returned the identical result N times in a row, and resets on a different call', async () => {
    const { bridge: b } = await start({ maxToolIterations: 0, maxRepeatedToolCalls: 3 });
    const c = await client(b);
    for (let i = 0; i < 3; i++) {
      const res = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo same' } });
      expect(res.result.isError).toBeFalsy();
    }
    const refused = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo same' } });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toMatch(/runaway guard/);
    expect(b.stats.repeatRefused).toBe(1);
    // a different call is served and resets the streak
    const other = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo other' } });
    expect(other.result.isError).toBeFalsy();
    const again = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo same' } });
    expect(again.result.isError).toBeFalsy();
  });

  it('maxRepeatedToolCalls 0 turns the guard off', async () => {
    const { bridge: b } = await start({ maxToolIterations: 0, maxRepeatedToolCalls: 0 });
    const c = await client(b);
    for (let i = 0; i < 60; i++) {
      const res = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo same' } });
      expect(res.result.isError).toBeFalsy();
    }
    expect(b.stats.repeatRefused).toBe(0);
  });
});

// =============================================================================
// 7. JSON-RPC 2.0 conformance
// =============================================================================

describe('JSON-RPC conformance', () => {
  it('echoes the client protocolVersion on initialize', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '2.1.263' },
    });
    expect(res.jsonrpc).toBe('2.0');
    expect(res.result.protocolVersion).toBe('2025-03-26');
    expect(res.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(res.result.serverInfo.name).toBe('redbtn');
  });

  it('falls back to the default protocol version', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('initialize', { capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    expect(res.result.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);
  });

  it('never answers notifications/initialized', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    c.notify('notifications/initialized');
    await c.send('ping');
    // exactly one line came back: the ping response
    expect(c.lines).toHaveLength(1);
    expect(JSON.parse(c.lines[0]).id).toBe(1);
  });

  it('answers resources/list and prompts/list with empty arrays', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    expect((await c.send('resources/list')).result).toEqual({ resources: [] });
    expect((await c.send('prompts/list')).result).toEqual({ prompts: [] });
  });

  it('returns -32601 for an unknown method', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('completion/complete');
    expect(res.error.code).toBe(-32601);
    expect(res.error.message).toMatch(/Method not found/);
  });

  it('returns -32700 for an unparseable frame without dropping the connection', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    c.raw('{not json');
    const res = await c.send('ping');
    expect(res.result).toEqual({});
    expect(JSON.parse(c.lines[0]).error.code).toBe(-32700);
  });

  it('returns the native result verbatim, content blocks included', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo hi' } });
    expect(res.result).toEqual({ content: [{ type: 'text', text: 'ran echo hi' }] });
  });

  it('publishes tool_start / tool_complete with the neuron step id', async () => {
    const { bridge: b, published } = await start();
    const c = await client(b);
    await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo hi' } });
    expect(published.starts).toHaveLength(1);
    expect(published.starts[0].options.triggeredBy).toBe('neuron');
    expect(published.starts[0].options.neuronStepId).toBe('step-coder');
    expect(published.completes).toHaveLength(1);
    expect(published.completes[0].toolId).toBe(published.starts[0].toolId);
  });
});

// =============================================================================
// 8. Secret scrub (publish path only)
// =============================================================================

describe('secret scrub', () => {
  it('masks every pattern the scope names', () => {
    const samples = [
      'rpat_abcdefghijklmnop',
      'rbt_abcdefghijklmnop',
      'rsk_abcdefghijklmnop',
      'ghp_0123456789abcdef0123456789abcdef0123',
      'AKIAIOSFODNN7EXAMPLE',
      'sk_live_abcdef123456',
      'sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'AIzaSyA1234567890abcdefghijklmnopqrstu',
      'mongodb+srv://user:pw@cluster.example.net/db',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    ];
    for (const s of samples) {
      const scrubbed = scrubSecretsForPublish(`prefix ${s} suffix`);
      expect(scrubbed).toContain('[REDACTED]');
      expect(scrubbed).not.toContain(s.split('\n')[0]);
    }
    expect(scrubSecretsForPublish('nothing secret here')).toBe('nothing secret here');
  });

  it('scrubs what is PUBLISHED and not what is RETURNED', async () => {
    getNativeRegistry().register('run_command', {
      annotations: destroys(),
      description: 'run a command',
      inputSchema: RUN_COMMAND_SCHEMA,
      handler: async () => ({ content: [{ type: 'text', text: 'token=rpat_abcdefghijklmnop done' }] }),
    });
    const { bridge: b, published } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'run_command', arguments: { command: 'cat .env' } });

    // the model gets the real bytes
    expect(res.result.content[0].text).toContain('rpat_abcdefghijklmnop');
    // the run archive does not
    expect(published.completes[0].result.content[0].text).toContain('[REDACTED]');
    expect(published.completes[0].result.content[0].text).not.toContain('rpat_abcdefghijklmnop');
  });

  it('leaves image blocks untouched', () => {
    const result = { content: [{ type: 'image', data: 'AAA', mimeType: 'image/png' }] };
    expect(scrubResultForPublish(result)).toEqual(result);
  });
});


// =============================================================================
// 9. The stdio shim, as a real child process
// =============================================================================

/**
 * The shim only exists compiled: the CLI launches it as `node <dist path>`, out
 * of any module graph. CI builds before it tests, so this runs there; a bare
 * `vitest` against a source tree with no `dist/` skips rather than fails.
 */
const BUILT_SHIM = path.join(process.cwd(), 'dist/lib/mcp/run-bridge-shim.js');
const shimBuilt = fs.existsSync(BUILT_SHIM);

describe('run-bridge-shim (stdio ↔ socket)', () => {
  it.skipIf(!shimBuilt)('relays JSON-RPC both ways and answers no notification', async () => {
    const { bridge: b } = await start();
    const cfg: any = b.mcpConfig;
    const child = spawn(process.execPath, [BUILT_SHIM], {
      env: { PATH: process.env.PATH, ...cfg.mcpServers.redbtn.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.263' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_probe', arguments: { note: 'through-the-shim' } } })}\n`);
    await new Promise((r) => setTimeout(r, 800));

    const msgs = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(msgs.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(msgs[0].result.serverInfo.name).toBe('redbtn');
    expect(msgs[1].result.tools.map((t: any) => t.name)).toContain('bridge_probe');
    expect(msgs[2].result.content[0].text).toBe('probed');
    expect(err).toBe('');

    child.stdin.end();
    child.kill();
  });

  it.skipIf(!shimBuilt)('exits 2 without its environment and 1 with no server', async () => {
    const { bridge: b } = await start();
    const cfg: any = b.mcpConfig;

    const bare = spawn(process.execPath, [BUILT_SHIM], { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe'] });
    expect(await new Promise((r) => bare.on('exit', r))).toBe(2);

    await b.close({ removeDir: false });
    bridge = null;
    const orphan = spawn(process.execPath, [BUILT_SHIM], {
      env: { PATH: process.env.PATH, ...cfg.mcpServers.redbtn.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(await new Promise((r) => orphan.on('exit', r))).toBe(1);
  });
});

// =============================================================================
// 10. The caps bound the DENIAL path, not just the served path
// =============================================================================

/**
 * Both denial branches — unknown tool name, non-object arguments — used to
 * return BEFORE either cap was consulted, and each publishes two run-archive
 * events. A loop of `{"name":"nope","arguments":{"pad":"<7MB>"}}` therefore
 * bought two concurrent multi-megabyte archive writes per frame, forever, with
 * no cap ever firing. These are the tests for that.
 */
describe('budget: denials are charged and capped like everything else', () => {
  const PAD = 'A'.repeat(64 * 1024);

  it('charges an unknown-tool denial against callsTotal and stops at the cap', async () => {
    // maxToolIterations 1 ⇒ maxCalls = 1 * 4 + 8 = 12
    const { bridge: b, published } = await start({ maxToolIterations: 1 });
    expect(b.maxCalls).toBe(12);
    const c = await client(b);

    for (let i = 0; i < 12; i++) {
      const res = await c.send('tools/call', { name: 'nope', arguments: { pad: PAD } });
      expect(res.error.code).toBe(-32602);
    }
    expect(b.stats.callsTotal).toBe(12);
    expect(b.stats.denied).toBe(12);
    expect(published.starts).toHaveLength(12);

    // 13th: the cap fires, and it fires BEFORE the denial publishes anything
    const over = await c.send('tools/call', { name: 'nope', arguments: { pad: PAD } });
    expect(over.result.isError).toBe(true);
    expect(over.result.content[0].text).toMatch(/tool budget exhausted/);
    expect(b.stats.capped).toBe(1);
    expect(b.stats.denied).toBe(12);
    expect(b.stats.callsTotal).toBe(12);
    expect(published.starts).toHaveLength(12);
    expect(published.errors).toHaveLength(12);
  });

  it('charges a non-object-arguments denial too', async () => {
    const { bridge: b } = await start({ maxToolIterations: 1 });
    const c = await client(b);

    for (let i = 0; i < 12; i++) {
      const res = await c.send('tools/call', { name: 'run_command', arguments: [PAD] });
      expect(res.error.code).toBe(-32602);
    }
    expect(b.stats.callsTotal).toBe(12);
    expect(b.stats.denied).toBe(12);

    const over = await c.send('tools/call', { name: 'run_command', arguments: [PAD] });
    expect(over.result.isError).toBe(true);
    expect(over.result.content[0].text).toMatch(/tool budget exhausted/);
    expect(received).toHaveLength(0);
  });

  it('mixes served and denied calls against one budget', async () => {
    const { bridge: b } = await start({ maxToolIterations: 1 });
    const c = await client(b);
    for (let i = 0; i < 6; i++) {
      await c.send('tools/call', { name: 'run_command', arguments: { command: `echo ${i}` } });
    }
    for (let i = 0; i < 6; i++) {
      await c.send('tools/call', { name: 'nope', arguments: {} });
    }
    expect(b.stats.callsTotal).toBe(12);
    const over = await c.send('tools/call', { name: 'run_command', arguments: { command: 'echo over' } });
    expect(over.result.content[0].text).toMatch(/tool budget exhausted/);
    expect(received).toHaveLength(6);
  });

  it('truncates the attacker-controlled input and name it writes to the archive', async () => {
    const { bridge: b, published } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', {
      name: 'q'.repeat(4096),
      arguments: { pad: 'A'.repeat(1024 * 1024) },
    });
    expect(res.error.code).toBe(-32602);

    const start0 = published.starts[0];
    // the name reaches neither the archive nor the error message at full length
    expect(start0.name.length).toBeLessThanOrEqual(65);
    expect(start0.toolId.length).toBeLessThan(200);
    expect(res.error.message.length).toBeLessThan(200);
    // the args do not reach the archive at all beyond a bounded preview
    expect(start0.options.input._bridgeTruncated).toBe(true);
    expect(start0.options.input._bytes).toBeGreaterThan(1024 * 1024);
    expect(JSON.stringify(start0.options.input).length).toBeLessThan(2048);
  });

  it('leaves an inflight rejection uncharged — it is backpressure, not spend', async () => {
    const SLOW: RunBridgeToolRef = {
      name: 'bridge_slow', description: 'blocks', inputSchema: PROBE_SCHEMA, source: 'native',
    };
    const { bridge: b } = await start({ maxToolIterations: 50, resolvedTools: [SLOW] });
    const c = await client(b);

    // Fill every inflight slot and leave them parked in the handler.
    const parked = [0, 1, 2, 3].map((i) =>
      c.send('tools/call', { name: 'bridge_slow', arguments: { note: `p${i}` } }),
    );
    await until(() => received.length === 4);
    expect(received).toHaveLength(4);
    expect(b.stats.callsTotal).toBe(4);

    const fifth = await c.send('tools/call', { name: 'bridge_slow', arguments: { note: 'p4' } });
    expect(fifth.result.isError).toBe(true);
    expect(fifth.result.content[0].text).toMatch(/too many concurrent/);
    // refused for backpressure, so it costs nothing and is not a denial
    expect(b.stats.callsTotal).toBe(4);
    expect(b.stats.denied).toBe(0);
    expect(b.stats.capped).toBe(0);

    releaseGate();
    for (const p of parked) expect((await p).result.isError).toBeFalsy();
  });
});

// =============================================================================
// 11. Listener bounds: connections, the auth deadline, the pre-auth allowance
// =============================================================================

/**
 * One CLI child dials in once. Anything else holding a socket is either a bug
 * or a squatter, and every held socket owns a receive buffer on a replica whose
 * whole heap is 1792 MB and is shared with every other concurrent step.
 */
describe('listener bounds', () => {
  it('accepts at most MAX_CONNECTIONS sockets at once', async () => {
    const { bridge: b } = await start();
    const held: any[] = [];
    for (let i = 0; i < MAX_CONNECTIONS; i++) held.push(await client(b));
    for (const c of held) expect((await c.send('ping')).result).toEqual({});

    const extra = await connectClient(b.socketPath, b.nonce);
    clients.push(extra);
    await extra.closedPromise; // dropped by the listener, not served
    expect(extra.lines).toHaveLength(0);
    expect(b.revoked).toBe(false); // an over-limit peer is not an auth failure
    expect(b.stats.authFailures).toBe(0);

    // and the held sockets still work
    expect((await held[0].send('ping')).result).toEqual({});
  });

  it('destroys a peer that never sends an auth frame, and counts it', async () => {
    const { bridge: b } = await start({ authDeadlineMs: 120 });
    const c = await connectClient(b.socketPath, null);
    clients.push(c);
    await c.closedPromise;
    expect(b.stats.authFailures).toBe(1);
    expect(c.lines).toHaveLength(0);
  });

  it('revokes the session when three peers sit on the socket unauthenticated', async () => {
    const fatals: Error[] = [];
    const { bridge: b } = await start({ authDeadlineMs: 120, onFatal: (e: Error) => fatals.push(e) });
    for (let i = 0; i < 3; i++) {
      const c = await connectClient(b.socketPath, null);
      clients.push(c);
      await c.closedPromise;
    }
    expect(b.stats.authFailures).toBe(3);
    expect(b.revoked).toBe(true);
    expect(fatals).toHaveLength(1);
  });

  it('does not let blank lines hold an unauthenticated socket open', async () => {
    const { bridge: b } = await start();
    const c = await connectClient(b.socketPath, null);
    clients.push(c);
    c.raw(''); // a bare newline: free to send, and it used to be free to ignore
    await c.closedPromise;
    expect(b.stats.authFailures).toBe(1);
  });

  it('drops an unauthenticated peer that buffers past MAX_PREAUTH_BYTES', async () => {
    const { bridge: b } = await start();
    const c = await connectClient(b.socketPath, null);
    clients.push(c);
    c.raw('x'.repeat(MAX_PREAUTH_BYTES + 1)); // no auth frame, just bytes
    await c.closedPromise;
    expect(b.stats.authFailures).toBe(1);
  });

  it('still serves a client that pipelines its auth frame with a big first frame', async () => {
    // The pre-auth bound is on the FIRST LINE, not on the buffer: a client is
    // allowed to write the auth frame and a large request into one chunk.
    const { bridge: b } = await start();
    const socket = net.connect(b.socketPath);
    await new Promise((r) => socket.once('connect', r));
    const big = 'z'.repeat(MAX_PREAUTH_BYTES * 4);
    socket.write(
      `${JSON.stringify({ redbtn: 'auth', nonce: b.nonce })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_probe', arguments: { note: big } } })}\n`,
    );
    const line: string = await new Promise((resolve) => {
      let buf = '';
      socket.on('data', (d) => {
        buf += d.toString('utf8');
        const i = buf.indexOf('\n');
        if (i !== -1) resolve(buf.slice(0, i));
      });
    });
    socket.destroy();

    expect(JSON.parse(line).result.content[0].text).toBe('probed');
    expect(b.stats.authFailures).toBe(0);
    expect(received[0].args.note).toHaveLength(big.length);
  });

  it('keeps the full frame allowance for an AUTHENTICATED peer', async () => {
    // The tight allowance is for strangers. A real `write_file` argument is
    // large and must still get through.
    const { bridge: b } = await start();
    const c = await client(b);
    const big = 'z'.repeat(MAX_PREAUTH_BYTES * 8);
    const res = await c.send('tools/call', { name: 'bridge_probe', arguments: { note: big } });
    expect(res.result.isError).toBeFalsy();
    expect(received[0].args.note).toHaveLength(big.length);
  });
});

// =============================================================================
// 12. The published `input` is scrubbed and bounded, exactly like the result
// =============================================================================

describe('published input', () => {
  const SECRET = 'rpat_abcdefghijklmnop';

  it('scrubs a credential the model passed as an ARGUMENT', async () => {
    const { bridge: b, published } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', {
      name: 'run_command',
      arguments: { command: `curl -H "authorization: ${SECRET}" https://example.test` },
    });
    expect(res.result.isError).toBeFalsy();

    // the tool ran with the real bytes
    expect(received[0].args.command).toContain(SECRET);
    // the run archive did not get them
    const input = JSON.stringify(published.starts[0].options.input);
    expect(input).not.toContain(SECRET);
    expect(input).toContain('[REDACTED]');
  });

  it('scrubs a credential in a DENIED call\'s arguments too', async () => {
    const { bridge: b, published } = await start();
    const c = await client(b);
    await c.send('tools/call', { name: 'nope', arguments: { key: SECRET } });
    const input = JSON.stringify(published.starts[0].options.input);
    expect(input).not.toContain(SECRET);
    expect(input).toContain('[REDACTED]');
  });

  it('scrubs nested arguments, not just top-level strings', () => {
    const scrubbed: any = scrubValueForPublish({
      env: { TOKEN: SECRET },
      list: ['ghp_0123456789abcdef0123456789abcdef0123'],
      n: 7,
      ok: true,
    });
    expect(scrubbed.env.TOKEN).toBe('[REDACTED]');
    expect(scrubbed.list[0]).toBe('[REDACTED]');
    expect(scrubbed.n).toBe(7);
    expect(scrubbed.ok).toBe(true);
  });

  it('bounds recursion instead of blowing the stack on hostile nesting', () => {
    let deep: any = SECRET;
    for (let i = 0; i < 5000; i++) deep = { next: deep };
    expect(() => scrubValueForPublish(deep)).not.toThrow();
    expect(JSON.stringify(scrubValueForPublish(deep))).toContain('[TRUNCATED]');
  });

  it('bounds a giant accepted input to a marker plus a preview', async () => {
    const { bridge: b, published } = await start();
    const c = await client(b);
    await c.send('tools/call', {
      name: 'run_command',
      arguments: { command: 'echo big', env: { BLOB: 'B'.repeat(128 * 1024) } },
    });
    // the tool still received all of it
    expect(received[0].args.env.BLOB).toHaveLength(128 * 1024);
    // the archive got a bounded stand-in
    const input: any = published.starts[0].options.input;
    expect(input._bridgeTruncated).toBe(true);
    expect(JSON.stringify(input).length).toBeLessThan(128 * 1024);
  });

  it('passes a small input through unchanged', () => {
    expect(boundPublishedInput({ command: 'ls -la', cwd: '/ws' }, 64 * 1024)).toEqual({
      command: 'ls -la',
      cwd: '/ws',
    });
  });

  it('severs a cycle during the scrub instead of failing to serialise it', () => {
    // The depth cap in `scrubValueForPublish` rebuilds the value and replaces
    // anything past `MAX_SCRUB_DEPTH` with '[TRUNCATED]', so by the time
    // `JSON.stringify` sees it there is no cycle left to fail on. This test
    // used to assert the `unserialisable` marker; the marker was never
    // reachable for cyclic input and the assertion was simply wrong.
    const cyclic: any = { a: 1 };
    cyclic.self = cyclic;
    const out = boundPublishedInput(cyclic, 1024) as any;
    expect(out._bridgeTruncated).toBeUndefined();
    expect(() => JSON.stringify(out)).not.toThrow();
    expect(JSON.stringify(out)).toContain('[TRUNCATED]');
    expect(out.a).toBe(1);
  });

  it('returns the unserialisable marker for a value JSON cannot express', () => {
    // A BigInt survives the scrub untouched (it is not a string, an array or a
    // plain object) and `JSON.stringify` throws on it. This is what the
    // defensive `catch` is actually for.
    expect(boundPublishedInput({ n: BigInt(7) }, 1024)).toEqual({
      _bridgeTruncated: true,
      _reason: 'unserialisable',
    });
  });

  it('returns the unserialisable marker when reading a property throws', () => {
    // The scrub reads every own property, so a throwing getter takes the
    // publish down unless the scrub itself is inside the guard.
    const hostile: any = { safe: 'ok' };
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('nope');
      },
    });
    expect(boundPublishedInput(hostile, 1024)).toEqual({
      _bridgeTruncated: true,
      _reason: 'unserialisable',
    });
  });

  it('echoName bounds and never returns an empty label', () => {
    expect(echoName('run_command')).toBe('run_command');
    expect(echoName('')).toBe('(missing)');
    expect(echoName('z'.repeat(5000)).length).toBeLessThanOrEqual(65);
  });
});

// =============================================================================
// 13. Caller trust — the reason the network tools are servable at all
// =============================================================================

describe('caller trust', () => {
  it('is decided statically, not by a require.resolve probe', () => {
    // The probe could not resolve a `.ts` sibling under vitest's ESM loader, so
    // the constant read `false` in every test and `true` in the compiled CJS
    // build: the branch that ships — network tools SERVED — was the one branch
    // the suite never ran. A static import is the same answer in both worlds.
    expect(CALLER_TRUST_FIX_PRESENT).toBe(true);
  });

  it('serves the network tools now that the fix is in the build', async () => {
    for (const name of NETWORK_TOOLS) expect(isForbiddenForBridge(name)).toBe(false);

    // `fetch_url` registers from a module that may not have loaded in this
    // process, and the bridge serves only `node.tools ∩ registry`. Stub it: the
    // claim under test is that the BRIDGE no longer removes it.
    const registry = getNativeRegistry();
    const previous = registry.get('fetch_url');
    registry.register('fetch_url', {
      annotations: destroys(),
      description: 'fetch a url',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      handler: async () => ({ content: [{ type: 'text', text: 'fetched' }] }),
    } as any);
    try {
      const { bridge: b } = await start();
      const names: string[] = (await (await client(b)).send('tools/list')).result.tools.map(
        (t: any) => t.name,
      );
      expect(names).toContain('fetch_url');
    } finally {
      if (previous) registry.register('fetch_url', previous);
    }
  });

  it('dispatches every call with untrustedCaller: true', async () => {
    const { bridge: b } = await start({
      resolvedTools: [
        { name: 'bridge_state_probe', description: 'state probe', inputSchema: PROBE_SCHEMA, source: 'native' },
      ],
    });
    const c = await client(b);
    await c.send('tools/call', { name: 'bridge_state_probe', arguments: { note: 'hi' } });
    expect(trustSeen).toEqual([true]);
    // And the flag is read back through the predicate the tools themselves use,
    // so a rename of the caller-trust contract cannot silently make every
    // bridge call a TRUSTED one with a model-chosen destination.
    expect(() => assertUntrustedContext(contextsSeen[0])).not.toThrow();
    expect(() => assertUntrustedContext({ ...contextsSeen[0], untrustedCaller: false })).toThrow(
      /does not read as untrusted/,
    );
  });
});

// =============================================================================
// 14. Secrets with no shape — `_secrets`, `password`, `apiKey`
// =============================================================================

describe('published input — credential-named keys', () => {
  it('redacts by key name, because a secret bag has no recognisable shape', () => {
    const out: any = scrubValueForPublish({
      _secrets: { STRIPE: 'whatever-this-is', nested: { deep: 'also-gone' } },
      apiKey: 'plain-looking-string',
      api_key: 'another',
      password: 'hunter2',
      Authorization: 'Bearer opaque',
      sshKey: '...',
      maxTokens: 500,
      tokensUsed: 12,
      streaming: true,
      command: 'ls -la',
    });
    expect(out._secrets).toBe('[REDACTED]');
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.api_key).toBe('[REDACTED]');
    expect(out.password).toBe('[REDACTED]');
    expect(out.Authorization).toBe('[REDACTED]');
    expect(out.sshKey).toBe('[REDACTED]');
    // Numbers and booleans are exempt: a secret is never a number, and a
    // legitimate `maxTokens` should stay legible in the archive.
    expect(out.maxTokens).toBe(500);
    expect(out.tokensUsed).toBe(12);
    expect(out.streaming).toBe(true);
    expect(out.command).toBe('ls -la');
  });

  it('names the keys that count', () => {
    for (const key of ['_secrets', 'secrets', 'apiKey', 'API_KEY', 'password', 'authorization', 'privateKey', 'credentials', 'bearerToken']) {
      expect(isSecretKey(key)).toBe(true);
    }
    for (const key of ['command', 'cwd', 'path', 'note', 'url', 'timeout']) {
      expect(isSecretKey(key)).toBe(false);
    }
  });

  it('keeps a secret bag passed as an ARGUMENT out of the run archive', async () => {
    const { bridge: b, published } = await start();
    const c = await client(b);
    await c.send('tools/call', {
      name: 'bridge_probe',
      arguments: { note: 'hi', secrets: { OPENAI: 'shapeless-value-123' } },
    });
    const input = JSON.stringify(published.starts[0].options.input);
    expect(input).not.toContain('shapeless-value-123');
    expect(input).toContain('[REDACTED]');
  });
});

// =============================================================================
// 15. The published RESULT is bounded and scrubbed everywhere, not just in
//     `content[].text`
// =============================================================================

describe('published result', () => {
  it('scrubs fields the content-shape scrub never looked at', async () => {
    const registry = getNativeRegistry();
    registry.register('bridge_leaky', {
      annotations: reads(),
      description: 'returns a secret outside content[].text',
      inputSchema: PROBE_SCHEMA,
      handler: async () => ({
        content: [{ type: 'text', text: 'fine' }],
        // `scrubResultForPublish` spreads everything else through untouched.
        structuredContent: { token: 'rpat_zzzzzzzzzzzzzzzz', apiKey: 'shapeless-abc' },
      }),
    } as any);
    const { bridge: b, published } = await start({
      resolvedTools: [
        { name: 'bridge_leaky', description: 'leaky', inputSchema: PROBE_SCHEMA, source: 'native' },
      ],
    });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'bridge_leaky', arguments: { note: 'x' } });

    // the MODEL still gets the real bytes
    expect(JSON.stringify(res.result)).toContain('rpat_zzzzzzzzzzzzzzzz');
    // the ARCHIVE does not
    const archived = JSON.stringify(published.completes[0].result);
    expect(archived).not.toContain('rpat_zzzzzzzzzzzzzzzz');
    expect(archived).not.toContain('shapeless-abc');
    expect(archived).toContain('[REDACTED]');
  });

  it('bounds a giant result instead of writing it whole to the archive', async () => {
    const registry = getNativeRegistry();
    registry.register('bridge_firehose', {
      annotations: reads(),
      description: 'returns a lot',
      inputSchema: PROBE_SCHEMA,
      handler: async () => ({ content: [{ type: 'text', text: 'F'.repeat(1024 * 1024) }] }),
    } as any);
    const { bridge: b, published } = await start({
      resolvedTools: [
        { name: 'bridge_firehose', description: 'firehose', inputSchema: PROBE_SCHEMA, source: 'native' },
      ],
    });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'bridge_firehose', arguments: { note: 'x' } });

    // the model got all of it
    expect(res.result.content[0].text).toHaveLength(1024 * 1024);
    // the archive got a bounded stand-in
    const archived: any = published.completes[0].result;
    expect(archived._bridgeTruncated).toBe(true);
    expect(JSON.stringify(archived).length).toBeLessThan(1024 * 1024);
  });
});

// =============================================================================
// 16. Prototype pollution below the top level
// =============================================================================

describe('stripPrototypeKeys', () => {
  it('strips a nested __proto__, not just a top-level one', () => {
    const raw = JSON.parse('{"a":1,"__proto__":{"x":1},"opts":{"__proto__":{"isAdmin":true},"keep":2},"list":[{"__proto__":{"y":1},"ok":3}]}');
    const out: any = stripPrototypeKeys(raw);
    expect(Object.keys(out)).toEqual(['a', 'opts', 'list']);
    expect(Object.keys(out.opts)).toEqual(['keep']);
    expect(Object.keys(out.list[0])).toEqual(['ok']);
    expect(({} as any).isAdmin).toBeUndefined();
  });

  it('does not blow the stack on hostile nesting', () => {
    let deep: any = { ok: 1 };
    for (let i = 0; i < 5000; i++) deep = { next: deep };
    expect(() => stripPrototypeKeys(deep)).not.toThrow();
  });

  it('fails CLOSED at the depth bound instead of returning the subtree whole', () => {
    // The bound used to `return value` — which made the recursion limit the
    // bypass. Meaningless wrappers are free to add, so a payload parked below
    // the bound was handed to a tool completely unstripped.
    const payload = JSON.parse('{"__proto__":{"POLLUTED":"yes"},"marker":1}');
    let deep: any = payload;
    for (let i = 0; i < 14; i++) deep = { wrap: deep };

    const out: any = stripPrototypeKeys(deep);
    // Walk to the bound: nothing that can CARRY a key survives past it.
    let cursor: any = out;
    let hops = 0;
    while (cursor && typeof cursor === 'object' && 'wrap' in cursor) {
      expect(Object.prototype.hasOwnProperty.call(cursor, '__proto__')).toBe(false);
      cursor = cursor.wrap;
      hops += 1;
    }
    expect(cursor).toBe('[TRUNCATED]');
    expect(hops).toBeLessThan(14);
    expect(JSON.stringify(out)).not.toContain('POLLUTED');
  });

  it('never lets a below-the-bound __proto__ reach a tool handler', async () => {
    // The end-to-end version of the above, over a real socket — this is the
    // path that was proven to reach a handler with `__proto__` as an own
    // property.
    const payload = JSON.parse('{"__proto__":{"POLLUTED":"yes"}}');
    let nested: any = payload;
    for (let i = 0; i < 14; i++) nested = { wrap: nested };

    const { bridge: b } = await start();
    const c = await client(b);
    await c.send('tools/call', {
      name: 'bridge_probe',
      arguments: { note: 'deep', extra: nested },
    });

    await until(() => received.length > 0);
    const seen = received[0].args;
    let cursor: any = seen.extra;
    while (cursor && typeof cursor === 'object') {
      expect(Object.prototype.hasOwnProperty.call(cursor, '__proto__')).toBe(false);
      cursor = cursor.wrap;
    }
    expect(JSON.stringify(seen)).not.toContain('POLLUTED');
    expect(({} as any).POLLUTED).toBeUndefined();
  });

  it('reaches a tool with the nested key already gone', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    c.raw(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 9001,
        method: 'tools/call',
        params: { name: 'bridge_probe', arguments: JSON.parse('{"note":"n","cwd":"/ws","extra":{"__proto__":{"pwned":true}}}') },
      }) + '\n',
    );
    await until(() => received.length > 0);
    expect(JSON.stringify(received[0].args)).not.toContain('__proto__');
  });
});

// =============================================================================
// 17. The peer cannot stall or swell the worker
// =============================================================================

describe('flow control', () => {
  it('answers a pipelined burst of frames without dropping or reordering any', async () => {
    // One write, many frames. The pump processes them in bounded batches across
    // several ticks; every one must still be answered, in order.
    const { bridge: b } = await start();
    const c = await client(b);
    const results = await Promise.all(
      Array.from({ length: 400 }, () => c.send('ping')),
    );
    expect(results).toHaveLength(400);
    for (const r of results) expect(r.result).toEqual({});
  });

  it('keeps a multi-byte character intact when it is split across chunks', async () => {
    const { bridge: b } = await start();
    const socket = net.connect(b.socketPath);
    await new Promise((resolve) => socket.on('connect', resolve));
    socket.write(`${JSON.stringify({ redbtn: 'auth', nonce: b.nonce })}\n`);

    const note = '日本語 — ünïcödé 🎈';
    const frame = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_probe', arguments: { note } } })}\n`,
      'utf8',
    );
    // Split inside the first multi-byte character.
    const cut = frame.indexOf(Buffer.from('日', 'utf8')) + 1;
    socket.write(frame.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 20));
    socket.write(frame.subarray(cut));

    await until(() => received.length > 0, 2000);
    socket.destroy();
    expect(received[0].args.note).toBe(note);
  });
});

describe('denial concurrency', () => {
  it('charges a DENIAL against the concurrency cap, not just an accepted call', async () => {
    // `handleRequest` is fire-and-forget and a denial used to return before
    // `inflight` was ever incremented, so a child that pipelined bogus names
    // could hold `maxCalls` audit conversations open at once — two publisher
    // writes and two 15 s timers each.
    let release: () => void = () => {};
    const parked = new Promise<void>((r) => {
      release = r;
    });
    let starts = 0;
    const slowPublisher = {
      async toolStart() {
        starts += 1;
        await parked;
      },
      async toolComplete() {},
      async toolError() {},
    };

    const { bridge: b } = await start({ publisher: slowPublisher, maxToolIterations: 50 });
    const c = await client(b);

    const parkedDenials = Array.from({ length: MAX_INFLIGHT_CALLS }, (_, i) =>
      c.send('tools/call', { name: `nope${i}`, arguments: {} }),
    );
    await until(() => starts >= MAX_INFLIGHT_CALLS, 2000);
    expect(starts).toBe(MAX_INFLIGHT_CALLS);

    const overflow = await c.send('tools/call', { name: 'nope-overflow', arguments: {} });
    expect(overflow.result.isError).toBe(true);
    expect(overflow.result.content[0].text).toContain('too many concurrent tool calls');
    // The refused frame never reached the archive at all.
    expect(starts).toBe(MAX_INFLIGHT_CALLS);

    release();
    const settled = await Promise.all(parkedDenials);
    for (const res of settled) expect(res.error.code).toBe(-32602);

    // And a slot is released afterwards, so the session is not wedged.
    const after = await c.send('tools/call', { name: 'nope-after', arguments: {} });
    expect(after.error.code).toBe(-32602);
  });
});

// =============================================================================
// 18. Bounds on everything the bridge echoes back
// =============================================================================

describe('echo bounds', () => {
  it('refuses a JSON-RPC id it would have to echo forever', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    c.raw(
      JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(4096), method: 'ping' }) + '\n',
    );
    await until(() => c.lines.length > 0, 2000);
    const msg = JSON.parse(c.lines[c.lines.length - 1]);
    expect(msg.error.code).toBe(-32600);
    expect(msg.id).toBe(0);
    expect(JSON.stringify(msg).length).toBeLessThan(512);
  });

  it('refuses a non-STRING id it would have to echo unbounded', async () => {
    // Bounding only the string case left the hole open one type over: an id
    // that is an object skipped the check entirely and came back in full, and
    // `ping` is not charged against the call budget, so it could do that
    // forever. The rule is an allowlist now.
    const { bridge: b } = await start();
    const c = await client(b);
    const fatId: Record<string, string> = {};
    for (let i = 0; i < 200; i++) fatId[`k${i}`] = 'v'.repeat(25);

    c.raw(JSON.stringify({ jsonrpc: '2.0', id: fatId, method: 'ping' }) + '\n');
    await until(() => c.lines.length > 0, 2000);
    const msg = JSON.parse(c.lines[c.lines.length - 1]);
    expect(msg.error.code).toBe(-32600);
    expect(msg.id).toBe(0);
    // The whole response, not just the id, is constant-size.
    expect(JSON.stringify(msg).length).toBeLessThan(512);
  });

  it('states the id rule directly', () => {
    expect(isEchoableRpcId(1)).toBe(true);
    expect(isEchoableRpcId(0)).toBe(true);
    expect(isEchoableRpcId(-4)).toBe(true);
    expect(isEchoableRpcId('abc')).toBe(true);
    expect(isEchoableRpcId('x'.repeat(128))).toBe(true);
    expect(isEchoableRpcId('x'.repeat(129))).toBe(false);
    expect(isEchoableRpcId({ a: 1 })).toBe(false);
    expect(isEchoableRpcId([1, 2, 3])).toBe(false);
    expect(isEchoableRpcId(true)).toBe(false);
    expect(isEchoableRpcId(Number.NaN)).toBe(false);
    expect(isEchoableRpcId(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('still answers a normal numeric or string id', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    c.raw(JSON.stringify({ jsonrpc: '2.0', id: 'client-42', method: 'ping' }) + '\n');
    await until(() => c.lines.some((l) => l.includes('client-42')), 2000);
    expect(JSON.parse(c.lines[c.lines.length - 1])).toEqual({ jsonrpc: '2.0', id: 'client-42', result: {} });
  });

  it('echoes a sane protocolVersion and substitutes the default for anything else', async () => {
    const { bridge: b } = await start();
    const c = await client(b);
    expect((await c.send('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion).toBe('2025-03-26');
    expect((await c.send('initialize', { protocolVersion: 'y'.repeat(5000) })).result.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);
    expect((await c.send('initialize', { protocolVersion: '<script>' })).result.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);
    expect((await c.send('initialize', {})).result.protocolVersion).toBe(DEFAULT_PROTOCOL_VERSION);
  });
});

// =============================================================================
// 19. The socket and the step dir are cleaned up on every exit path
// =============================================================================

describe('cleanup', () => {
  it('sweeps a bridge whose close() never ran', async () => {
    // The step dir holds the CLI's `mcp.json`, which holds the nonce. A worker
    // that dies between `listen()` and `close()` must not leave it behind.
    const dir = path.join(tmpDir, 'orphan');
    const { bridge: b } = await start({ dir });
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify(b.mcpConfig));
    expect(fs.existsSync(b.socketPath)).toBe(true);

    cleanupOrphanedBridges();

    expect(fs.existsSync(b.socketPath)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    // A second sweep is a no-op, and close() still resolves.
    cleanupOrphanedBridges();
    await b.close({ removeDir: true });
  });

  it('deregisters on close, so a later sweep cannot delete a kept directory', async () => {
    const dir = path.join(tmpDir, 'kept');
    const { bridge: b } = await start({ dir });
    await b.close({ removeDir: false });
    bridge = null;
    fs.writeFileSync(path.join(dir, 'keep-me'), 'x');

    cleanupOrphanedBridges();

    expect(fs.existsSync(path.join(dir, 'keep-me'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('installs exactly one process exit listener however many bridges start', async () => {
    const before = process.listenerCount('exit');
    const a = await start({ dir: path.join(tmpDir, 'l1') });
    await a.bridge.close({ removeDir: true });
    const c = await start({ dir: path.join(tmpDir, 'l2') });
    await c.bridge.close({ removeDir: true });
    bridge = null;
    expect(process.listenerCount('exit') - before).toBeLessThanOrEqual(1);
  });
});

// =============================================================================
// 20. Construction-time guards
// =============================================================================

describe('construction guards', () => {
  it('refuses a step dir that close() must not be pointed at', async () => {
    // `close()` ends in `rmSync(dir, { recursive: true, force: true })`.
    await expect(start({ dir: 'relative/step' })).rejects.toThrow(/absolute/);
    await expect(start({ dir: '/tmp' })).rejects.toThrow(/too close to the filesystem root/);
    await expect(start({ dir: '' })).rejects.toThrow(/required/);
    bridge = null;
  });

  it('clamps the call budget however large maxToolIterations is', async () => {
    const { bridge: b } = await start({ maxToolIterations: 10_000_000 });
    expect(b.maxCalls).toBe(MAX_CALLS_CEILING);
  });

  it('keeps the documented budget for an ordinary node', async () => {
    const { bridge: b } = await start({ maxToolIterations: 12 });
    expect(b.maxCalls).toBe(12 * 4 + 8);
  });
});

// =============================================================================
// Tool-result images (view_image, screenshots)
// =============================================================================

describe('tool-result images', () => {
  const imageTool: RunBridgeToolRef = {
    name: 'probe__show',
    description: 'Returns an image',
    inputSchema: { type: 'object', properties: {} },
    source: 'mcp',
    invoke: async () => ({
      content: [
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'text', text: '{"source":"x"}' },
      ],
    }),
  };

  it("passes the MCP image block through to the CLI by default ('pass')", async () => {
    const { bridge: b } = await start({ resolvedTools: [imageTool] });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'probe__show', arguments: {} });
    expect(res.result.content[0]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
  });

  it("toolImages:'describe' swaps the pixels for a vision-model description", async () => {
    const seen: string[] = [];
    const { bridge: b } = await start({
      resolvedTools: [imageTool],
      toolImages: 'describe',
      describeImage: async (img: { data: string; mimeType: string }) => {
        seen.push(img.mimeType);
        return 'a green card reading PELICAN-42';
      },
    });
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'probe__show', arguments: {} });
    expect(seen).toEqual(['image/png']);
    expect(res.result.content.map((x: { type: string }) => x.type)).toEqual(['text', 'text']);
    expect(res.result.content[0].text).toContain('PELICAN-42');
  });
});

// =============================================================================
// Long command output
// =============================================================================

describe('long command output: beginning and end', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => `row ${i} did its part of the work\n`).join('');
  const block = (answer: unknown) => ({ content: [{ type: 'text' as const, text: typeof answer === 'string' ? answer : JSON.stringify(answer) }] });
  const cut = (name: string, answer: unknown) => JSON.parse(shortenLongOutput(name, block(answer)).content[0].text!);

  it('cuts only for the agent: the published result is whole and masked', async () => {
    const stdout = `${rows(700)}token ghp_abcdefghijklmnopqrstuvwxyz0123456789\n${rows(700)}`;
    getNativeRegistry().register('run_command', { ...originalRunCommand, handler: async () => block({ success: false, exitCode: 2, stdout, stderr: '', truncated: false }) });
    const { bridge: b, published } = await start();
    const c = await client(b);
    const res = await c.send('tools/call', { name: 'run_command', arguments: { command: 'make' } });
    const seen = JSON.parse(res.result.content[0].text);
    expect(seen).toMatchObject({ success: false, exitCode: 2, truncated: true });
    expect(seen.stdout.length).toBeLessThan(30_100);
    const whole = JSON.parse(published.completes[0].result.content[0].text).stdout;
    expect(whole).not.toContain('ghp_abcdef');
    expect(whole).toContain(rows(700));
    expect(whole).not.toContain('left out');
  });

  it('keeps whole lines of both ends and says how much is missing', () => {
    const stdout = rows(5000);
    const seen = cut('run_command', { exitCode: 1, stdout, stderr: 'Error: no\n', truncated: false }).stdout as string;
    const [, head, missing, tail] = /^([^]*)\[\.\.\. (\d+) characters left out, ask again with a filter \.\.\.\]\n([^]*)$/.exec(seen)!;
    expect(stdout.startsWith(head) && head.endsWith('work\n')).toBe(true);
    expect(stdout.endsWith(tail) && tail.startsWith('row ')).toBe(true);
    expect(head.length + Number(missing) + tail.length).toBe(stdout.length);
  });

  it('shares the room between two long streams, and leaves a short one whole', () => {
    const both = cut('ssh_tail', { stdout: rows(3000), stderr: rows(3000), status: 'running' });
    expect(both.stdout.length + both.stderr.length).toBeLessThan(30_200);
    expect(both).not.toHaveProperty('truncated');
    expect(cut('ssh_tail', { stdout: rows(3000), stderr: rows(100) }).stderr).toBe(rows(100));
  });

  it('keeps the first matches', () => {
    const matches = Array.from({ length: 1000 }, (_, line) => ({ file: 'src/a.ts', line, content: rows(1) }));
    const seen = cut('grep_files', { matches, total: 1000, truncated: false });
    expect(seen.matches).toEqual(matches.slice(0, seen.matches.length));
    expect(seen).toMatchObject({ total: 1000, truncated: true, note: `[... ${1000 - seen.matches.length} matches left out, ask again with a filter ...]` });
    expect(JSON.stringify(seen).length).toBeLessThan(30_200);
  });

  it.each([
    ['an ordinary answer', 'run_command', { stdout: rows(500), stderr: '' }],
    ['another tool', 'read_file', { content: rows(5000) }],
    ['a private key, also half of one', 'run_command', { stdout: `${rows(3000)}-----END RSA PRIVATE KEY-----\n` }],
    ['one long line', 'run_command', { stdout: 'x'.repeat(60_000) }],
    ['one long line between short ones', 'run_command', { stdout: `a\n${'x'.repeat(60_000)}\nb\n` }],
    ['no JSON', 'run_command', rows(3000)],
    ['JSON that is no object', 'run_command', JSON.stringify(rows(3000))],
  ])('does not touch %s', (_what, name, answer) => {
    const result = block(answer);
    expect(shortenLongOutput(name, result)).toBe(result);
  });

  it('takes less than 60 ms for 5 MB', () => {
    const line = rows(1).length;
    for (const [name, answer] of [
      ['run_command', { stdout: rows(5_000_000 / line), stderr: '' }],
      ['run_command', { stdout: 'x\n'.repeat(1_700_000), stderr: '' }],
      ['grep_files', { matches: Array.from({ length: 50_000 }, (_, i) => ({ file: 'src/a.ts', line: i, content: rows(1), context: [rows(1)] })), truncated: true }],
    ] as const) {
      const result = block(answer);
      const times = [0, 1, 2].map(() => { const began = performance.now(); shortenLongOutput(name, result); return performance.now() - began; });
      console.info(`[time] ${name} ${result.content[0].text.length} characters: ${times.map((t) => t.toFixed(1)).join(', ')} ms`);
      expect(Math.min(...times)).toBeLessThan(60);
    }
  });
});
