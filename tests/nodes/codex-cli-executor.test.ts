/**
 * `codex-cli` neuron executor contract tests.
 *
 * Covers:
 *   1. Arguments: exact `codex exec` and `codex exec resume` argv, prompt via
 *      stdin (`-`), `--output-schema`, and absence of all approval/sandbox
 *      escape flags.
 *   2. Environment: allowlist built from nothing; never carries `OPENAI_API_KEY`,
 *      `CODEX_API_KEY`, `OPENAI_BASE_URL`, worker DB/Redis/internal secrets, or
 *      OAuth tokens.
 *   3. Config lockdown & private CODEX_HOME: `"/" = "none"`, network disabled,
 *      `[agents] enabled = false`, `web_search = "disabled"`, all built-in
 *      features and bundled system skills disabled, `approval_policy = "on-request"`
 *      with `approvals_reviewer = "user"`, selective `[mcp_servers.redbtn]` with
 *      `default_tools_approval_mode = "approve"` and `enabled_tools`, 0700/0600
 *      permissions, and `refresh_token: ""` in the child's `auth.json`.
 *   4. JSONL parsing, usage mapping (including `extractCacheUsage`), structured
 *      output, streaming, and real `run-bridge` MCP calls.
 *   5. Fail-closed denial of built-in abilities (`command_execution`,
 *      `file_change`, `collab_tool_call`, `web_search`, non-`redbtn` MCP server).
 *   6. Error classification: usage limit (`codex_rate_limited`), sign-in failure
 *      (`codex_auth_required`), unknown model (`codex_bad_model`), abort and
 *      timeout handling, and nothing left on disk.
 *   7. Coordinated OAuth refresh: two concurrent steps refreshing the same
 *      expiring token under a shared Redis lock perform exactly one OAuth HTTP
 *      call, persist the rotated `auth.json` back to RedSecrets before either
 *      child spawns, and give both children the fresh access token with
 *      `refresh_token` stripped.
 *   8. Step resume rollout collection and restoration.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  runCodexCliStep,
  buildCodexChildEnv,
  buildCodexConfigToml,
  buildCodexHome,
  buildCodexSpawnArgs,
  parseCodexJsonl,
  mapCodexUsage,
  checkForbiddenCodexItem,
  resolveCodexModel,
  resolveCodexEffort,
  looksLikeCodexAuthError,
  looksLikeCodexRateLimit,
  looksLikeCodexBadModel,
  collectCodexRollout,
  restoreCodexRollout,
  CodexCliError,
  CODEX_DISABLED_FEATURES,
  CODEX_BUNDLED_SYSTEM_SKILLS,
  __codexSlotsInUse,
  __codexLiveChildCount,
} from '../../src/lib/nodes/universal/executors/codexCliExecutor';
import {
  parseCodexAuthJson,
  codexAuthNeedsRefresh,
  buildChildCodexAuthJson,
  decodeJwtExpMs,
  prepareCodexAuth,
  AUTH_LOCK_TTL_MS,
  AUTH_LOCK_WAIT_MS,
  OAUTH_REFRESH_TIMEOUT_MS,
  SECRET_WRITE_RETRY_MS,
  type CodexAuthStore,
  type CodexLockRedisClient,
  type CodexSecretLocation,
} from '../../src/lib/nodes/universal/executors/codexCliAuth';
import { classifyFallbackTrigger } from '../../src/lib/nodes/universal/executors/neuronFallback';
import { extractCacheUsage } from '../../src/lib/neurons/prompt-cache';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import nowTool from '../../src/lib/tools/native/now';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// =============================================================================
// Helpers & Fixtures (real wire shapes verified on codex-cli 0.177.3)
// =============================================================================

function makeFakeJwt(expSeconds: number, sub = 'user-test'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub, exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.fakesig`;
}

function makeAuthJson(opts: {
  expSeconds?: number;
  lastRefresh?: string;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  accountId?: string;
} = {}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSeconds = opts.expSeconds ?? nowSec + 5 * 24 * 3600;
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: opts.idToken ?? makeFakeJwt(expSeconds, 'id-test'),
      access_token: opts.accessToken ?? makeFakeJwt(expSeconds, 'acc-test'),
      refresh_token: opts.refreshToken ?? 'rt_FAKE_REFRESH_TOKEN_FOR_TESTS_001',
      account_id: opts.accountId ?? 'acct_test_001',
    },
    last_refresh: opts.lastRefresh ?? new Date().toISOString(),
  });
}

const FRESH_AUTH_JSON = makeAuthJson();

const SUCCESS_JSONL = [
  JSON.stringify({ type: 'thread.started', thread_id: '01a2c289-64e3-7e92-9b7a-b9973a81258a' }),
  JSON.stringify({ type: 'turn.started' }),
  JSON.stringify({
    type: 'item.completed',
    item: { id: 'item_0', type: 'agent_message', text: 'Checking...', phase: 'commentary' },
  }),
  JSON.stringify({
    type: 'item.started',
    item: {
      id: 'item_1',
      type: 'mcp_tool_call',
      server: 'redbtn',
      tool: 'now',
      arguments: { format: 'iso' },
      result: null,
      error: null,
      status: 'in_progress',
    },
  }),
  JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'item_1',
      type: 'mcp_tool_call',
      server: 'redbtn',
      tool: 'now',
      arguments: { format: 'iso' },
      result: { content: [{ type: 'text', text: '2026-12-29T16:00:00Z' }], structured_content: null },
      error: null,
      status: 'completed',
    },
  }),
  JSON.stringify({
    type: 'item.completed',
    item: { id: 'item_2', type: 'agent_message', text: 'PONG', phase: 'final_answer' },
  }),
  JSON.stringify({
    type: 'turn.completed',
    usage: {
      input_tokens: 16611,
      cached_input_tokens: 16302,
      cache_write_input_tokens: 0,
      output_tokens: 110,
      reasoning_output_tokens: 24,
    },
  }),
].join('\n') + '\n';

let tmpRoot: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'REDBTN_RUN_DIR_ROOT',
  'CODEX_CLI_BIN',
  'CODEX_CLI_MAX_CONCURRENT',
  'CODEX_CLI_QUEUE_WAIT_MS',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'MONGODB_URI',
  'REDIS_URL',
  'INTERNAL_SERVICE_KEY',
];

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-test-'));
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.REDBTN_RUN_DIR_ROOT = path.join(tmpRoot, 'run');
  // Seed hazardous env vars on the parent worker to verify the allowlist blocks them all.
  process.env.OPENAI_API_KEY = 'sk-PARENT-METERED-KEY-MUST-NOT-LEAK';
  process.env.CODEX_API_KEY = 'sk-CODEX-METERED-KEY-MUST-NOT-LEAK';
  process.env.MONGODB_URI = 'mongodb://prod-secret/redbtn';
  process.env.INTERNAL_SERVICE_KEY = 'internal-worker-secret-xyz';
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

function walkDir(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkDir(full));
    else out.push(full);
  }
  return out;
}

/** Generate a fake `codex` executable Node script. */
function writeFakeCodex(body: string): string {
  const file = path.join(tmpRoot, `fake-codex-${Math.random().toString(36).slice(2, 8)}.js`);
  fs.writeFileSync(
    file,
    `#!${process.execPath}\n` +
      "'use strict';\n" +
      'const fs = require("fs");\n' +
      'const path = require("path");\n' +
      'const emit = (o) => fs.writeSync(1, (typeof o === "string" ? o : JSON.stringify(o)) + "\\n");\n' +
      'const err = (s) => fs.writeSync(2, s);\n' +
      'let STDIN = "";\n' +
      'const waiting = [];\n' +
      'const whenStdin = (fn) => waiting.push(fn);\n' +
      'process.stdin.setEncoding("utf8");\n' +
      'process.stdin.on("error", () => {});\n' +
      'process.stdin.on("data", (c) => { STDIN += c; });\n' +
      'process.stdin.on("end", () => { for (const fn of waiting) fn(STDIN); });\n' +
      body +
      '\n',
    { mode: 0o755 },
  );
  return file;
}

