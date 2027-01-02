/**
 * `agy-cli` neuron executor — the contract.
 *
 * Five of these are the specification and the rest are consequences:
 *
 *   1. The child's environment is an ALLOWLIST, and the entries that matter
 *      most are the Gemini ones. `MONGODB_URI` / `REDIS_URL` /
 *      `INTERNAL_SERVICE_KEY` must not reach a process the model can read
 *      `/proc/self/environ` from — and `GEMINI_API_KEY` must not either, because
 *      a leaked one would silently move a SUBSCRIPTION neuron onto the metered
 *      API, which is the bill this provider exists to avoid.
 *   2. `--dangerously-skip-permissions` is never passed. It is the CLI's
 *      documented escape from headless deny-by-default; passing it would
 *      auto-approve every built-in tool.
 *   3. The private HOME is built at the exact paths the CLI reads, with exactly
 *      one permission grant and an EMPTY deny list.
 *   4. Usage adds the cache read back into the input total, because this CLI
 *      reports it outside and every other provider in the engine reports it
 *      inside.
 *   5. A turn the permission policy blocked fails the step instead of writing
 *      an empty string into graph state.
 *
 * The envelope fixtures are the real wire shapes, recorded off agy 1.1.27 on
 * 2026-09-08.
 *
 * The "CLI" here is a generated node script — the executor spawns whatever
 * `AGY_CLI_BIN` names, and the script bakes its behaviour in rather than
 * reading env vars, because the env allowlist is precisely what stops a child
 * from receiving any.
 *
 * NOTE: never run this on a fleet box by hand — CI (org runners) runs it, and
 * the shell on a fleet node exports production database URIs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  runAgyCliStep,
  buildAgyChildEnv,
  buildAgySpawnArgs,
  buildAgyStdinMessage,
  buildAgyHome,
  withoutCallLimit,
  parseAgyEnvelope,
  mapAgyUsage,
  resolveAgyModel,
  resolveAgyEffort,
  resolveWorkspaceMount,
  readCachedToken,
  writeCachedToken,
  withStateLock,
  looksLikeRateLimit,
  looksLikeAuthPrompt,
  stripGlogNoise,
  redactToken,
  redactArgvForLog,
  bridgeGrant,
  schemaDirGrant,
  agyGrants,
  agyTextDelta,
  decodeKeychainAgyToken,
  readHostAgyToken,
  isAgyHostLoginSentinel,
  agyStateDir,
  maxConcurrent,
  AgyCliError,
  looksLikeBadModel,
  AGY_HOME_PATHS,
  MAX_PROMPT_BYTES,
  PROMPT_TRUNCATION_WARN_BYTES,
  __agySlotsInUse,
  __agyLiveChildCount,
} from '../../src/lib/nodes/universal/executors/agyCliExecutor';
import { extractCacheUsage } from '../../src/lib/neurons/prompt-cache';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// =============================================================================
// Fixtures — real wire shapes (agy 1.1.27, 2026-09-08)
// =============================================================================

/** A clean turn. Note `cache_read_tokens` sits OUTSIDE `total_tokens`. */
const SUCCESS_ENVELOPE = {
  conversation_id: 'b01a9675-99d1-4481-a44a-8a872a2da48a',
  status: 'SUCCESS',
  response: 'ok-e1\n',
  duration_seconds: 0.786981509,
  num_turns: 1,
  usage: {
    input_tokens: 5551,
    output_tokens: 4,
    thinking_tokens: 0,
    cache_read_tokens: 8130,
    total_tokens: 5555,
  },
};

/** A turn the permission policy blocked. `response` is EMPTY. */
const DENIED_ENVELOPE = {
  conversation_id: '1bbeff54-4a65-4b11-b512-a5a2ce7fb3ee',
  status: 'SUCCESS',
  response: '',
  duration_seconds: 1.167558603,
  num_turns: 1,
  usage: {
    input_tokens: 13696,
    output_tokens: 137,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 13833,
  },
  denied_actions: [{ action: 'command', display_name: 'RunCommand' }],
};

/** The CLI's own `--print-timeout` firing. */
const TIMEOUT_ENVELOPE = {
  conversation_id: 'fe228638-c16a-40c8-9f52-777e2bef4057',
  status: 'ERROR',
  response: '',
  error: 'timeout waiting for response',
  duration_seconds: 89.321910577,
  num_turns: 1,
  usage: {
    input_tokens: 165673,
    output_tokens: 13529,
    thinking_tokens: 10137,
    cache_read_tokens: 839027,
    total_tokens: 179202,
  },
};

/** A bad credential. Reached only after the CLI's 60 s interactive window. */
const AUTH_ENVELOPE = {
  conversation_id: '',
  status: 'ERROR',
  response: '',
  error: 'authentication failed or timed out',
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
};

/** The `init` line every `stream-json` run opens with. */
const INIT_EVENT = JSON.stringify({
  event: 'init',
  conversation_id: 'b01a9675-99d1-4481-a44a-8a872a2da48a',
  init: {
    model: 'gemini-helium',
    cwd: '/tmp/agy',
    tools: ['call_mcp_tool', 'run_command'],
    permission_mode: 'request-review',
  },
});

/** One `step_update`. The answer text arrives here as a delta, before the result. */
const STEP_EVENT = (text: string) =>
  JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'b01a9675-99d1-4481-a44a-8a872a2da48a',
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: text,
    },
  });

/** The one line that carries the envelope. */
const RESULT_EVENT = (envelope: unknown) => JSON.stringify({ event: 'result', result: envelope });

/** A whole `stream-json` stdout for one turn. */
const STREAM_JSON_STDOUT = (envelope: { response?: string }) =>
  `${INIT_EVENT}\n${STEP_EVENT(envelope.response ?? '')}\n${RESULT_EVENT(envelope)}\n`;

/** The stderr the CLI prints while it waits for an interactive login. */
const AUTH_STDERR =
  'Authentication required. Please visit the URL to log in:\n' +
  '  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-x.apps.googleusercontent.com\n' +
  '\nWaiting for authentication (timeout 60s)...\n';

/** The glog banner every run prints before `google.Init`. Not a diagnostic. */
const GLOG_NOISE =
  'ERROR: logging before google.Init: I0908 22:14:30.251440 1 cli_setting_manager.go:92] ' +
  'CLI settings initialized: permissions=<nil>, toolPermission=request-review\n';

const TOKEN = 'ya29.FAKE-ANTIGRAVITY-OAUTH-TOKEN-FOR-TESTS-0123456789';

const NEURON_CFG = {
  id: 'agy-flash-3-8',
  name: 'Agy Flash 3.8',
  provider: 'agy-cli',
  endpoint: 'agy-cli://worker',
  model: 'gemini-helium',
  apiKey: TOKEN,
  secretName: 'AGY_OAUTH_TOKEN',
  role: 'worker',
  tier: 1,
  parameters: { effort: 'high' },
};

// =============================================================================
// Harness
// =============================================================================

let tmpRoot: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'REDBTN_RUN_DIR_ROOT',
  'AGY_CLI_BIN',
  'AGY_STATE_DIR',
  'AGY_CLI_MAX_CONCURRENT',
  'AGY_CLI_QUEUE_WAIT_MS',
  'AGY_OAUTH_TOKEN',
  'AGY_INSTALLATION_ID',
];

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-'));
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.REDBTN_RUN_DIR_ROOT = path.join(tmpRoot, 'run');
  process.env.AGY_STATE_DIR = path.join(tmpRoot, 'state');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key] as string;
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/**
 * Write a fake `agy` that speaks the real protocol: it READS one NDJSON message
 * off stdin and WRITES `stream-json` events back.
 *
 * The body is plain JavaScript with three things in scope:
 *
 *   - `out(envelope)` — emit a whole turn: an `init` line, a `step_update`, and
 *     the `{"event":"result","result":<envelope>}` line the executor parses.
 *     Every fixture below is the bare envelope, so the wrapping lives here.
 *   - `emit(obj)` — one raw NDJSON line, for the malformed-stream cases.
 *   - `whenPrompt(fn)` — run `fn(turn)` once stdin has closed, where `turn` is
 *     the parsed NDJSON message. This is the only way to see the prompt now: it
 *     is not an argument any more.
 *
 * A body that answers synchronously still works — `process.stdin` keeps the
 * child alive until EOF, and the executor closes stdin immediately.
 */