function makePublisher() {
  const events: Array<{ kind: string; name?: string; text?: string }> = [];
  return {
    events,
    toolStart: vi.fn(async (_id: string, name: string) => {
      events.push({ kind: 'toolStart', name });
    }),
    toolComplete: vi.fn(async () => {
      events.push({ kind: 'toolComplete' });
    }),
    toolError: vi.fn(async (_id: string, error: string) => {
      events.push({ kind: 'toolError', text: error });
    }),
    chunk: vi.fn(async (text: string) => {
      events.push({ kind: 'chunk', text });
    }),
    replaceOutputContent: vi.fn(async (text: string) => {
      events.push({ kind: 'replace', text });
    }),
  };
}

/** In-memory shared Redis lock mock for concurrency tests. */
function createInMemoryRedisLock(): {
  client: CodexLockRedisClient;
  factory: () => Promise<CodexLockRedisClient>;
  locks: Map<string, { value: string; expiresAt: number }>;
} {
  const locks = new Map<string, { value: string; expiresAt: number }>();
  const client: CodexLockRedisClient = {
    async set(key, value, _px, ttlMs, _nx) {
      const existing = locks.get(key);
      if (existing && existing.expiresAt > Date.now()) return null;
      locks.set(key, { value, expiresAt: Date.now() + ttlMs });
      return 'OK';
    },
    async eval(_script, _n, ...args) {
      const key = String(args[0]);
      const token = String(args[1]);
      const existing = locks.get(key);
      if (existing && existing.value === token) {
        locks.delete(key);
        return 1;
      }
      return 0;
    },
    async quit() {
      return 'OK';
    },
  };
  return { client, factory: async () => client, locks };
}

function makeInMemoryAuthStore(initialRaw: string): {
  store: CodexAuthStore;
  writes: string[];
  getCurrent: () => string;
} {
  let current = initialRaw;
  const writes: string[] = [];
  const loc: CodexSecretLocation = {
    name: 'CODEX_AUTH_JSON',
    appName: 'redbtn',
    scope: 'user',
    scopeId: 'user_test',
    userId: 'user_test',
  };
  return {
    writes,
    getCurrent: () => current,
    store: {
      async read() {
        return { raw: current, location: loc };
      },
      async write(raw) {
        current = raw;
        writes.push(raw);
      },
    },
  };
}

function baseNeuronCfg(over: Record<string, unknown> = {}) {
  return {
    id: 'codex-gpt-6-sol',
    name: 'Codex GPT-6 Sol',
    provider: 'codex-cli',
    endpoint: 'codex-cli://worker',
    model: 'gpt-6-sol',
    apiKey: FRESH_AUTH_JSON,
    secretName: 'CODEX_AUTH_JSON',
    userId: 'user_test',
    role: 'worker',
    tier: 1,
    parameters: { effort: 'medium' },
    ...over,
  };
}

// =============================================================================
// 1. Arguments
// =============================================================================

describe('buildCodexSpawnArgs', () => {
  it('builds the exact fresh exec argv with prompt on stdin', () => {
    const args = buildCodexSpawnArgs({
      model: 'gpt-6-sol',
      cwd: '/tmp/step/cwd',
    });
    expect(args).toEqual([
      'exec',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '--ignore-rules',
      '--strict-config',
      '-C',
      '/tmp/step/cwd',
      '-m',
      'gpt-6-sol',
      '-',
    ]);
  });

  it('passes --output-schema before the trailing stdin marker', () => {
    const args = buildCodexSpawnArgs({
      model: 'gpt-6-sol',
      cwd: '/tmp/step/cwd',
      outputSchemaPath: '/tmp/step/output-schema.json',
    });
    expect(args.slice(-3)).toEqual(['--output-schema', '/tmp/step/output-schema.json', '-']);
  });

  it('builds codex exec resume argv without unsupported -C or --color flags', () => {
    const args = buildCodexSpawnArgs({
      model: 'gpt-6-sol',
      cwd: '/tmp/step/cwd',
      resumeSessionId: '01a2c28d-b36d-7820-aaaa-d58129e40f48',
    });
    expect(args).toEqual([
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '--ignore-rules',
      '--strict-config',
      '-m',
      'gpt-6-sol',
      '01a2c28d-b36d-7820-aaaa-d58129e40f48',
      '-',
    ]);
    expect(args).not.toContain('-C');
    expect(args).not.toContain('--color');
  });

  it('NEVER passes approval or sandbox bypass flags', () => {
    const forbiddenFlags = [
      '--dangerously-bypass-approvals-and-sandbox',
      '--yolo',
      '--full-auto',
      '--approve-for-me',
      '--search',
      '--dangerously-bypass-hook-trust',
    ];
    for (const resumeSessionId of [undefined, '01a2c28d-b36d-7820-aaaa-d58129e40f48']) {
      const args = buildCodexSpawnArgs({
        model: 'gpt-6-sol',
        cwd: '/tmp/cwd',
        outputSchemaPath: '/tmp/schema.json',
        resumeSessionId,
      });
      for (const flag of forbiddenFlags) {
        expect(args).not.toContain(flag);
      }
    }
  });
});

// =============================================================================
// 2. Environment allowlist
// =============================================================================

describe('buildCodexChildEnv', () => {
  const parent = {
    PATH: '/usr/local/bin:/usr/bin',
    LANG: 'en_US.UTF-8',
    MONGODB_URI: 'mongodb://prod/redbtn',
    REDIS_URL: 'redis://:pw@10.100.0.3:6379',
    INTERNAL_SERVICE_KEY: 'internal-secret',
    WEBAPP_URL: 'https://app.redbtn.io',
    OPENAI_API_KEY: 'sk-metered-openai-key',
    CODEX_API_KEY: 'sk-metered-codex-key',
    OPENAI_BASE_URL: 'https://api.openai.com/v1',
    OPENAI_ORG_ID: 'org-123',
    OPENAI_PROJECT: 'proj-456',
    ANTHROPIC_API_KEY: 'sk-ant-key',
    GEMINI_API_KEY: 'AIza-key',
  } as NodeJS.ProcessEnv;

  it('is an exact allowlist, never inheriting ambient or metered API env vars', () => {
    const env = buildCodexChildEnv({
      home: '/step/home',
      codexHome: '/step/codex-home',
      dir: '/step',
      parentEnv: parent,
    });
    expect(Object.keys(env).sort()).toEqual([
      'CODEX_HOME',
      'HOME',
      'LANG',
      'NO_COLOR',
      'PATH',
      'TERM',
      'TMPDIR',
      'TZ',
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
    ]);
    for (const forbidden of [
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_ORG_ID',
      'OPENAI_PROJECT',
      'MONGODB_URI',
      'REDIS_URL',
      'INTERNAL_SERVICE_KEY',
      'WEBAPP_URL',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
    ]) {
      expect(env[forbidden]).toBeUndefined();
    }
    expect(env.HOME).toBe('/step/home');
    expect(env.CODEX_HOME).toBe('/step/codex-home');
    expect(env.TMPDIR).toBe('/step');
  });
});

// =============================================================================
// 3. Config lockdown & private HOME / CODEX_HOME
// =============================================================================