function writeFakeAgy(body: string): string {
  const file = path.join(tmpRoot, `fake-agy-${Math.random().toString(36).slice(2, 8)}.js`);
  fs.writeFileSync(
    file,
    `#!${process.execPath}\n` +
      "'use strict';\n" +
      'const fs = require("fs");\n' +
      // Synchronous writes: a `process.stdout.write` to a pipe is async, so an
      // `out(...); process.exit(0)` pair can truncate the envelope.
      'const emit = (o) => fs.writeSync(1, typeof o === "string" ? o : JSON.stringify(o) + "\\n");\n' +
      'const out = (o) => {\n' +
      '  emit({event: "init", conversation_id: (o && o.conversation_id) || "", init: {model: "gemini-helium", cwd: process.cwd(), tools: ["call_mcp_tool"], permission_mode: "request-review"}});\n' +
      '  emit({event: "step_update", step_update: {step_index: 0, state: "DONE", step_type: "user_input"}});\n' +
      '  emit({event: "result", result: o});\n' +
      '};\n' +
      'const err = (s) => fs.writeSync(2, s);\n' +
      'let STDIN = "";\n' +
      'let TURN = null;\n' +
      'const waiting = [];\n' +
      'const whenPrompt = (fn) => { waiting.push(fn); };\n' +
      'process.stdin.setEncoding("utf8");\n' +
      'process.stdin.on("error", () => {});\n' +
      'process.stdin.on("data", (c) => { STDIN += c; });\n' +
      'process.stdin.on("end", () => {\n' +
      '  const line = STDIN.split("\\n").filter(Boolean)[0];\n' +
      '  TURN = line ? JSON.parse(line) : null;\n' +
      '  for (const fn of waiting) fn(TURN);\n' +
      '});\n' +
      body +
      '\n',
    { mode: 0o755 },
  );
  return file;
}

/** Dump argv, env, cwd and the PROMPT so the spawn contract can be asserted. */
function dumpLine(dumpPath: string): string {
  // `cwdEntries` is captured by the CHILD, because the step directory the cwd
  // may fall back into is removed by the executor's `finally` before the test
  // gets to look at it. The dump waits for stdin because the prompt arrives
  // there, and the child stays alive until then.
  return `whenPrompt((turn) => fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), stdin: STDIN, turn: turn, prompt: turn && turn.message && turn.message.content, homeToken: fs.readFileSync(require("path").join(process.env.HOME, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8"), grants: fs.readFileSync(require("path").join(process.env.HOME, ".gemini/config/config.json"), "utf8")})));`;
}

interface FakePublisher {
  toolStart: Any;
  toolComplete: Any;
  toolError: Any;
  events: Array<{ kind: string; name?: string }>;
}

function makePublisher(): FakePublisher {
  const events: Array<{ kind: string; name?: string }> = [];
  return {
    events,
    toolStart: async (_id: string, name: string) => {
      events.push({ kind: 'toolStart', name });
    },
    toolComplete: async () => {
      events.push({ kind: 'toolComplete' });
    },
    toolError: async () => {
      events.push({ kind: 'toolError' });
    },
  };
}

function baseState(runId: string, publisher?: FakePublisher, extra: Record<string, unknown> = {}) {
  const { mcpClient, ...rest } = extra;
  return {
    runId,
    userId: 'user_test',
    runPublisher: publisher,
    mcpClient,
    systemPrefix: 'NODE PREFIX',
    data: { runId, userId: 'user_test', ...rest },
  } as Record<string, unknown>;
}

function stepConfig(over: Record<string, unknown> = {}) {
  return {
    neuronId: 'agy-flash-3-8',
    outputField: 'data.out',
    systemPrompt: 'be terse',
    userPrompt: 'say ok',
    tools: [],
    ...over,
  } as Any;
}

async function runStep(over: Record<string, unknown> = {}, stateOver: Record<string, unknown> = {}) {
  const runId = `run_${Math.random().toString(36).slice(2, 8)}`;
  const usage: Array<{ response: unknown; hint?: string }> = [];
  const publisher = makePublisher();
  const result = await runAgyCliStep({
    config: stepConfig(over),
    state: baseState(runId, publisher, stateOver),
    neuronCfg: NEURON_CFG,
    neuronId: 'agy-flash-3-8',
    userId: 'user_test',
    callRunId: runId,
    abortSignal: undefined,
    emitUsage: (response, hint) => usage.push({ response, hint }),
  });
  return { result, usage, publisher, runId };
}

// =============================================================================
// 1. argv — the security-relevant shape
// =============================================================================

describe('buildAgySpawnArgs', () => {
  it('builds the exact spawn line', () => {
    expect(
      buildAgySpawnArgs({
        model: 'gemini-helium',
        effort: 'high',
        printTimeoutMs: 120_000,
      }),
    ).toEqual([
      '-p=',
      '--model',
      'gemini-helium',
      '--effort',
      'high',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--print-timeout',
      '120s',
    ]);
  });

  it('carries no prompt at all: it goes over stdin', () => {
    // The whole point of the NDJSON path. `-p=` is ONE token — print mode with
    // an empty inline prompt — because `-p` followed by another flag makes the
    // CLI take that flag as the prompt, and a bare trailing `-p` is refused.
    const args = buildAgySpawnArgs({
      model: 'gemini-helium',
      effort: 'low',
      printTimeoutMs: 1000,
    });
    expect(args[0]).toBe('-p=');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('--prompt');
    // And the CLI refuses `--input-format stream-json` without its output twin.
    expect(args[args.indexOf('--input-format') + 1]).toBe('stream-json');
    expect(args[args.indexOf('--output-format') + 1]).toBe('stream-json');
  });

  it('frames the prompt as one NDJSON `user` EVENT, newline-terminated', () => {
    // VERIFIED against agy 1.1.27: the discriminator is `event`. A message keyed
    // `type` is rejected with `stream input message is missing the "event"
    // field`, which would burn a spawn and return no result.
    const line = buildAgyStdinMessage('hello\nworld');
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trimEnd()).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      event: 'user',
      message: { role: 'user', content: 'hello\nworld' },
    });
  });

  it('NEVER passes --dangerously-skip-permissions', () => {
    // The CLI's documented escape from headless deny-by-default. With it, every
    // built-in tool (shell, file write, web fetch) is auto-approved and the
    // whole permission design below is decoration.
    for (const effort of [undefined, 'low', 'high']) {
      const args = buildAgySpawnArgs({
        model: 'gemini-helium',
        effort,
        printTimeoutMs: 1000,
        jsonSchema: '{}',
        conversationId: 'c',
      });
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--mode');
    }
  });

  it('omits --effort entirely when the model refuses one', () => {
    // VERIFIED: `--effort high` with claude-sonnet-4-6 is refused at
    // argument-parse time, before a conversation exists.
    const args = buildAgySpawnArgs({
      model: 'claude-sonnet-4-6',
      effort: undefined,
      printTimeoutMs: 1000,
    });
    expect(args).not.toContain('--effort');
  });

  it('passes --json-schema and --conversation when given', () => {
    const args = buildAgySpawnArgs({
      model: 'gemini-helium-low',
      printTimeoutMs: 90_000,
      jsonSchema: '{"type":"object"}',
      conversationId: 'abc-123',
    });
    expect(args).toContain('--json-schema');
    expect(args[args.indexOf('--json-schema') + 1]).toBe('{"type":"object"}');
    expect(args[args.indexOf('--conversation') + 1]).toBe('abc-123');
  });

  it('converts the print timeout to whole seconds, never below 1', () => {
    const short = buildAgySpawnArgs({ model: 'gemini-helium', printTimeoutMs: 10 });
    expect(short[short.indexOf('--print-timeout') + 1]).toBe('1s');
  });

  it('elides the schema from a log line', () => {
    const args = buildAgySpawnArgs({
      model: 'gemini-helium',
      printTimeoutMs: 1000,
      jsonSchema: `{"a":"${'x'.repeat(4088)}"}`,
    });
    const logged = redactArgvForLog(args);
    expect(logged.join(' ')).not.toContain('xxxx');
    expect(logged).toContain('<4096 bytes>');
  });
});