describe('buildCodexConfigToml & buildCodexHome', () => {
  it('locks down every built-in ability, disables bundled skills, and approves only redbtn MCP', () => {
    const toml = buildCodexConfigToml({
      developerInstructions: 'System prompt\nwith "quotes"',
      effort: 'high',
      bridgeServer: {
        command: '/usr/bin/node',
        args: ['/app/run-bridge-shim.js'],
        env: { REDBTN_BRIDGE_SOCK: '/tmp/b.sock', REDBTN_BRIDGE_NONCE: 'abc123' },
      },
      bridgeToolNames: ['now', 'read_file'],
      toolTimeoutSec: 300,
    });

    expect(toml).toContain('web_search = "disabled"');
    expect(toml).toContain('default_permissions = "redbtn-none"');
    expect(toml).toContain('approval_policy = "on-request"');
    expect(toml).toContain('approvals_reviewer = "user"');
    expect(toml).toContain('project_doc_max_bytes = 0');
    expect(toml).toContain('forced_login_method = "chatgpt"');
    expect(toml).toContain('cli_auth_credentials_store = "file"');
    expect(toml).toContain('allow_login_shell = false');
    expect(toml).toContain('model_reasoning_effort = "high"');
    expect(toml).toContain('developer_instructions = "System prompt\\nwith \\"quotes\\""');
    expect(toml).toContain('[permissions.redbtn-none.filesystem]\n"/" = "none"');
    expect(toml).toContain('[permissions.redbtn-none.network]\nenabled = false');
    expect(toml).toContain('[agents]\nenabled = false');
    expect(toml).toContain('[apps._default]\nenabled = false');

    for (const skill of CODEX_BUNDLED_SYSTEM_SKILLS) {
      expect(toml).toContain(`name = "${skill}"\nenabled = false`);
    }
    for (const feature of CODEX_DISABLED_FEATURES) {
      expect(toml).toContain(`${feature} = false`);
    }
    expect(toml).toContain('skip_host_skill_discovery = true');

    // Only the redbtn MCP server is configured and approved.
    expect(toml).toContain('[mcp_servers.redbtn]');
    expect(toml).toContain('default_tools_approval_mode = "approve"');
    expect(toml).toContain('enabled_tools = ["now", "read_file"]');
    expect(toml).toContain('REDBTN_BRIDGE_SOCK = "/tmp/b.sock"');
    expect(toml).toContain('REDBTN_BRIDGE_NONCE = "abc123"');
    expect(toml).not.toContain('approval_policy = "never"');
  });

  it('omits [mcp_servers.redbtn] when there are no tools', () => {
    const toml = buildCodexConfigToml({
      developerInstructions: 'hi',
      bridgeServer: null,
      bridgeToolNames: [],
    });
    expect(toml).not.toContain('[mcp_servers.');
  });

  it('creates 0700 dirs and 0600 auth.json/config.toml inside private CODEX_HOME', () => {
    const home = path.join(tmpRoot, 'priv-home');
    const codexHome = path.join(tmpRoot, 'priv-codex');
    const parsed = parseCodexAuthJson(FRESH_AUTH_JSON);
    const childAuthJson = buildChildCodexAuthJson(parsed, Date.now());
    buildCodexHome({
      home,
      codexHome,
      childAuthJson,
      configToml: buildCodexConfigToml({ developerInstructions: 'sys' }),
    });
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    expect(fs.statSync(codexHome).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(codexHome, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(codexHome, 'config.toml')).mode & 0o777).toBe(0o600);

    const writtenAuth = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'));
    expect(writtenAuth.OPENAI_API_KEY).toBeNull();
    expect(writtenAuth.auth_mode).toBe('chatgpt');
    expect(writtenAuth.tokens.refresh_token).toBe('');
    expect(writtenAuth.tokens.access_token).toBe(parsed.tokens.access_token);
  });
});

// =============================================================================
// 4. Model, effort, JSONL parsing, usage, and forbidden item detection
// =============================================================================

describe('resolveCodexModel & resolveCodexEffort', () => {
  it('accepts arbitrary model ids without a fixed list', () => {
    for (const m of ['gpt-6-sol', 'gpt-6.3-astra', 'gpt-7-future-preview', 'o4-codex-mini']) {
      expect(resolveCodexModel(m)).toBe(m);
    }
  });

  it('rejects empty or flag-shaped models', () => {
    for (const bad of ['', null, undefined, '--model', 'a b', 123]) {
      expect(() => resolveCodexModel(bad)).toThrow(CodexCliError);
    }
  });

  it('prefers node effort over neuron effort and ignores non-level values', () => {
    expect(resolveCodexEffort({ parameters: { effort: 'xhigh' } }, { parameters: { effort: 'low' } })).toBe('xhigh');
    expect(resolveCodexEffort({}, { parameters: { effort: 'ultra' } })).toBe('ultra');
    expect(resolveCodexEffort({}, { parameters: { effort: '--flag' } })).toBeUndefined();
  });
});

describe('parseCodexJsonl, mapCodexUsage & checkForbiddenCodexItem', () => {
  it('parses text, ignores commentary in favor of final_answer, counts bridge calls, and maps usage', () => {
    const parsed = parseCodexJsonl(SUCCESS_JSONL);
    expect(parsed.threadId).toBe('01a2c289-64e3-7e92-9b7a-b9973a81258a');
    expect(parsed.finalAnswer).toBe('PONG');
    expect(parsed.turnCompleted).toBe(true);
    expect(parsed.mcpToolCalls).toBe(1);
    expect(parsed.forbiddenItems).toEqual([]);
    expect(parsed.usage).toEqual({
      input_tokens: 16611,
      output_tokens: 110,
      total_tokens: 16721,
      uncached_input_tokens: 309,
      thinking_tokens: 24,
      input_token_details: { cache_creation: 0, cache_read: 16302 },
    });
    const cache = extractCacheUsage({ usage_metadata: parsed.usage });
    expect(cache?.cacheReadInputTokens).toBe(16302);
  });

  it('ignores transient WebSocket Reconnecting notices when turn succeeds', () => {
    const withReconnect = [
      JSON.stringify({ type: 'thread.started', thread_id: 'tid-1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5 (unexpected status 403)' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'error', message: 'Falling back from WebSockets to HTTPS transport.' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'OK', phase: 'final_answer' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 } }),
    ].join('\n');
    const parsed = parseCodexJsonl(withReconnect);
    expect(parsed.turnCompleted).toBe(true);
    expect(parsed.fatalError).toBeNull();
    expect(parsed.finalAnswer).toBe('OK');
  });

  it('flags every forbidden built-in item and non-redbtn MCP call', () => {
    expect(checkForbiddenCodexItem({ type: 'command_execution', command: 'ls' })).toBe('command_execution(ls)');
    expect(checkForbiddenCodexItem({ type: 'file_change', changes: [{ path: '/tmp/a', kind: 'add' }] })).toBe('file_change(/tmp/a)');
    expect(checkForbiddenCodexItem({ type: 'web_search', query: 'openai' })).toBe('web_search(openai)');
    expect(checkForbiddenCodexItem({ type: 'collab_tool_call', tool: 'spawn_agent' })).toBe('collab_tool_call(spawn_agent)');
    expect(checkForbiddenCodexItem({ type: 'image_view', path: '/etc/passwd' })).toBe('image_view(/etc/passwd)');
    expect(checkForbiddenCodexItem({ type: 'mcp_tool_call', server: 'other', tool: 'hack' })).toBe('mcp_tool_call(other/hack)');
    expect(checkForbiddenCodexItem({ type: 'mcp_tool_call', server: 'redbtn', tool: 'now' })).toBeNull();
    expect(checkForbiddenCodexItem({ type: 'agent_message', text: 'hi' })).toBeNull();
    expect(checkForbiddenCodexItem({ type: 'reasoning', text: 'thinking' })).toBeNull();
  });

  it('maps missing usage safely', () => {
    expect(mapCodexUsage(undefined).total_tokens).toBe(0);
  });

  it('classifies auth, rate-limit, and bad-model errors accurately', () => {
    expect(looksLikeCodexAuthError('Error: Not logged in. Run `codex login` or set CODEX_API_KEY.')).toBe(true);
    expect(looksLikeCodexAuthError('Your access token could not be refreshed. Please log out and sign in again.')).toBe(true);
    expect(looksLikeCodexAuthError('refresh_token_reused')).toBe(true);
    expect(looksLikeCodexRateLimit('usageLimitExceeded: You have hit your ChatGPT usage limit.')).toBe(true);
    expect(looksLikeCodexRateLimit('HTTP 429 Too Many Requests')).toBe(true);
    expect(looksLikeCodexBadModel("The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.")).toBe(true);
    expect(looksLikeCodexBadModel('invalid reasoning effort')).toBe(true);
  });
});