// =============================================================================
// 2. The child environment
// =============================================================================

describe('buildAgyChildEnv', () => {
  const parent = {
    PATH: '/usr/bin',
    LANG: 'en_GB.UTF-8',
    MONGODB_URI: 'mongodb://prod/redbtn',
    REDIS_URL: 'redis://:pw@10.100.0.3:6379',
    INTERNAL_SERVICE_KEY: 'internal-secret',
    WEBAPP_URL: 'https://app.redbtn.io',
    GEMINI_API_KEY: 'AIza-METERED-KEY',
    GOOGLE_API_KEY: 'AIza-OTHER-KEY',
    GOOGLE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',
    AGY_OAUTH_TOKEN: TOKEN,
  } as NodeJS.ProcessEnv;

  it('is an allowlist, not a filtered copy', () => {
    const env = buildAgyChildEnv({ home: '/step/home', dir: '/step', parentEnv: parent });
    expect(Object.keys(env).sort()).toEqual(
      ['HOME', 'LANG', 'NO_COLOR', 'PATH', 'TERM', 'TMPDIR', 'TZ', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME'].sort(),
    );
  });

  it('never carries the worker credentials', () => {
    const env = buildAgyChildEnv({ home: '/step/home', dir: '/step', parentEnv: parent });
    for (const key of ['MONGODB_URI', 'REDIS_URL', 'INTERNAL_SERVICE_KEY', 'WEBAPP_URL']) {
      expect(env[key]).toBeUndefined();
    }
    expect(JSON.stringify(env)).not.toContain('internal-secret');
  });

  it('never carries a Gemini API key into a SUBSCRIPTION child', () => {
    // The one that is specific to this provider. A leaked GEMINI_API_KEY would
    // let the CLI answer on the metered API while still looking like a
    // subscription run — the exact bill `agy-cli` exists to stop paying.
    const env = buildAgyChildEnv({ home: '/step/home', dir: '/step', parentEnv: parent });
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL']) {
      expect(env[key]).toBeUndefined();
    }
    expect(JSON.stringify(env)).not.toContain('AIza');
  });

  it('never carries the OAuth token as an environment value', () => {
    // Unlike claude-code, the credential here is a FILE inside the private
    // HOME. Keeping it out of the env keeps it out of `/proc/self/environ` and
    // out of every `ps -e` on the worker.
    const env = buildAgyChildEnv({ home: '/step/home', dir: '/step', parentEnv: parent });
    expect(JSON.stringify(env)).not.toContain(TOKEN);
  });

  it('confines HOME, the XDG dirs and TMPDIR to the step directory', () => {
    const env = buildAgyChildEnv({ home: '/step/home', dir: '/step', parentEnv: parent });
    expect(env.HOME).toBe('/step/home');
    expect(env.TMPDIR).toBe('/step');
    expect(env.XDG_CONFIG_HOME).toBe('/step/home/.config');
    expect(env.XDG_CACHE_HOME).toBe('/step/home/.cache');
  });
});

// =============================================================================
// 3. The private HOME
// =============================================================================

describe('buildAgyHome', () => {
  const mcpConfig = {
    mcpServers: {
      redbtn: {
        type: 'stdio',
        command: '/usr/bin/node',
        args: ['/tmp/shim.js'],
        env: { REDBTN_BRIDGE_SOCK: '/tmp/s.sock', REDBTN_BRIDGE_NONCE: 'deadbeef' },
      },
    },
  };

  function build(over: Record<string, unknown> = {}) {
    const home = path.join(tmpRoot, `home-${Math.random().toString(36).slice(2, 6)}`);
    buildAgyHome({ home, token: TOKEN, installationId: 'inst-123', mcpConfig, ...over });
    return home;
  }

  it('writes the credential at the path the CLI actually reads', () => {
    const home = build();
    expect(fs.readFileSync(path.join(home, AGY_HOME_PATHS.token), 'utf8')).toBe(TOKEN);
    expect(fs.readFileSync(path.join(home, AGY_HOME_PATHS.installationId), 'utf8')).toBe('inst-123');
  });

  it('writes the MCP config at .gemini/config, not .gemini/antigravity-cli', () => {
    // Both files exist in a real HOME; only the first is loaded. Confirmed by
    // running `agy mcp add` and diffing the tree, and by `agy mcp list`
    // reporting no servers while only the second was written.
    const home = build();
    const loaded = JSON.parse(fs.readFileSync(path.join(home, AGY_HOME_PATHS.mcpConfig), 'utf8'));
    expect(loaded).toEqual(mcpConfig);
    expect(fs.existsSync(path.join(home, '.gemini/antigravity-cli/mcp_config.json'))).toBe(false);
  });

  it('for a lane, takes the time limit off a tool call and changes nothing else', () => {
    const { redbtn } = mcpConfig.mcpServers;
    expect(withoutCallLimit(mcpConfig)).toEqual({ mcpServers: { redbtn: { ...redbtn, timeoutSeconds: -1 } } });
    expect(redbtn).not.toHaveProperty('timeoutSeconds');
  });

  it('grants exactly the bridge and its schema directory, and denies nothing explicitly', () => {
    // The allow list is the whole policy. `deny` stays EMPTY on purpose: the
    // CLI's headless auto-deny ends a blocked turn in ~3 s, whereas an explicit
    // deny is reported to the model as a refusal it retries against — one
    // measured run burned 165 673 input tokens doing exactly that.
    const home = build();
    const cfg = JSON.parse(fs.readFileSync(path.join(home, AGY_HOME_PATHS.config), 'utf8'));
    const realHome = fs.realpathSync(home);
    expect(cfg.userSettings.globalPermissionGrants).toEqual({
      allow: ['mcp(redbtn/*)', `read_file(${realHome}/.gemini/antigravity-cli/mcp/redbtn)`],
      deny: [],
      ask: [],
    });
    expect(bridgeGrant()).toBe('mcp(redbtn/*)');
    expect(agyGrants(home)).toEqual(cfg.userSettings.globalPermissionGrants.allow);
  });

  it('never grants a command, a file write, a URL, or a read outside the schema dir', () => {
    const home = build();
    const raw = fs.readFileSync(path.join(home, AGY_HOME_PATHS.config), 'utf8');
    for (const action of ['command(', 'write_file(', 'read_url(', 'unsandboxed(']) {
      expect(raw).not.toContain(action);
    }
    const reads = raw.match(/read_file\([^)]*\)/g) ?? [];
    expect(reads).toEqual([schemaDirGrant(home)]);
    expect(schemaDirGrant(home)).toMatch(/\/\.gemini\/antigravity-cli\/mcp\/redbtn\)$/);
    expect(schemaDirGrant(home)).not.toMatch(/read_file\(\/?\)|\*/);
  });

  it('names the subscription auth type in settings.json', () => {
    const home = build();
    const settings = JSON.parse(fs.readFileSync(path.join(home, AGY_HOME_PATHS.settings), 'utf8'));
    expect(settings.security.auth.selectedType).toBe('oauth-personal');
  });

  it('makes every directory 0700 and every file 0600', () => {
    // Not decoration: a 0600 DIRECTORY breaks the CLI outright, because it
    // creates log/, brain/ and conversations/ under it on first run.
    const home = build();
    for (const rel of ['.gemini', '.gemini/antigravity-cli', '.gemini/config']) {
      expect(fs.statSync(path.join(home, rel)).mode & 0o777).toBe(0o700);
    }
    for (const rel of Object.values(AGY_HOME_PATHS)) {
      expect(fs.statSync(path.join(home, rel)).mode & 0o777).toBe(0o600);
    }
  });

  it('omits the installation id when there is none', () => {
    // VERIFIED: the CLI generates one and the run succeeds.
    const home = build({ installationId: undefined });
    expect(fs.existsSync(path.join(home, AGY_HOME_PATHS.installationId))).toBe(false);
  });
});

// =============================================================================
// 4. Model and effort
// =============================================================================

describe('resolveAgyModel', () => {
  it('passes any model id through, including ones this code has never heard of', () => {
    for (const model of ['gemini-helium', 'gemini-4-carbon-high', 'gemini-9-ultra', 'claude-opus-7']) {
      expect(resolveAgyModel(model)).toBe(model);
    }
  });

  it('refuses a flag-shaped or non-string model', () => {
    for (const bad of ['--model', ' ', 'a b', 42, {}]) {
      expect(() => resolveAgyModel(bad)).toThrow(AgyCliError);
    }
  });

  it('refuses a neuron with no model rather than picking one', () => {
    for (const empty of [undefined, null, '']) {
      expect(() => resolveAgyModel(empty)).toThrow(/names no model/);
    }
  });
});

describe('resolveAgyEffort', () => {
  it('passes the level through as written', () => {
    for (const level of ['low', 'high', 'xhigh']) {
      expect(resolveAgyEffort({}, { parameters: { effort: level } })).toBe(level);
    }
  });

  it('prefers the node parameter over the neuron document', () => {
    expect(resolveAgyEffort({ parameters: { effort: 'low' } }, { parameters: { effort: 'high' } })).toBe('low');
  });

  it('names no level when neither does, and never passes a flag', () => {
    expect(resolveAgyEffort({}, {})).toBeUndefined();
    expect(resolveAgyEffort({}, { parameters: { effort: '--model' } })).toBeUndefined();
  });
});

describe('looksLikeBadModel', () => {
  it("recognises the CLI's own refusals", () => {
    // Verbatim from agy 1.4.12 on 2026-12-28.
    expect(
      looksLikeBadModel(
        'error: invalid model selection (--model "gemini-3.8-flash" --effort "high"): --effort is not supported for model "gemini-3.8-flash"',
      ),
    ).toBe(true);
    expect(looksLikeBadModel('RESOURCE_EXHAUSTED: quota exceeded')).toBe(false);
  });
});

// =============================================================================
// 5. The result envelope
// =============================================================================

describe('parseAgyEnvelope', () => {
  it('unwraps the `result` event out of a stream-json stdout', () => {
    // The shipped shape: `init`, a `step_update` per step, then one `result`
    // whose payload is the same envelope `--output-format json` used to print.
    expect(parseAgyEnvelope(STREAM_JSON_STDOUT(SUCCESS_ENVELOPE))).toEqual(SUCCESS_ENVELOPE);
  });

  it('never mistakes `init` or `step_update` for the result', () => {
    // Both are well-formed JSON objects that arrive BEFORE the result, and a
    // `step_update` carries the answer text as a delta. Stopping at either one
    // would report a finished turn as having no usage and no `denied_actions`.
    expect(parseAgyEnvelope(`${INIT_EVENT}\n${STEP_EVENT('partial')}\n`)).toBeNull();
    const full = `${INIT_EVENT}\n${STEP_EVENT('ok-e1\n')}\n${RESULT_EVENT(SUCCESS_ENVELOPE)}\n`;
    expect(parseAgyEnvelope(full)).toEqual(SUCCESS_ENVELOPE);
  });

  it('still parses the bare envelope of `--output-format json`', () => {
    // Kept because the executor is not the only caller: the live policy test
    // and anything invoking `agy -p` by hand get the older single-object shape.
    expect(parseAgyEnvelope(`${JSON.stringify(SUCCESS_ENVELOPE)}\n`)).toEqual(SUCCESS_ENVELOPE);
    expect(parseAgyEnvelope(JSON.stringify(SUCCESS_ENVELOPE, null, 2))).toEqual(SUCCESS_ENVELOPE);
  });

  it('finds the envelope behind a stray banner line', () => {
    // A banner would otherwise turn a completed, paid-for turn into "no result".
    const stdout = `Fetching available models...\n${RESULT_EVENT(SUCCESS_ENVELOPE)}\n`;
    expect(parseAgyEnvelope(stdout)?.response).toBe('ok-e1\n');
  });

  it('returns null for empty or unparseable stdout', () => {
    expect(parseAgyEnvelope('')).toBeNull();
    expect(parseAgyEnvelope('   \n')).toBeNull();
    expect(parseAgyEnvelope('not json at all')).toBeNull();
  });
});

describe('mapAgyUsage', () => {
  it('adds the cache read back into the input total', () => {
    // agy reports `total_tokens: 5555` for `input 5551 + output 4`, EXCLUDING
    // the 8 130 cache reads. Every other provider in the engine — and the
    // Rater — treats `input_tokens` as the total input including cached reads,
    // so passing agy's number through would under-report every cached turn and
    // make an agy step look cheaper than the identical Gemini API step.
    const usage = mapAgyUsage(SUCCESS_ENVELOPE.usage);
    expect(usage.input_tokens).toBe(5551 + 8130);
    expect(usage.uncached_input_tokens).toBe(5551);
    expect(usage.input_token_details.cache_read).toBe(8130);
    expect(usage.output_tokens).toBe(4);
    expect(usage.total_tokens).toBe(5551 + 8130 + 4);
  });

  it('records thinking tokens without double-counting them', () => {
    // `thinking_tokens` are already inside `output_tokens`.
    const usage = mapAgyUsage(TIMEOUT_ENVELOPE.usage);
    expect(usage.thinking_tokens).toBe(10137);
    expect(usage.output_tokens).toBe(13529);
  });

  it('handles a missing usage block', () => {
    const usage = mapAgyUsage(undefined);
    expect(usage.total_tokens).toBe(0);
    expect(usage.input_token_details).toEqual({});
  });

  it('is readable by the shared cache-usage extractor (one reader, both paths)', () => {
    const cache = extractCacheUsage({ usage_metadata: mapAgyUsage(SUCCESS_ENVELOPE.usage) });
    expect(cache?.cacheReadInputTokens).toBe(8130);
  });
});

// =============================================================================
// 6. Text classifiers
// =============================================================================

describe('stripGlogNoise', () => {
  it('drops the pre-google.Init banner but keeps the real diagnostic', () => {
    expect(stripGlogNoise(`${GLOG_NOISE}real failure here`)).toBe('real failure here');
  });

  it('keeps the banner when it is the ONLY thing there', () => {
    // Better a noisy tail than an empty one when a run really did fail.
    expect(stripGlogNoise(GLOG_NOISE)).toContain('CLI settings initialized');
  });
});

describe('looksLikeRateLimit', () => {
  it('matches the shapes the Gemini backends actually use', () => {
    for (const text of [
      'RESOURCE_EXHAUSTED: quota exceeded for model',
      'QUOTA_EXCEEDED',
      'HTTP 429 Too Many Requests',
      'rate limit reached for this subscription',
      'the model is overloaded, please try again',
      'over capacity',
    ]) {
      expect(looksLikeRateLimit(text)).toBe(true);
    }
  });

  it('does NOT match a content refusal or an ordinary failure', () => {
    for (const text of [
      "I can't help with that request.",
      'timeout waiting for response',
      'invalid model selection',
      'authentication failed or timed out',
    ]) {
      expect(looksLikeRateLimit(text)).toBe(false);
    }
  });
});

describe('looksLikeAuthPrompt', () => {
  it('matches the interactive login on its FIRST line', () => {
    // The whole point: recognising it on line one is what lets the executor
    // kill the child instead of parking a worker slot for the CLI's 60 s
    // interactive window.
    expect(looksLikeAuthPrompt(AUTH_STDERR.split('\n')[0])).toBe(true);
    expect(looksLikeAuthPrompt(AUTH_ENVELOPE.error)).toBe(true);
  });

  it('does NOT match a rate limit or a normal turn', () => {
    expect(looksLikeAuthPrompt('RESOURCE_EXHAUSTED')).toBe(false);
    expect(looksLikeAuthPrompt('ok-e1')).toBe(false);
  });
});