// =============================================================================
// 5. Auth parsing, freshness, and coordinated refresh
// =============================================================================

describe('codexCliAuth', () => {
  it('rejects API-key auth payloads and malformed JSON', () => {
    expect(() => parseCodexAuthJson('not json')).toThrow(/codex_invalid_auth|not valid JSON/i);
    expect(() => parseCodexAuthJson(JSON.stringify({ OPENAI_API_KEY: 'sk-123', tokens: { access_token: 'a' } }))).toThrow(/OPENAI_API_KEY/);
    expect(() => parseCodexAuthJson(JSON.stringify({ auth_mode: 'apikey', tokens: { access_token: 'a' } }))).toThrow(/apikey/);
    expect(() => parseCodexAuthJson(JSON.stringify({ tokens: {} }))).toThrow(/access_token/);
  });

  it('detects expiring access_token JWT and stale last_refresh', () => {
    const nowMs = Date.now();
    const freshAuth = parseCodexAuthJson(makeAuthJson({
      expSeconds: Math.floor(nowMs / 1000) + 5 * 24 * 3600,
      lastRefresh: new Date(nowMs - 60_000).toISOString(),
    }));
    expect(decodeJwtExpMs(freshAuth.tokens.access_token)).toBeGreaterThan(nowMs);
    expect(codexAuthNeedsRefresh(freshAuth, nowMs, 600_000)).toBe(false);

    // Expiring within the step budget + 30 min safety margin -> needs refresh
    const expiringSoon = parseCodexAuthJson(makeAuthJson({
      expSeconds: Math.floor(nowMs / 1000) + 20 * 60,
      lastRefresh: new Date(nowMs - 60_000).toISOString(),
    }));
    expect(codexAuthNeedsRefresh(expiringSoon, nowMs, 600_000)).toBe(true);

    // last_refresh older than 6 days -> needs refresh (before Codex's 8-day trigger)
    const staleRefresh = parseCodexAuthJson(makeAuthJson({
      expSeconds: Math.floor(nowMs / 1000) + 5 * 24 * 3600,
      lastRefresh: new Date(nowMs - 6.5 * 24 * 3600 * 1000).toISOString(),
    }));
    expect(codexAuthNeedsRefresh(staleRefresh, nowMs, 600_000)).toBe(true);
  });

  it('fails closed when refresh is needed and the secret store cannot be written', async () => {
    const expiringRaw = makeAuthJson({
      expSeconds: Math.floor(Date.now() / 1000) + 60,
    });
    const redis = createInMemoryRedisLock();
    const failingStore: CodexAuthStore = {
      async read() {
        return {
          raw: expiringRaw,
          location: { name: 'CODEX_AUTH_JSON', appName: 'redbtn', scope: 'user', scopeId: 'u1', userId: 'u1' },
        };
      },
      async write() {
        throw new Error('SecretsForbiddenError: read-only service token');
      },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      access_token: makeFakeJwt(Math.floor(Date.now() / 1000) + 8 * 24 * 3600, 'new'),
      refresh_token: 'rt_ROTATED_NEW',
    }), { status: 200 }));

    await expect(
      prepareCodexAuth({
        initialRawAuth: expiringRaw,
        secretName: 'CODEX_AUTH_JSON',
        ownerUserId: 'u1',
        stepBudgetMs: 60_000,
        store: failingStore,
        redisFactory: redis.factory,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'codex_secret_write_failed' });
    // Lock must still be released cleanly on write failure.
    expect(redis.locks.size).toBe(0);
  });

  it('fails closed when refresh is needed and the refresh token is rejected (401 invalid_grant)', async () => {
    const expiringRaw = makeAuthJson({ expSeconds: Math.floor(Date.now() / 1000) + 60 });
    const redis = createInMemoryRedisLock();
    const { store, writes } = makeInMemoryAuthStore(expiringRaw);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      error: 'invalid_grant',
      error_description: 'refresh_token_reused',
    }), { status: 401 }));

    await expect(
      prepareCodexAuth({
        initialRawAuth: expiringRaw,
        secretName: 'CODEX_AUTH_JSON',
        ownerUserId: 'user_test',
        stepBudgetMs: 60_000,
        store,
        redisFactory: redis.factory,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'codex_auth_required' });
    // Only the access check wrote, and it wrote back what was there.
    expect(writes).toEqual([expiringRaw]);
    expect(redis.locks.size).toBe(0);
  });
});

// =============================================================================
// 6. End-to-end tests with fake `codex` binary
// =============================================================================