describe('redactToken', () => {
  it('removes the credential from anything bound for a log', () => {
    expect(redactToken(`failed with ${TOKEN}`, TOKEN)).toBe(
      'failed with [REDACTED:AGY_OAUTH_TOKEN]',
    );
  });
});

// =============================================================================
// 7. The persistent token cache
// =============================================================================

describe('the token cache', () => {
  it('prefers a refreshed token over the secret it came from', () => {
    const dir = path.join(tmpRoot, 'state-a');
    writeCachedToken(dir, TOKEN, 'ya29.REFRESHED');
    expect(readCachedToken(dir, TOKEN)).toBe('ya29.REFRESHED');
  });

  it('ignores the cache once the SECRET is rotated', () => {
    // Without the seed check, rotating the secret to a different account would
    // be silently undone by a stale cache on every worker.
    const dir = path.join(tmpRoot, 'state-b');
    writeCachedToken(dir, TOKEN, 'ya29.REFRESHED');
    expect(readCachedToken(dir, 'ya29.A-DIFFERENT-ACCOUNT')).toBe('ya29.A-DIFFERENT-ACCOUNT');
  });

  it('falls back to the secret when there is no cache at all', () => {
    expect(readCachedToken(path.join(tmpRoot, 'nope'), TOKEN)).toBe(TOKEN);
  });

  it('writes the cache 0700/0600', () => {
    const dir = path.join(tmpRoot, 'state-c');
    writeCachedToken(dir, TOKEN, TOKEN);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'antigravity-oauth-token')).mode & 0o777).toBe(0o600);
  });

  it('serialises concurrent writers', async () => {
    const dir = path.join(tmpRoot, 'state-d');
    fs.mkdirSync(dir, { recursive: true });
    const order: string[] = [];
    await Promise.all(
      ['a', 'b', 'c'].map((id) =>
        withStateLock(dir, async () => {
          order.push(`${id}:in`);
          await new Promise((r) => setTimeout(r, 10));
          order.push(`${id}:out`);
        }),
      ),
    );
    // Every enter is immediately followed by its own exit: no interleaving.
    for (let i = 0; i < order.length; i += 2) {
      expect(order[i].split(':')[0]).toBe(order[i + 1].split(':')[0]);
    }
  });

  it('breaks a stale lock rather than deadlocking', async () => {
    // The holder may have been SIGKILLed by an OOM or a deploy. A token cache
    // that can deadlock is worse than one that can race.
    const dir = path.join(tmpRoot, 'state-e');
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, '.lock');
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lock, old, old);
    await expect(withStateLock(dir, () => 'through')).resolves.toBe('through');
  });
});

// =============================================================================
// 8. Small helpers
// =============================================================================

describe('helpers', () => {
  it('falls back to a stable placeholder workspace', () => {
    expect(resolveWorkspaceMount({}).tree).toBe('/ws/workspace/tree');
    expect(resolveWorkspaceMount({ data: { ws: { name: 'indy' } } }).tree).toBe('/ws/indy/tree');
  });

  it('confines ws.tree to the mount the validated slug already fixed', () => {
    const escaped = resolveWorkspaceMount({
      data: { ws: { name: 'indy', tree: '/etc/cron.d' } },
    });
    expect(escaped.tree).toBe('/ws/indy/tree');
    const traversal = resolveWorkspaceMount({
      data: { ws: { name: 'indy', tree: '/ws/indy/../../etc' } },
    });
    expect(traversal.tree).toBe('/ws/indy/tree');
  });

  it('reads its knobs from the environment at call time', () => {
    process.env.AGY_CLI_MAX_CONCURRENT = '5';
    expect(maxConcurrent()).toBe(5);
    delete process.env.AGY_CLI_MAX_CONCURRENT;
    expect(maxConcurrent()).toBeUndefined();
    process.env.AGY_STATE_DIR = '/somewhere/else';
    expect(agyStateDir()).toBe('/somewhere/else');
  });
});

// =============================================================================
// 9. runAgyCliStep — end to end against a fake CLI
// =============================================================================

describe('runAgyCliStep', () => {
  it('runs a turn, returns the text, meters the usage and cleans up', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(SUCCESS_ENVELOPE)});`);
    const { result, usage } = await runStep();

    expect(result['data.out']).toBe('ok-e1\n');
    expect(usage).toHaveLength(1);
    expect(usage[0].hint).toBe('agy-cli/gemini-helium');
    expect((usage[0].response as Any).usage_metadata.input_tokens).toBe(5551 + 8130);

    const cli = (result['data._cli'] as Any)['data.out'];
    expect(cli.provider).toBe('agy-cli');
    expect(cli.conversationId).toBe(SUCCESS_ENVELOPE.conversation_id);
    // Subscription-backed: nothing to charge.
    expect(cli.totalCostUsdEstimate).toBe(0);

    // Nothing left on disk — the private HOME holds a live OAuth token. The
    // run root itself survives (it is the worker's, not this step's); what must
    // be gone is everything under it.
    expect(fs.readdirSync(process.env.REDBTN_RUN_DIR_ROOT as string)).toEqual([]);
    expect(__agySlotsInUse()).toBe(0);
    expect(__agyLiveChildCount()).toBe(0);
  });

  it('sends the stored message time through stdin once', async () => {
    const dump = path.join(tmpRoot, 'time.json');
    process.env.AGY_CLI_BIN = writeFakeAgy(dumpLine(dump) + ' out(' + JSON.stringify(SUCCESS_ENVELOPE) + ');');
    await runStep({ userPrompt: '{{state.data.messages}}', messageTimes: { enabled: true } }, {
      messages: [{ role: 'user', content: 'hi', timestamp: '2027-01-01T14:20:00Z' }],
    });
    const { prompt } = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(prompt).toContain('Do not copy');
    expect(prompt.split('=== END SYSTEM INSTRUCTIONS ===\n\n')[1]).toBe('user: [Fri, Jan 1, 2:20 PM] hi');
  });

  it('hands the child an allowlisted env, an empty cwd and both prompts', async () => {
    const dump = path.join(tmpRoot, 'dump.json');
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `${dumpLine(dump)} out(${JSON.stringify(SUCCESS_ENVELOPE)});`,
    );
    process.env.MONGODB_URI = 'mongodb://prod/should-not-leak';
    process.env.GEMINI_API_KEY = 'AIza-SHOULD-NOT-LEAK';
    try {
      await runStep();
    } finally {
      delete process.env.MONGODB_URI;
      delete process.env.GEMINI_API_KEY;
    }

    const seen = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(seen.env.MONGODB_URI).toBeUndefined();
    expect(seen.env.GEMINI_API_KEY).toBeUndefined();
    expect(JSON.stringify(seen.env)).not.toContain(TOKEN);

    // The prompt is ONE NDJSON message on STDIN, not an argument: this CLI has
    // no --system-prompt flag, so the system prompt is delimited inside the one
    // turn, and putting that turn in argv is what used to cap it at 100 KB.
    expect(seen.turn).toMatchObject({ event: 'user', message: { role: 'user' } });
    expect(seen.stdin.endsWith('\n')).toBe(true);
    expect(seen.argv.join('\u0000')).not.toContain('SYSTEM INSTRUCTIONS');
    const prompt = seen.prompt;
    expect(prompt).toContain('=== SYSTEM INSTRUCTIONS ===');
    expect(prompt).toContain('NODE PREFIX');
    expect(prompt).toContain('be terse');
    expect(prompt).toContain('call_mcp_tool');
    expect(prompt).toContain('say ok');

    // The cwd is empty: this CLI auto-discovers GEMINI.md / AGENTS.md /
    // .agents/rules from it, so anything in there becomes instructions.
    expect(seen.cwdEntries).toEqual([]);

    // The credential reaches the child as a FILE inside its private HOME, and
    // the only permission grant it finds there is the bridge.
    expect(seen.homeToken).toBe(TOKEN);
    const granted = JSON.parse(seen.grants).userSettings.globalPermissionGrants;
    expect(granted.deny).toEqual([]);
    expect(granted.ask).toEqual([]);
    expect(granted.allow).toHaveLength(2);
    expect(granted.allow[0]).toBe('mcp(redbtn/*)');
    expect(granted.allow[1]).toMatch(/^read_file\(.*\/home\/\.gemini\/antigravity-cli\/mcp\/redbtn\)$/);
  });

  it('bridges MCP tools to agy-cli child process via run-bridge', async () => {
    const dump = path.join(tmpRoot, 'mcp-dump.json');
    const fakeAgyScript = `
const net = require('net');
const path = require('path');

const mcpConfigPath = path.join(process.env.HOME, '.gemini/config/mcp_config.json');
if (!fs.existsSync(mcpConfigPath)) {
  fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ error: 'mcp_config.json not found: ' + mcpConfigPath }));
  out(${JSON.stringify(SUCCESS_ENVELOPE)});
  return;
}
const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
const redbtnServer = mcpConfig.mcpServers && mcpConfig.mcpServers.redbtn;
if (!redbtnServer || !redbtnServer.env || !redbtnServer.env.REDBTN_BRIDGE_SOCK) {
  fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ error: 'redbtn server config not found in mcp_config.json', mcpConfig }));
  out(${JSON.stringify(SUCCESS_ENVELOPE)});
  return;
}
const socketPath = redbtnServer.env.REDBTN_BRIDGE_SOCK;
const nonce = redbtnServer.env.REDBTN_BRIDGE_NONCE;

const socket = net.connect(socketPath, () => {
  socket.write(JSON.stringify({ redbtn: 'auth', nonce }) + '\\n');
  socket.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  }) + '\\n');
});

socket.on('error', (err) => {
  fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ error: 'socket error: ' + err.message }));
  out(${JSON.stringify(SUCCESS_ENVELOPE)});
});

let buffer = '';
const responses = [];
socket.on('data', (chunk) => {
  buffer += chunk.toString();
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    responses.push(msg);
    if (msg.id === 1) {
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\\n');
    } else if (msg.id === 2) {
      socket.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'my_mcp__query_card', arguments: { cardId: 'c-99' } }
      }) + '\\n');
    } else if (msg.id === 3) {
      fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ responses }));
      socket.end();
      out(${JSON.stringify(SUCCESS_ENVELOPE)});
    }
  }
});
`;
    process.env.AGY_CLI_BIN = writeFakeAgy(fakeAgyScript);

    let mcpToolInvoked = false;
    const fakeMcpClient = {
      findTool: (name: string) => ({
        tool: { name, description: 'Query card details', inputSchema: { type: 'object' } },
      }),
      callTool: async (toolName: string, args: any) => {
        mcpToolInvoked = true;
        return { content: [{ type: 'text', text: JSON.stringify({ cardId: args.cardId, title: 'Card 99' }) }] };
      },
    };

    await runStep(
      { tools: ['mcp:my_mcp.query_card'] },
      { mcpClient: fakeMcpClient },
    );

    expect(fs.existsSync(dump)).toBe(true);
    const dumpData = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(dumpData.error).toBeUndefined();
    const listResp = dumpData.responses.find((r: any) => r.id === 2);
    expect(listResp).toBeDefined();
    const toolNames = listResp.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('my_mcp__query_card');

    const callResp = dumpData.responses.find((r: any) => r.id === 3);
    expect(callResp).toBeDefined();
    expect(callResp.result.isError).toBeUndefined();
    expect(callResp.result.content[0].text).toContain('Card 99');
    expect(mcpToolInvoked).toBe(true);
  });

  it('classifies a capped subscription as agy_rate_limited', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `out(${JSON.stringify({
        ...AUTH_ENVELOPE,
        error: 'RESOURCE_EXHAUSTED: quota exceeded for gemini-helium',
      })});`,
    );
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_rate_limited' });
  });

  it('classifies a dead credential as agy_auth_required, from the ENVELOPE', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(AUTH_ENVELOPE)});`);
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_auth_required' });
  });

  it('kills the child the moment it asks for an interactive login', async () => {
    // The real CLI blocks for 60 s waiting for a human to paste a code. The
    // executor must not hold a worker slot for that, so it matches the prompt
    // on stderr AS IT ARRIVES rather than waiting for the envelope.
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `err(${JSON.stringify(AUTH_STDERR)});\nsetTimeout(() => { out(${JSON.stringify(AUTH_ENVELOPE)}); }, 60000);`,
    );
    const started = Date.now();
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_auth_required' });
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("maps the CLI's own print timeout to agy_timeout", async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(TIMEOUT_ENVELOPE)});`);
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_timeout' });
  });

  it('kills the child on the wall clock and reports agy_timeout', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy('setTimeout(() => {}, 60000);');
    await expect(runStep({ timeoutMs: 1500 })).rejects.toMatchObject({ code: 'agy_timeout' });
    expect(__agyLiveChildCount()).toBe(0);
  });

  it('fails the step when the policy blocked the turn, instead of returning ""', async () => {
    // The security case. `status` is SUCCESS and `response` is empty, so a naive
    // reading writes '' into graph state and the run carries on as though the
    // step worked — which is exactly how a denied tool call becomes invisible.
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(DENIED_ENVELOPE)});`);
    const err = await runStep().catch((e) => e);
    expect(err.code).toBe('agy_tool_denied');
    expect(err.message).toContain('RunCommand');
  });

  it('audits every denial onto the run record, even when the turn answered', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `out(${JSON.stringify({ ...DENIED_ENVELOPE, response: 'I could not run that.' })});`,
    );
    const { result, publisher } = await runStep();
    expect(result['data.out']).toBe('I could not run that.');
    expect(publisher.events).toEqual([
      { kind: 'toolStart', name: 'RunCommand' },
      { kind: 'toolError' },
    ]);
    expect((result['data._cli'] as Any)['data.out'].permissionDenials).toBe(1);
  });

  it('reports agy_spawn_failed when the binary is not there', async () => {
    process.env.AGY_CLI_BIN = path.join(tmpRoot, 'no-such-agy');
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_spawn_failed' });
  });

  it('reports agy_failed when the CLI writes no envelope at all', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(`err("boom\\n"); process.exit(3);`);
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_failed' });
  });

  it('strips the glog banner from a failure message but keeps the diagnostic', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `err(${JSON.stringify(`${GLOG_NOISE}the real problem\n`)}); process.exit(1);`,
    );
    const err = await runStep().catch((e) => e);
    expect(err.message).toContain('the real problem');
    expect(err.message).not.toContain('logging before google.Init');
  });

  it('returns structured output as a PARSED object, from structured_output', async () => {
    // Every other provider hands the graph an object, so `{{state.data.out.name}}`
    // must resolve here too. `structured_output` is preferred over the response
    // text because the text has been observed carrying the CLI's own
    // toolAction/toolSummary keys alongside the schema's.
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `out(${JSON.stringify({
        ...SUCCESS_ENVELOPE,
        response: '{"age":36,"name":"Ada","toolAction":"Finishing task"}\n',
        structured_output: { age: 36, name: 'Ada' },
      })});`,
    );
    const { result } = await runStep({
      structuredOutput: { schema: { type: 'object', properties: { name: { type: 'string' } } } },
    });
    expect(result['data.out']).toEqual({ age: 36, name: 'Ada' });
  });

  it('carries a 200 KB prompt through stdin, whole', async () => {
    // The regression this path exists for. 200 KB is twice the argv ceiling the
    // provider shipped with, and `MAX_ARG_STRLEN` would have refused it before a
    // turn was spent. The fake reports the byte count and the LAST characters it
    // received, so a truncated pipe fails the assertion rather than passing
    // quietly on a prefix.
    const filler = 'The Boulanger Institute ledger. '.repeat(6600); // ~211 KB
    const userPrompt = `${filler}\nSECRET-NEEDLE-VALUE: 84317`;
    expect(Buffer.byteLength(userPrompt, 'utf8')).toBeGreaterThan(200 * 1024);

    process.env.AGY_CLI_BIN = writeFakeAgy(
      'whenPrompt((turn) => { const p = turn.message.content; out(' +
        `Object.assign({}, ${JSON.stringify(SUCCESS_ENVELOPE)}, ` +
        '{response: "bytes=" + Buffer.byteLength(p, "utf8") + " tail=" + p.slice(-26)})); });',
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer: unknown;
    let warnings = '';
    try {
      const { result } = await runStep({ userPrompt });
      answer = result['data.out'];
      // Read the calls BEFORE restoring: `mockRestore` clears them.
      warnings = warn.mock.calls.flat().join(' ');
    } finally {
      warn.mockRestore();
    }

    // The system preamble is prepended, so the child sees MORE than was sent.
    const bytes = Number(String(answer).match(/bytes=(\d+)/)?.[1]);
    expect(bytes).toBeGreaterThan(Buffer.byteLength(userPrompt, 'utf8'));
    // …and the tail survived, which is the half a truncating transport loses.
    expect(String(answer)).toContain('tail=SECRET-NEEDLE-VALUE: 84317');

    // Past the point where agy itself starts silently truncating, an operator
    // gets told — the CLI reports SUCCESS either way.
    expect(bytes).toBeGreaterThan(PROMPT_TRUNCATION_WARN_BYTES);
    expect(warnings).toContain('silently');
  }, 30_000);

  it('refuses a prompt past the sanity bound, before a turn is spent', async () => {
    // Not an argv limit any more — 4 MiB is past any context this CLI drives.
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(SUCCESS_ENVELOPE)});`);
    await expect(runStep({ userPrompt: 'x'.repeat(MAX_PROMPT_BYTES + 1) })).rejects.toMatchObject({
      code: 'agy_prompt_too_large',
    });
  }, 30_000);

  it('refuses to run with no credential anywhere', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(SUCCESS_ENVELOPE)});`);
    const runId = 'run_notoken';
    await expect(
      runAgyCliStep({
        config: stepConfig(),
        state: baseState(runId),
        neuronCfg: { ...NEURON_CFG, apiKey: undefined },
        neuronId: 'agy-flash-3-8',
        userId: 'user_test',
        callRunId: runId,
        abortSignal: undefined,
        emitUsage: () => {},
      }),
    ).rejects.toMatchObject({ code: 'agy_no_token' });
  });

  it('accepts AGY_OAUTH_TOKEN as the worker-level fallback credential', async () => {
    process.env.AGY_OAUTH_TOKEN = 'ya29.FROM-THE-WORKER-ENV';
    process.env.AGY_CLI_BIN = writeFakeAgy(`out(${JSON.stringify(SUCCESS_ENVELOPE)});`);
    const runId = 'run_envtoken';
    const result = await runAgyCliStep({
      config: stepConfig(),
      state: baseState(runId),
      neuronCfg: { ...NEURON_CFG, apiKey: undefined },
      neuronId: 'agy-flash-3-8',
      userId: 'user_test',
      callRunId: runId,
      abortSignal: undefined,
      emitUsage: () => {},
    });
    expect(result['data.out']).toBe('ok-e1\n');
  });

  it('caches a token the CLI refreshed, so the next run starts from it', async () => {
    // The CLI rewrites the token file in place when it refreshes. A purely
    // per-run HOME would throw that away and eventually strand the platform on
    // an expired credential.
    const tokenPath = AGY_HOME_PATHS.token;
    process.env.AGY_CLI_BIN = writeFakeAgy(
      'const home = process.env.HOME;\n' +
        `fs.writeFileSync(require("path").join(home, ${JSON.stringify(tokenPath)}), "ya29.REFRESHED-BY-THE-CLI");\n` +
        `out(${JSON.stringify(SUCCESS_ENVELOPE)});`,
    );
    await runStep();
    expect(readCachedToken(process.env.AGY_STATE_DIR as string, TOKEN)).toBe(
      'ya29.REFRESHED-BY-THE-CLI',
    );
  });

  it('caches a refresh even when the turn itself failed', async () => {
    // A run that failed may still have refreshed the credential on its way in;
    // discarding it would make the next run fail the same way.
    process.env.AGY_CLI_BIN = writeFakeAgy(
      'const home = process.env.HOME;\n' +
        `fs.writeFileSync(require("path").join(home, ${JSON.stringify(AGY_HOME_PATHS.token)}), "ya29.REFRESHED-THEN-FAILED");\n` +
        `out(${JSON.stringify({ ...AUTH_ENVELOPE, error: 'RESOURCE_EXHAUSTED' })});`,
    );
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_rate_limited' });
    expect(readCachedToken(process.env.AGY_STATE_DIR as string, TOKEN)).toBe(
      'ya29.REFRESHED-THEN-FAILED',
    );
  });

  it('queues past the concurrency limit and fails with agy_queue_timeout', async () => {
    process.env.AGY_CLI_MAX_CONCURRENT = '1';
    process.env.AGY_CLI_QUEUE_WAIT_MS = '250';
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `setTimeout(() => { out(${JSON.stringify(SUCCESS_ENVELOPE)}); }, 3000);`,
    );
    const first = runStep();
    // Let the first step take the only slot before the second asks for one.
    await new Promise((r) => setTimeout(r, 200));
    await expect(runStep()).rejects.toMatchObject({ code: 'agy_queue_timeout' });
    await first;
    expect(__agySlotsInUse()).toBe(0);
  });

  it('carries the queue wait out on `_cli` and logs the admission', async () => {
    // A wait is invisible in the run archive unless the step carries it out:
    // `durationMs` is the CLI's own clock and only starts once the slot is
    // held. The log line is for the worker; `queuedMs` is for the archive.
    process.env.AGY_CLI_MAX_CONCURRENT = '1';
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `setTimeout(() => { out(${JSON.stringify(SUCCESS_ENVELOPE)}); }, 2500);`,
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = runStep({ timeoutMs: 60_000 });
      // Let the first step take the only slot before the second asks for one.
      await new Promise((r) => setTimeout(r, 250));
      const second = runStep({ timeoutMs: 60_000 });
      const [ran, queued] = await Promise.all([first, second]);

      type CliBag = Record<string, { queuedMs: number }>;
      expect((ran.result['data._cli'] as CliBag)['data.out'].queuedMs).toBeLessThan(100);
      expect((queued.result['data._cli'] as CliBag)['data.out'].queuedMs).toBeGreaterThan(1000);

      const admitted = warn.mock.calls
        .map((args) => args.map(String).join(' '))
        .filter((line) => /admitted after \d+ ms waiting for a CLI slot/.test(line));
      expect(admitted).toHaveLength(1); // the step that waited, and only it
    } finally {
      warn.mockRestore();
    }
  });
});