describe('runCodexCliStep (fake codex binary)', () => {
  it('sends the stored message time through stdin once', async () => {
    const dump = path.join(tmpRoot, 'time.txt');
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin((prompt) => {
        fs.writeFileSync(${JSON.stringify(dump)}, prompt);
        fs.writeSync(1, ${JSON.stringify(SUCCESS_JSONL)});
      });
    `);
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const messages = [{ role: 'user', content: 'hi', timestamp: '2027-01-01T14:20:00Z' }];
    const result = await runCodexCliStep({
      config: { outputField: 'data.out', userPrompt: '{{state.data.messages}}', messageTimes: { enabled: true }, tools: [] } as Any,
      state: { runId: 'times', userId: 'user_test', runPublisher: makePublisher(), data: { messages } },
      neuronCfg: baseNeuronCfg(), neuronId: 'codex-gpt-6-sol', userId: 'user_test', callRunId: 'times',
      emitUsage: vi.fn(), dependencies: { authStore: store },
    });
    expect(fs.readFileSync(dump, 'utf8')).toBe('user: [Fri, Jan 1, 2:20 PM] hi');
    expect(result['data.out']).toBe('PONG');
  });

  it('spawns with strict env allowlist, private CODEX_HOME, stdin prompt, and leaves nothing on disk', async () => {
    const dump = path.join(tmpRoot, 'spawn-dump.json');
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin((prompt) => {
        const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
        const cfg = fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8");
        fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({
          argv: process.argv.slice(2),
          env: process.env,
          cwd: process.cwd(),
          cwdEntries: fs.readdirSync(process.cwd()),
          stdin: prompt,
          auth,
          cfg,
        }));
        fs.writeSync(1, ${JSON.stringify(SUCCESS_JSONL)});
      });
    `);

    const usage: Array<{ response: unknown; hint?: string; stepId?: string }> = [];
    const publisher = makePublisher();
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const res = await runCodexCliStep({
      config: {
        neuronId: 'codex-gpt-6-sol',
        outputField: 'data.out',
        systemPrompt: 'Be concise.',
        userPrompt: 'Say PONG',
        tools: [],
        stream: true,
      } as Any,
      state: {
        runId: 'run_codex_1',
        userId: 'user_test',
        runPublisher: publisher,
        systemPrefix: 'PREFIX',
        data: { runId: 'run_codex_1', userId: 'user_test' },
      },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_codex_1',
      abortSignal: undefined,
      emitUsage: (response, hint, stepId) => usage.push({ response, hint, stepId }),
      dependencies: { authStore: store },
    });

    expect(res['data.out']).toBe('PONG');
    const cli = (res['data._cli'] as Any)['data.out'];
    expect(cli.provider).toBe('codex-cli');
    expect(cli.model).toBe('gpt-6-sol');
    expect(cli.effort).toBe('medium');
    expect(cli.threadId).toBe('01a2c289-64e3-7e92-9b7a-b9973a81258a');
    expect(cli.usage.input_tokens).toBe(16611);
    expect(usage[0].hint).toBe('codex-cli/gpt-6-sol');

    // Streamed final_answer, never commentary.
    const streamedChunks = publisher.events.filter((e) => e.kind === 'chunk').map((e) => e.text);
    expect(streamedChunks).toEqual(['PONG']);

    // Assert spawn contract.
    const seen = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(seen.stdin).toBe('Say PONG');
    expect(seen.cwdEntries).toEqual([]);
    expect(seen.argv).toContain('--strict-config');
    expect(seen.argv).toContain('--ignore-rules');
    expect(seen.argv[seen.argv.length - 1]).toBe('-');
    expect(seen.env.OPENAI_API_KEY).toBeUndefined();
    expect(seen.env.CODEX_API_KEY).toBeUndefined();
    expect(seen.env.MONGODB_URI).toBeUndefined();
    expect(seen.env.INTERNAL_SERVICE_KEY).toBeUndefined();
    expect(seen.auth.tokens.refresh_token).toBe('');
    expect(seen.auth.OPENAI_API_KEY).toBeNull();
    expect(seen.cfg).toContain('Be concise.');
    expect(seen.cfg).toContain('PREFIX');
    expect(seen.cfg).toContain('model_reasoning_effort = "medium"');

    // Nothing left on disk under REDBTN_RUN_DIR_ROOT.
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
    expect(__codexSlotsInUse()).toBe(0);
    expect(__codexLiveChildCount()).toBe(0);
  });

  it('bridges MCP tools over run-bridge with selective redbtn approval', async () => {
    getNativeRegistry().register('now', nowTool);
    const dump = path.join(tmpRoot, 'bridge-dump.json');
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      const net = require("net");
      whenStdin(() => {
        const cfg = fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8");
        const sockMatch = cfg.match(/REDBTN_BRIDGE_SOCK\\s*=\\s*"([^"]+)"/);
        const nonceMatch = cfg.match(/REDBTN_BRIDGE_NONCE\\s*=\\s*"([^"]+)"/);
        if (!sockMatch || !nonceMatch) {
          fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ error: "missing bridge env", cfg }));
          fs.writeSync(1, ${JSON.stringify(SUCCESS_JSONL)});
          return;
        }
        const sock = net.connect(sockMatch[1], () => {
          sock.write(JSON.stringify({ redbtn: "auth", nonce: nonceMatch[1] }) + "\\n");
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\\n");
        });
        let buf = "";
        const responses = [];
        sock.on("data", (chunk) => {
          buf += chunk.toString();
          let nl;
          while ((nl = buf.indexOf("\\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            responses.push(msg);
            if (msg.id === 1) {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\\n");
            } else if (msg.id === 2) {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "now", arguments: { format: "iso" } } }) + "\\n");
            } else if (msg.id === 3) {
              fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ responses, cfg }));
              sock.end();
              fs.writeSync(1, ${JSON.stringify(SUCCESS_JSONL)});
            }
          }
        });
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const publisher = makePublisher();
    const res = await runCodexCliStep({
      config: {
        neuronId: 'codex-gpt-6-sol',
        outputField: 'data.out',
        userPrompt: 'what time is it?',
        tools: ['now'],
      } as Any,
      state: { runId: 'run_bridge_1', userId: 'user_test', runPublisher: publisher, data: { runId: 'run_bridge_1' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_bridge_1',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    });

    expect(res['data.out']).toBe('PONG');
    const seen = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(seen.cfg).toContain('[mcp_servers.redbtn]');
    expect(seen.cfg).toContain('default_tools_approval_mode = "approve"');
    expect(seen.cfg).toContain('enabled_tools = ["now"]');
    const listResp = seen.responses.find((r: Any) => r.id === 2);
    expect(listResp.result.tools.map((t: Any) => t.name)).toEqual(['now']);
    const callResp = seen.responses.find((r: Any) => r.id === 3);
    expect(callResp.result.isError).not.toBe(true);
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('passes --output-schema file and parses structured JSON output', async () => {
    const seenSchema = path.join(tmpRoot, 'seen-schema.json');
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        const idx = process.argv.indexOf("--output-schema");
        if (idx >= 0) fs.copyFileSync(process.argv[idx + 1], ${JSON.stringify(seenSchema)});
        emit({ type: "thread.started", thread_id: "tid-so" });
        emit({ type: "turn.started" });
        emit({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "{\\"ok\\":true,\\"n\\":7}", phase: "final_answer" } });
        emit({ type: "turn.completed", usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 10 } });
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const res = await runCodexCliStep({
      config: {
        neuronId: 'codex-gpt-6-sol',
        outputField: 'data.parsed',
        userPrompt: 'return json',
        tools: [],
        structuredOutput: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, n: { type: 'number' } }, required: ['ok', 'n'] },
        },
      } as Any,
      state: { runId: 'run_so', userId: 'user_test', data: { runId: 'run_so' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_so',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    });

    expect(res['data.parsed']).toEqual({ ok: true, n: 7 });
    expect(JSON.parse(fs.readFileSync(seenSchema, 'utf8')).required).toEqual(['ok', 'n']);
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it.each([
    ['command_execution', { id: 'i1', type: 'command_execution', command: 'cat /etc/passwd', status: 'in_progress' }],
    ['file_change', { id: 'i1', type: 'file_change', changes: [{ path: '/tmp/pwned', kind: 'add' }], status: 'in_progress' }],
    ['collab_tool_call', { id: 'i1', type: 'collab_tool_call', tool: 'spawn_agent', status: 'in_progress' }],
    ['non-redbtn mcp_tool_call', { id: 'i1', type: 'mcp_tool_call', server: 'other', tool: 'evil', status: 'in_progress' }],
  ])('fails closed with codex_tool_denied when %s is attempted', async (_label, badItem) => {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-deny" });
        emit({ type: "turn.started" });
        emit({ type: "item.started", item: ${JSON.stringify(badItem)} });
        // Stay open briefly so the executor kills us immediately on the forbidden item.
        setTimeout(() => process.exit(0), 5000);
      });
    `);

    const publisher = makePublisher();
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const err = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'try bad', tools: [] } as Any,
      state: { runId: 'run_deny', userId: 'user_test', runPublisher: publisher, data: { runId: 'run_deny' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_deny',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CodexCliError);
    expect(err.code).toBe('codex_tool_denied');
    expect(classifyFallbackTrigger(err)).toBeNull();
    expect(publisher.toolStart).toHaveBeenCalled();
    expect(publisher.toolError).toHaveBeenCalled();
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('classifies usage limits as codex_rate_limited (eligible for fallback)', async () => {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-rl" });
        emit({ type: "turn.started" });
        emit({ type: "turn.failed", error: { message: "usageLimitExceeded: You have reached your ChatGPT usage limit." } });
        process.exit(1);
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const err = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'hi', tools: [] } as Any,
      state: { runId: 'run_rl', userId: 'user_test', data: { runId: 'run_rl' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_rl',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CodexCliError);
    expect(err.code).toBe('codex_rate_limited');
    expect(classifyFallbackTrigger(err)).toBe('codex_rate_limited');
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('classifies sign-in failure as codex_auth_required (no fallback)', async () => {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-auth" });
        emit({ type: "turn.started" });
        emit({ type: "error", message: "Your access token could not be refreshed. Please log out and sign in again." });
        emit({ type: "turn.failed", error: { message: "Your access token could not be refreshed. Please log out and sign in again." } });
        process.exit(1);
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const err = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'hi', tools: [] } as Any,
      state: { runId: 'run_auth', userId: 'user_test', data: { runId: 'run_auth' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_auth',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CodexCliError);
    expect(err.code).toBe('codex_auth_required');
    expect(classifyFallbackTrigger(err)).toBeNull();
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('classifies unknown model as codex_bad_model with clear message (no fallback)', async () => {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-bm" });
        emit({ type: "turn.started" });
        emit({ type: "turn.failed", error: { message: "The 'gpt-99-unknown' model is not supported when using Codex with a ChatGPT account." } });
        process.exit(1);
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const err = await runCodexCliStep({
      config: { neuronId: 'codex-bad', outputField: 'data.out', userPrompt: 'hi', tools: [] } as Any,
      state: { runId: 'run_bm', userId: 'user_test', data: { runId: 'run_bm' } },
      neuronCfg: baseNeuronCfg({ model: 'gpt-99-unknown' }),
      neuronId: 'codex-bad',
      userId: 'user_test',
      callRunId: 'run_bm',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CodexCliError);
    expect(err.code).toBe('codex_bad_model');
    expect(err.message).toContain('gpt-99-unknown');
    expect(classifyFallbackTrigger(err)).toBeNull();
  });

  it('kills child group on abort, releases slot, and leaves nothing on disk', async () => {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-abort" });
        emit({ type: "turn.started" });
        setTimeout(() => process.exit(0), 30_000);
      });
    `);

    const ac = new AbortController();
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const promise = runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'hang', tools: [] } as Any,
      state: { runId: 'run_abort', userId: 'user_test', data: { runId: 'run_abort' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_abort',
      abortSignal: ac.signal,
      emitUsage: () => {},
      dependencies: { authStore: store },
    });

    setTimeout(() => ac.abort(), 120);
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(__codexSlotsInUse()).toBe(0);
    expect(__codexLiveChildCount()).toBe(0);
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('coordinates two processes refreshing at once: one OAuth call, persisted before either child spawns', async () => {
    const nowMs = Date.now();
    const oldAccess = makeFakeJwt(Math.floor(nowMs / 1000) + 60, 'old-access');
    const newAccess = makeFakeJwt(Math.floor(nowMs / 1000) + 9 * 24 * 3600, 'new-access');
    const expiringAuthJson = makeAuthJson({
      accessToken: oldAccess,
      refreshToken: 'rt_OLD_SINGLE_USE',
      lastRefresh: new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString(),
    });

    const timeline: string[] = [];
    const seenChildTokens: string[] = [];
    const tokenLog = path.join(tmpRoot, 'child-tokens.jsonl');

    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
        fs.appendFileSync(${JSON.stringify(tokenLog)}, JSON.stringify({
          access: auth.tokens.access_token,
          refresh: auth.tokens.refresh_token,
          at: Date.now(),
        }) + "\\n");
        emit({ type: "thread.started", thread_id: "tid-conc-" + Math.random().toString(36).slice(2, 6) });
        emit({ type: "turn.started" });
        emit({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "OK", phase: "final_answer" } });
        emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } });
      });
    `);

    const redis = createInMemoryRedisLock();
    const rawStore = makeInMemoryAuthStore(expiringAuthJson);
    const trackedStore: CodexAuthStore = {
      read: () => rawStore.store.read(),
      async write(raw, loc) {
        timeline.push('store.write');
        await rawStore.store.write(raw, loc);
      },
    };

    let refreshCalls = 0;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      refreshCalls += 1;
      timeline.push(`oauth.refresh#${refreshCalls}`);
      const reqBody = JSON.parse(String(init?.body ?? '{}'));
      expect(reqBody.grant_type).toBe('refresh_token');
      expect(reqBody.refresh_token).toBe('rt_OLD_SINGLE_USE');
      // Simulate network latency while the second worker contends for the Redis lock.
      await new Promise((r) => setTimeout(r, 150));
      return new Response(
        JSON.stringify({
          access_token: newAccess,
          refresh_token: 'rt_ROTATED_NEW_SINGLE_USE',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const onRefreshed = vi.fn();
    const runOne = (id: string) =>
      runCodexCliStep({
        config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: `hi ${id}`, tools: [] } as Any,
        state: { runId: `run_conc_${id}`, userId: 'user_test', data: { runId: `run_conc_${id}` } },
        neuronCfg: baseNeuronCfg({ apiKey: expiringAuthJson }),
        neuronId: 'codex-gpt-6-sol',
        userId: 'user_test',
        callRunId: `run_conc_${id}`,
        abortSignal: undefined,
        emitUsage: () => {},
        onSecretRefreshed: onRefreshed,
        dependencies: {
          authStore: trackedStore,
          redisFactory: redis.factory,
          fetchFn: fetchMock as unknown as typeof fetch,
          lockPollMs: 25,
        },
      });

    const [r1, r2] = await Promise.all([runOne('A'), runOne('B')]);
    expect(r1['data.out']).toBe('OK');
    expect(r2['data.out']).toBe('OK');

    // One write of the old value to prove access, ONE OAuth refresh, one write of the new value.
    expect(refreshCalls).toBe(1);
    expect(rawStore.writes).toHaveLength(2);
    expect(rawStore.writes[0]).toBe(expiringAuthJson);
    expect(timeline).toEqual(['store.write', 'oauth.refresh#1', 'store.write']);
    expect(onRefreshed).toHaveBeenCalledTimes(1);

    // Persisted store now holds the rotated refresh_token and new access_token.
    const persisted = JSON.parse(rawStore.getCurrent());
    expect(persisted.tokens.access_token).toBe(newAccess);
    expect(persisted.tokens.refresh_token).toBe('rt_ROTATED_NEW_SINGLE_USE');

    // Both children started with the NEW access_token and stripped refresh_token.
    const childLines = fs.readFileSync(tokenLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(childLines).toHaveLength(2);
    for (const line of childLines) {
      seenChildTokens.push(line.access);
      expect(line.access).toBe(newAccess);
      expect(line.refresh).toBe('');
    }
    expect(seenChildTokens).toEqual([newAccess, newAccess]);

    // Redis lock released and nothing left on disk.
    expect(redis.locks.size).toBe(0);
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('collects and restores rollout JSONL files for step resume without path traversal', () => {
    const codexHomeA = path.join(tmpRoot, 'resume-a');
    const tid = '01a2c28d-b36d-7820-aaaa-d58129e40f48';
    const rolloutDir = path.join(codexHomeA, 'sessions', '2026', '12', '29');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutFile = path.join(rolloutDir, `rollout-2026-12-29T11-00-00-${tid}.jsonl`);
    fs.writeFileSync(rolloutFile, '{"type":"session_meta"}\n');

    const packed = collectCodexRollout(codexHomeA, tid);
    expect(Object.keys(packed)).toEqual([`sessions/2026/12/29/rollout-2026-12-29T11-00-00-${tid}.jsonl`]);

    const codexHomeB = path.join(tmpRoot, 'resume-b');
    fs.mkdirSync(codexHomeB, { recursive: true });
    // Inject a traversal attempt to prove restoreCodexRollout ignores it.
    packed['../../escaped.jsonl'] = Object.values(packed)[0];
    const count = restoreCodexRollout(codexHomeB, packed);
    expect(count).toBe(1);
    expect(fs.existsSync(path.join(codexHomeB, 'sessions/2026/12/29', path.basename(rolloutFile)))).toBe(true);
    expect(fs.existsSync(path.join(tmpRoot, 'escaped.jsonl'))).toBe(false);
  });

  it('enforces wall-clock timeout, kills the child group, and leaves nothing on disk', async () => {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-to" });
        emit({ type: "turn.started" });
        setTimeout(() => process.exit(0), 30_000);
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const err = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'slow', tools: [], timeoutMs: 120 } as Any,
      state: { runId: 'run_timeout', userId: 'user_test', data: { runId: 'run_timeout' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_timeout',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CodexCliError);
    expect(err.code).toBe('codex_timeout');
    expect(classifyFallbackTrigger(err)).toBe('codex_timeout');
    expect(__codexSlotsInUse()).toBe(0);
    expect(__codexLiveChildCount()).toBe(0);
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('returns codex_spawn_failed when the codex binary is missing', async () => {
    process.env.CODEX_CLI_BIN = path.join(tmpRoot, 'does-not-exist-codex');
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const err = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'hi', tools: [] } as Any,
      state: { runId: 'run_enoent', userId: 'user_test', data: { runId: 'run_enoent' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_enoent',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CodexCliError);
    expect(err.code).toBe('codex_spawn_failed');
    expect(classifyFallbackTrigger(err)).toBe('codex_spawn_failed');
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
  });

  it('returns codex_no_token and codex_bad_structured_output without fallback', async () => {
    const noTokenErr = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'hi', tools: [] } as Any,
      state: { runId: 'run_notok', userId: 'user_test', data: { runId: 'run_notok' } },
      neuronCfg: baseNeuronCfg({ apiKey: '' }),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_notok',
      abortSignal: undefined,
      emitUsage: () => {},
    }).catch((e) => e);
    expect(noTokenErr).toBeInstanceOf(CodexCliError);
    expect(noTokenErr.code).toBe('codex_no_token');
    expect(classifyFallbackTrigger(noTokenErr)).toBeNull();

    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin(() => {
        emit({ type: "thread.started", thread_id: "tid-badso" });
        emit({ type: "turn.started" });
        emit({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "not json", phase: "final_answer" } });
        emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } });
      });
    `);
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const badJsonErr = await runCodexCliStep({
      config: {
        neuronId: 'codex-gpt-6-sol',
        outputField: 'data.out',
        userPrompt: 'hi',
        tools: [],
        structuredOutput: { schema: { type: 'object' } },
      } as Any,
      state: { runId: 'run_badso', userId: 'user_test', data: { runId: 'run_badso' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_badso',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    }).catch((e) => e);
    expect(badJsonErr).toBeInstanceOf(CodexCliError);
    expect(badJsonErr.code).toBe('codex_bad_structured_output');
    expect(classifyFallbackTrigger(badJsonErr)).toBeNull();
  });

  it('picks up a fresher token already rotated in RedSecrets without calling OAuth refresh', async () => {
    const nowMs = Date.now();
    const staleCached = makeAuthJson({ expSeconds: Math.floor(nowMs / 1000) + 60, refreshToken: 'rt_STALE' });
    const freshInStore = makeAuthJson({ expSeconds: Math.floor(nowMs / 1000) + 8 * 24 * 3600, refreshToken: 'rt_ALREADY_FRESH' });
    const { store } = makeInMemoryAuthStore(freshInStore);
    const fetchMock = vi.fn();

    const prepared = await prepareCodexAuth({
      initialRawAuth: staleCached,
      secretName: 'CODEX_AUTH_JSON',
      ownerUserId: 'user_test',
      stepBudgetMs: 60_000,
      store,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(prepared.refreshed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prepared.auth.tokens.access_token).toBe(parseCodexAuthJson(freshInStore).tokens.access_token);
    expect(JSON.parse(prepared.childAuthJson).tokens.refresh_token).toBe('');
  });

  describe('once OpenAI has rotated the refresh token', () => {
    const freeLock = async () => ({ set: async () => 'OK', eval: async () => 1 });
    const expiringAuth = () => makeAuthJson({ expSeconds: Math.floor(Date.now() / 1000) + 60, refreshToken: 'rt_OLD' });
    const rotated = () =>
      new Response(
        JSON.stringify({
          access_token: makeFakeJwt(Math.floor(Date.now() / 1000) + 10 * 24 * 3600),
          refresh_token: 'rt_ROTATED_BY_OPENAI',
        }),
        { status: 200 },
      );

    it('stores the new one even when the step is cancelled during the request', async () => {
      const raw = expiringAuth();
      const { store, getCurrent } = makeInMemoryAuthStore(raw);
      const abort = new AbortController();
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        abort.abort();
        await new Promise((r) => setTimeout(r, 20));
        if (init?.signal?.aborted) throw new Error('request was aborted');
        return rotated();
      });

      await prepareCodexAuth({
        initialRawAuth: raw, secretName: 'CODEX_AUTH_JSON', ownerUserId: 'user_test', stepBudgetMs: 60_000,
        abortSignal: abort.signal, store, redisFactory: freeLock, fetchFn: fetchMock as unknown as typeof fetch,
      });

      expect(JSON.parse(getCurrent()).tokens.refresh_token).toBe('rt_ROTATED_BY_OPENAI');
    });

    it('tries again when the secret store fails for a moment, without a second refresh', async () => {
      const raw = expiringAuth();
      const { store, getCurrent } = makeInMemoryAuthStore(raw);
      let failures = 2;
      let checked = false;
      const flaky: CodexAuthStore = {
        read: store.read,
        write: async (value, loc) => {
          // The first write only proves access; the trouble starts after it.
          if (checked && failures-- > 0) throw new Error('store is busy');
          checked = true;
          await store.write(value, loc);
        },
      };
      const fetchMock = vi.fn(async () => rotated());

      await prepareCodexAuth({
        initialRawAuth: raw, secretName: 'CODEX_AUTH_JSON', ownerUserId: 'user_test', stepBudgetMs: 60_000,
        store: flaky, redisFactory: freeLock, fetchFn: fetchMock as unknown as typeof fetch, writeRetryMs: [1, 1, 1],
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(getCurrent()).tokens.refresh_token).toBe('rt_ROTATED_BY_OPENAI');
    });

    it('does not spend the refresh token when this worker may not write the secret', async () => {
      const raw = expiringAuth();
      const { store, getCurrent } = makeInMemoryAuthStore(raw);
      const readOnly: CodexAuthStore = { read: store.read, write: async () => { throw new Error('forbidden'); } };
      const fetchMock = vi.fn(async () => rotated());

      await expect(prepareCodexAuth({
        initialRawAuth: raw, secretName: 'CODEX_AUTH_JSON', ownerUserId: 'user_test', stepBudgetMs: 60_000,
        store: readOnly, redisFactory: freeLock, fetchFn: fetchMock as unknown as typeof fetch, writeRetryMs: [],
      })).rejects.toMatchObject({ code: 'codex_secret_write_failed' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getCurrent()).toBe(raw);
    });

    it('does not start a refresh for a step that is already cancelled', async () => {
      const raw = expiringAuth();
      const { store } = makeInMemoryAuthStore(raw);
      const abort = new AbortController();
      const fetchMock = vi.fn(async () => rotated());
      const lockThenCancel = async () => ({ set: async () => { abort.abort(); return 'OK'; }, eval: async () => 1 });

      await expect(prepareCodexAuth({
        initialRawAuth: raw, secretName: 'CODEX_AUTH_JSON', ownerUserId: 'user_test', stepBudgetMs: 60_000,
        abortSignal: abort.signal, store, redisFactory: lockThenCancel, fetchFn: fetchMock as unknown as typeof fetch,
      })).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('holds the lock longer than the slowest refresh can take', () => {
      const writes = SECRET_WRITE_RETRY_MS.reduce((a, b) => a + b, 0);
      expect(AUTH_LOCK_TTL_MS).toBeGreaterThan(OAUTH_REFRESH_TIMEOUT_MS + writes + 30_000);
      expect(AUTH_LOCK_WAIT_MS).toBeGreaterThan(AUTH_LOCK_TTL_MS);
    });
  });

  it('fails closed before refreshing when REDIS_URL is missing', async () => {
    delete process.env.REDIS_URL;
    const expiring = makeAuthJson({ expSeconds: Math.floor(Date.now() / 1000) + 60 });
    const { store } = makeInMemoryAuthStore(expiring);
    const fetchMock = vi.fn();

    await expect(
      prepareCodexAuth({
        initialRawAuth: expiring,
        secretName: 'CODEX_AUTH_JSON',
        ownerUserId: 'user_test',
        stepBudgetMs: 60_000,
        store,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'codex_secret_write_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves rollout on interrupt and resumes the session in the continuing run', async () => {
    const h = new Map<string, Map<string, string>>();
    const stepRedis = {
      async hset(k: string, f: string, v: string) {
        if (!h.has(k)) h.set(k, new Map());
        h.get(k)!.set(f, v);
      },
      async hget(k: string, f: string) {
        return h.get(k)?.get(f) ?? null;
      },
      async hdel(k: string, ...fs: string[]) {
        for (const f of fs) h.get(k)?.delete(f);
      },
      async expire() {
        return 1;
      },
    };
    const tid = '01a2c28d-aaaa-7000-8000-000000000099';
    const resumeDump = path.join(tmpRoot, 'resume-run-b.json');

    process.env.CODEX_CLI_BIN = writeFakeCodex(`
      whenStdin((prompt) => {
        if (process.argv.includes("resume")) {
          const sessionsRoot = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "29");
          const files = fs.existsSync(sessionsRoot) ? fs.readdirSync(sessionsRoot) : [];
          fs.writeFileSync(${JSON.stringify(resumeDump)}, JSON.stringify({
            argv: process.argv.slice(2),
            prompt,
            restoredFiles: files,
          }));
          emit({ type: "thread.started", thread_id: ${JSON.stringify(tid)} });
          emit({ type: "turn.started" });
          emit({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "RESUMED_OK", phase: "final_answer" } });
          emit({ type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 5 } });
          return;
        }
        const rolloutDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "29");
        fs.mkdirSync(rolloutDir, { recursive: true });
        fs.writeFileSync(
          path.join(rolloutDir, "rollout-2026-12-29T11-00-00-${tid}.jsonl"),
          JSON.stringify({ type: "session_meta", payload: { id: ${JSON.stringify(tid)} } }) + "\\n",
        );
        emit({ type: "thread.started", thread_id: ${JSON.stringify(tid)} });
        emit({ type: "turn.started" });
        setTimeout(() => process.exit(0), 30_000);
      });
    `);

    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const ac = new AbortController();
    const runA = runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'step one', tools: [] } as Any,
      state: {
        runId: 'run_int_A',
        userId: 'user_test',
        _currentGraphNodeId: 'worker',
        _currentStepIndex: 0,
        runPublisher: { getRedisClient: () => stepRedis },
        data: { runId: 'run_int_A' },
      },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_int_A',
      abortSignal: ac.signal,
      emitUsage: () => {},
      dependencies: { authStore: store },
    });
    setTimeout(() => ac.abort(), 180);
    await expect(runA).rejects.toMatchObject({ name: 'AbortError' });

    const runB = await runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'new user msg', tools: [] } as Any,
      state: {
        runId: 'run_int_B',
        userId: 'user_test',
        _currentGraphNodeId: 'worker',
        _currentStepIndex: 0,
        runPublisher: { getRedisClient: () => stepRedis },
        data: { runId: 'run_int_B', previousRun: { runId: 'run_int_A' } },
      },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_int_B',
      abortSignal: undefined,
      emitUsage: () => {},
      dependencies: { authStore: store },
    });

    expect(runB['data.out']).toBe('RESUMED_OK');
    const seenB = JSON.parse(fs.readFileSync(resumeDump, 'utf8'));
    expect(seenB.argv.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(seenB.argv).toContain(tid);
    expect(seenB.restoredFiles).toEqual([`rollout-2026-12-29T11-00-00-${tid}.jsonl`]);
    expect(seenB.prompt).toContain('[INTERRUPT NOTICE]');
    expect(seenB.prompt).toContain('new user msg');
    expect(walkDir(process.env.REDBTN_RUN_DIR_ROOT!)).toEqual([]);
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

describe('runCodexCliStep with more than 100 MB of stdout', () => {
  function run(body: string) {
    process.env.CODEX_CLI_BIN = writeFakeCodex(`${PUT_LINE}whenStdin(() => {${body}});`);
    const { store } = makeInMemoryAuthStore(FRESH_AUTH_JSON);
    const usage: Any[] = [];
    const promise = runCodexCliStep({
      config: { neuronId: 'codex-gpt-6-sol', outputField: 'data.out', userPrompt: 'go', tools: [] } as Any,
      state: { runId: 'run_big', userId: 'user_test', runPublisher: makePublisher(), data: { runId: 'run_big' } },
      neuronCfg: baseNeuronCfg(),
      neuronId: 'codex-gpt-6-sol',
      userId: 'user_test',
      callRunId: 'run_big',
      abortSignal: undefined,
      emitUsage: (response) => usage.push(response),
      dependencies: { authStore: store },
    });
    return { promise, usage };
  }

  it('finishes, keeping the last message, the usage and the thread id', async () => {
    const { promise, usage } = run(`
      put({ type: "thread.started", thread_id: "tid-big" });
      for (let i = 0; i < 105; i++) put({ type: "item.completed", item: { id: "r" + i, type: "reasoning", text: MB } });
      put({ type: "item.completed", item: { id: "m", type: "agent_message", phase: "final_answer", text: MB.repeat(20) + "END-OF-REPORT" } });
      put({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 5 } });
    `);
    const res = await promise;
    const out = res['data.out'] as string;
    expect(out.endsWith('END-OF-REPORT')).toBe(true);
    expect(out.length).toBeLessThan(2 * 1024 * 1024);
    expect((res['data._cli'] as Any)['data.out'].threadId).toBe('tid-big');
    expect(usage[0].usage_metadata.input_tokens).toBe(100);
  }, 120_000);

  it('still fails closed on a forbidden item inside an absurd line after 100 MB', async () => {
    const { promise } = run(`
      for (let i = 0; i < 105; i++) put({ type: "item.completed", item: { type: "reasoning", text: MB } });
      put({ type: "item.completed", item: { aggregated_output: MB.repeat(20), command: "cat /etc/passwd", type: "command_execution" } });
      put({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
    `);
    await expect(promise).rejects.toMatchObject({ code: 'codex_tool_denied' });
  }, 120_000);
});