// =============================================================================
// 10. Host login (the local-hub `keychain` sentinel) and live text streaming
// =============================================================================

describe('host login', () => {
  const JSON_TOKEN = JSON.stringify({ token: { access_token: 'ya29.HOST' }, auth_method: 'oauth', id_token: 'x' });

  it('recognises the sentinels, case-insensitively, and nothing else', () => {
    for (const v of ['keychain', 'KEYCHAIN', ' host ', 'local']) expect(isAgyHostLoginSentinel(v)).toBe(true);
    for (const v of ['', 'ya29.real-token', 'keychains', undefined, 42]) expect(isAgyHostLoginSentinel(v)).toBe(false);
  });

  it('decodes the macOS go-keyring item into the token-file JSON', () => {
    const item = `go-keyring-base64:${Buffer.from(JSON_TOKEN).toString('base64')}\n`;
    expect(decodeKeychainAgyToken(item)).toBe(JSON_TOKEN);
    // Anything else passes through (the Linux file is already the JSON).
    expect(decodeKeychainAgyToken(` ${JSON_TOKEN} `)).toBe(JSON_TOKEN);
  });

  it('reads the keychain on darwin and the token file elsewhere', () => {
    const item = `go-keyring-base64:${Buffer.from(JSON_TOKEN).toString('base64')}`;
    expect(readHostAgyToken({ platform: 'darwin', readKeychain: () => item, hostHome: tmpRoot })).toBe(JSON_TOKEN);

    const hostHome = path.join(tmpRoot, 'hosthome');
    fs.mkdirSync(path.join(hostHome, '.gemini/antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(hostHome, '.gemini/antigravity-cli/antigravity-oauth-token'), `${JSON_TOKEN}\n`);
    expect(readHostAgyToken({ platform: 'linux', hostHome })).toBe(JSON_TOKEN);
    // A failed keychain read falls back to the file.
    expect(
      readHostAgyToken({ platform: 'darwin', readKeychain: () => { throw new Error('no item'); }, hostHome }),
    ).toBe(JSON_TOKEN);
    expect(readHostAgyToken({ platform: 'linux', hostHome: path.join(tmpRoot, 'nobody') })).toBe('');
  });

  it('runs a turn on the host login: the token reaches only the private HOME, nothing is cached', async () => {
    const hostHome = path.join(tmpRoot, 'hosthome2');
    fs.mkdirSync(path.join(hostHome, '.gemini/antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(hostHome, '.gemini/antigravity-cli/antigravity-oauth-token'), JSON_TOKEN);
    const dump = path.join(tmpRoot, 'host-dump.json');
    process.env.AGY_CLI_BIN = writeFakeAgy(`${dumpLine(dump)} out(${JSON.stringify(SUCCESS_ENVELOPE)});`);
    const savedHostHome = process.env.AGY_HOST_HOME;
    const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    process.env.AGY_HOST_HOME = hostHome;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const runId = `run_${Math.random().toString(36).slice(2, 8)}`;
      const result = await runAgyCliStep({
        config: stepConfig(),
        state: baseState(runId, makePublisher()),
        neuronCfg: { ...NEURON_CFG, apiKey: 'keychain' },
        neuronId: 'agy-flash-3-8',
        userId: 'user_test',
        callRunId: runId,
        abortSignal: undefined,
        emitUsage: () => {},
      });
      expect(result['data.out']).toBe('ok-e1\n');
    } finally {
      if (savedPlatform) Object.defineProperty(process, 'platform', savedPlatform);
      if (savedHostHome === undefined) delete process.env.AGY_HOST_HOME;
      else process.env.AGY_HOST_HOME = savedHostHome;
    }
    const seen = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(seen.homeToken).toBe(JSON_TOKEN);
    expect(JSON.stringify(seen.env)).not.toContain('ya29.HOST');
    // No cache: the host login is the only source of truth.
    expect(fs.existsSync(path.join(process.env.AGY_STATE_DIR as string, 'antigravity-oauth-token'))).toBe(false);
  });

  it('fails with agy_no_token, naming the fix, when the host has no login', async () => {
    const savedHostHome = process.env.AGY_HOST_HOME;
    const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    process.env.AGY_HOST_HOME = path.join(tmpRoot, 'empty-home');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const runId = `run_${Math.random().toString(36).slice(2, 8)}`;
      await expect(
        runAgyCliStep({
          config: stepConfig(),
          state: baseState(runId, makePublisher()),
          neuronCfg: { ...NEURON_CFG, apiKey: 'keychain' },
          neuronId: 'agy-flash-3-8',
          userId: 'user_test',
          callRunId: runId,
          abortSignal: undefined,
          emitUsage: () => {},
        }),
      ).rejects.toMatchObject({ code: 'agy_no_token', message: expect.stringContaining('Run `agy` once') });
    } finally {
      if (savedPlatform) Object.defineProperty(process, 'platform', savedPlatform);
      if (savedHostHome === undefined) delete process.env.AGY_HOST_HOME;
      else process.env.AGY_HOST_HOME = savedHostHome;
    }
  });
});

describe('live text streaming', () => {
  it('agyTextDelta takes agent_response deltas only', () => {
    const line = (o: unknown) => JSON.stringify(o);
    expect(agyTextDelta(line({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hi' } }))).toBe('Hi');
    expect(agyTextDelta(line({ event: 'step_update', step_update: { step_type: 'tool', text_delta: 'x' } }))).toBe('');
    expect(agyTextDelta(line({ event: 'result', result: { response: 'x', text_delta: 'x' } }))).toBe('');
    expect(agyTextDelta('not json text_delta')).toBe('');
  });

  it('publishes each delta in order when the node streams, and leaves the answer alone when they agree', async () => {
    const response = 'I will call now.\nIt is 2031.\n';
    const deltas = ['I will ', 'call now.', '\n', 'It is ', '2031.', '\n'];
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `whenPrompt(() => {\n` +
        `  emit({event: "init", init: {model: "gemini-helium"}});\n` +
        deltas
          .map((d, i) => `  emit({event: "step_update", step_update: {step_index: ${i < 3 ? 1 : 3}, state: "ACTIVE", step_type: "agent_response", text_delta: ${JSON.stringify(d)}}});\n`)
          .join('') +
        `  emit({event: "step_update", step_update: {step_index: 2, state: "DONE", step_type: "tool", tool_name: "call_mcp_tool", text_delta: "NOT-ANSWER"}});\n` +
        `  emit({event: "result", result: ${JSON.stringify({ ...SUCCESS_ENVELOPE, response })}});\n` +
        `});`,
    );
    const chunks: string[] = [];
    const replaced: string[] = [];
    const publisher = {
      ...makePublisher(),
      chunk: async (t: string) => { await new Promise((r) => setTimeout(r, 5)); chunks.push(t); },
      replaceOutputContent: async (t: string) => { replaced.push(t); },
    };
    const runId = `run_${Math.random().toString(36).slice(2, 8)}`;
    const result = await runAgyCliStep({
      config: stepConfig({ stream: true }),
      state: baseState(runId, publisher as Any),
      neuronCfg: NEURON_CFG,
      neuronId: 'agy-flash-3-8',
      userId: 'user_test',
      callRunId: runId,
      abortSignal: undefined,
      emitUsage: () => {},
    });
    expect(chunks).toEqual(deltas);
    expect(chunks.join('')).toBe(response);
    expect(result['data.out']).toBe(response);
    expect(replaced).toEqual([]);
  });

  it('does not publish when the node did not ask to stream', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(
      `whenPrompt(() => { emit({event: "step_update", step_update: {step_type: "agent_response", text_delta: "ok-e1\\n"}}); emit({event: "result", result: ${JSON.stringify(SUCCESS_ENVELOPE)}}); });`,
    );
    const chunks: string[] = [];
    const publisher = { ...makePublisher(), chunk: async (t: string) => { chunks.push(t); } };
    const runId = `run_${Math.random().toString(36).slice(2, 8)}`;
    await runAgyCliStep({
      config: stepConfig(),
      state: baseState(runId, publisher as Any),
      neuronCfg: NEURON_CFG,
      neuronId: 'agy-flash-3-8',
      userId: 'user_test',
      callRunId: runId,
      abortSignal: undefined,
      emitUsage: () => {},
    });
    expect(chunks).toEqual([]);
  });
});

// =============================================================================
// Very large stdout
// =============================================================================

/** Child code: write a line, waiting while the pipe is full. */
const PUT_LINE = `const put = (o) => {
  const buf = Buffer.from(JSON.stringify(o) + "\\n");
  for (let at = 0; at < buf.length;) {
    try { at += require("fs").writeSync(1, buf, at); } catch (e) { if (e.code !== "EAGAIN") throw e; }
  }
};
const MB = "y".repeat(1024 * 1024);
`;

describe('runAgyCliStep with more than 100 MB of stdout', () => {
  it('finishes with the tail of the answer and the usage', async () => {
    process.env.AGY_CLI_BIN = writeFakeAgy(`${PUT_LINE}
      for (let i = 0; i < 105; i++) {
        put({ event: "step_update", step_update: { step_index: i, step_type: "agent_response", text_delta: MB } });
      }
      put({ event: "result", result: { ...${JSON.stringify(SUCCESS_ENVELOPE)}, response: MB.repeat(20) + "END-OF-REPORT" } });
    `);
    const { result, usage } = await runStep({ stream: true });
    const out = result['data.out'] as string;
    expect(out.endsWith('END-OF-REPORT')).toBe(true);
    expect(out.length).toBeLessThan(2 * 1024 * 1024);
    expect((usage[0].response as Any).usage_metadata.input_tokens).toBe(5551 + 8130);
  }, 120_000);
});
