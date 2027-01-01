/**
 * `codex-cli` neuron executor: an OpenAI Codex CLI child, not a chat model.
 *
 * # What this is
 *
 * The sibling of `agyCliExecutor` and `claudeCodeExecutor`. A neuron whose
 * `provider` is `codex-cli` is not an HTTP model endpoint: it is a `codex exec`
 * child process spawned inside this neuron step, authenticated with a dedicated
 * ChatGPT subscription sign-in (`auth.json` stored in RedSecrets) rather than a
 * metered OpenAI API key. Codex runs its own agent loop; the only tools it can
 * reach are the run's own tools, served over the per-run Unix-socket MCP bridge
 * (`lib/mcp/run-bridge.ts`) under the run's capability profile.
 *
 * # Verified behavior (codex-cli 0.177.3, verified live on 2026-12-29)
 *
 * Every flag, config key, JSONL event shape and lockdown property below was
 * verified directly against `codex-cli 0.177.3` with live ChatGPT subscription
 * calls, `codex app-server --strict-config --print-startup-config`, and
 * `codex debug prompt-input`:
 *
 *   1. Built-in tool lockdown:
 *      - Shell (`exec_command`, `write_stdin`): removed from the tool surface by
 *        `[features] shell_tool = false`, `unified_exec = false`,
 *        `unified_exec_tty = false`, `shell_snapshot = false` and
 *        `allow_login_shell = false`.
 *      - Web search: removed by `web_search = "disabled"` and
 *        `[tools] web_search = false`.
 *      - Image viewing: removed by `[features] view_image = false`.
 *      - Apps, plugins, memories, hooks, browser_use, computer_use,
 *        image_generation, goals, pets, sleep_tool, background daemon auto-start
 *        and MCP connection sharing: disabled in `[features]` and
 *        `[apps._default] enabled = false`.
 *      - Sub-agents (`collaboration.*` and `list_agent_models`): disabling
 *        `multi_agent` / `multi_agent_v2` alone did NOT remove the collaboration
 *        namespace on GPT-6 models (verified live on `gpt-6-sol` where
 *        `spawn_agent` still ran with `fork_turns="none"` and `max_depth = 0`).
 *        Setting `[agents] enabled = false` COMPLETELY removed the entire
 *        `collaboration` namespace, `list_agent_models`, and the multi-agent
 *        developer prompts.
 *      - File edits (`apply_patch`): `apply_patch_freeform` was removed as a
 *        feature flag in 0.177.3 and GPT-6 models hardwire `apply_patch` inside
 *        `functions.exec`. It cannot be removed from the model's schema via
 *        config. Instead, we lock it down on three layers and fail closed:
 *          a) `default_permissions = "redbtn-none"` with
 *             `[permissions.redbtn-none.filesystem] "/" = "none"` and
 *             `[permissions.redbtn-none.network] enabled = false` denies even
 *             READ access to `/` (`<entry access="deny" escalatable="false">`).
 *             Verified live: `apply_patch` Update and Delete fail before
 *             reading a single byte.
 *          b) `approval_policy = "on-request"` with `approvals_reviewer = "user"`
 *             rejects every non-approved action immediately in non-interactive
 *             `codex exec` mode (verified live: `apply_patch` Add File fails
 *             with `approval request failed`, nothing written on disk).
 *          c) Real-time JSONL stream enforcement: if ANY forbidden built-in item
 *             (`command_execution`, `file_change`, `web_search`,
 *             `collab_tool_call`, `sub_agent_activity`, `image_view`,
 *             `image_generation`, `sleep`, `hook_prompt`, `dynamic_tool_call`,
 *             or `mcp_tool_call` for any server other than `redbtn`) appears on
 *             stdout, the executor immediately kills the child process group,
 *             audits the event, and fails closed with `codex_tool_denied`.
 *      - Remaining non-removable schema entries in 0.177.3 on GPT-6 models:
 *        `functions.exec` (V8 isolate with no Node/fs/network; used by Codex to
 *        call MCP tools), `functions.wait`, `request_user_input_async`, and
 *        `clock__curr_time`. None can touch the worker's filesystem, shell, or
 *        network.
 *
 *   2. Selective MCP bridge approval:
 *      - Configured under `[mcp_servers.redbtn]` with `command`, `args`, `env`,
 *        `enabled = true`, `required = true`, `enabled_tools = [...]`, and
 *        `default_tools_approval_mode = "approve"`.
 *      - Note: `"auto"` did NOT approve our bridge tools without `readOnlyHint`
 *        annotations (verified live: rejected under `approval_policy = "never"`).
 *        `"approve"` approves ONLY the `redbtn` server without a human, while
 *        `approval_policy = "on-request"` + `approvals_reviewer = "user"`
 *        immediately rejects any other MCP server or built-in action (verified
 *        live with a second `other` server set to `"prompt"`).
 *
 *   3. Prompts, model, reasoning effort, structured output, JSONL events:
 *      - System prompt: written as `developer_instructions` in `$CODEX_HOME/config.toml`
 *        (no argv ceiling).
 *      - User prompt: piped on stdin with `-` positional arg (no argv ceiling).
 *      - Model: `-m <model>` verbatim from neuron config (no fixed model list).
 *      - Reasoning effort: `model_reasoning_effort = "<effort>"` in `config.toml`.
 *      - Structured output: written to `$dir/output-schema.json` and passed via
 *        `--output-schema <file>`.
 *      - JSONL events (`codex exec --json`):
 *        `thread.started` (`thread_id`), `turn.started`, `item.started` /
 *        `item.completed` (`agent_message` with `phase: "commentary" | "final_answer"`,
 *        `mcp_tool_call`, `reasoning`, `error`), `turn.completed` (`usage` with
 *        `input_tokens`, `cached_input_tokens` inside `input_tokens`,
 *        `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`
 *        inside `output_tokens`), `error` (non-fatal `Reconnecting...` or fatal
 *        before `turn.failed`), and `turn.failed` (`error.message`).
 *
 *   4. Isolation from host machine:
 *      - Private 0700 `HOME` and `CODEX_HOME` inside the step dir, empty
 *        placeholder `cwd`, `project_doc_max_bytes = 0`, `--ignore-rules`,
 *        `skip_host_skill_discovery = true`, and `[[skills.config]]` entries
 *        disabling all 7 bundled `.system` skills. Verified: decoy `AGENTS.md`
 *        and `.codex/skills` in cwd are never read, and `<skills_instructions>`
 *        is omitted completely.
 *      - Child env is an allowlist built from nothing: `OPENAI_API_KEY`,
 *        `CODEX_API_KEY`, `OPENAI_BASE_URL`, `MONGODB_URI`, `REDIS_URL`,
 *        `INTERNAL_SERVICE_KEY` and `WEBAPP_URL` never enter the child.
 *        `forced_login_method = "chatgpt"` and `cli_auth_credentials_store = "file"`
 *        reinforce subscription-only file auth.
 *
 *   5. Session resume on disk:
 *      - Verified live: `codex exec resume <thread_id> -` needs ONLY the rollout
 *        JSONL file at `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread_id>.jsonl`
 *        (Codex rebuilds `state_5.sqlite` automatically from the rollout file).
 *      - Note: `codex exec resume` does not accept `-C` or `--color`, so
 *        `buildCodexSpawnArgs` omits them on resume and passes `cwd` via `spawn`.
 *
 *   6. Coordinated OAuth sign-in (`codexCliAuth.ts`):
 *      - Single-use rotating refresh tokens are refreshed by at most one process
 *        across the fleet under a Redis distributed lock, written back to
 *        RedSecrets before anyone uses them, and `refresh_token` is stripped to
 *        `""` in the child's private `auth.json`. Verified live: Codex accepts
 *        `refresh_token: ""` with a valid access token and fresh `last_refresh`
 *        and never calls `https://auth.openai.com/oauth/token`.
 *
 * @module lib/nodes/universal/executors/codexCliExecutor
 */

import { laneFor, waitInLane } from '../../../run/lane';
import { spawn, type ChildProcessByStdio } from 'child_process';
import type { Readable, Writable } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

import type { NeuronStepConfig } from '../types';
import { renderTemplate, getNestedProperty } from '../templateRenderer';
import { attachmentsAsText } from './messageAttachments';
import { resolveTools, partitionToolRefs } from '../../../tools/tool-resolver';
import {
  startRunToolBridge,
  isForbiddenForBridge,
  BRIDGE_SERVER_NAME,
  type RunToolBridge,
  type RunBridgeToolRef,
  type RunBridgePublisher,
} from '../../../mcp/run-bridge';
import { getRunPublisher } from '../../../run/contextLookup';
import { runControlRegistry } from '../../../run/RunControlRegistry';
import { sanitizeSegment, runDirRoot, resolveWorkspaceMount } from './claudeCodeExecutor';
import {
  createCliSlotQueue,
  resolveProviderMaxConcurrent,
  slotWaitReporter,
  logSlotAdmission,
} from './cli-slot';
import { DEFAULT_CLI_STEP_TIMEOUT_MS, resolveStepTimeoutMs } from '../../../neurons/run-limits';
import { addReported, reported } from '../../../neurons/token-breakdown';
import {
  StepResumeTracker,
  packFile,
  unpackFile,
  pickTranscriptFiles,
} from '../../../run/step-resume';
import {
  prepareCodexAuth,
  resolveSecretOwnerUserId,
  CodexAuthError,
  type CodexAuthStore,
  type CodexLockRedisClient,
} from './codexCliAuth';
import {
  MAX_ID_CHARS,
  appendTail,
  clipMiddle,
  createLineReader,
  createPublishQueue,
  type PublishQueue,
} from './cli-stream';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

// =============================================================================
// Constants
// =============================================================================

/** Wall-clock ceiling for one CLI child when the step does not set one (12 h). */
export const DEFAULT_TIMEOUT_MS = DEFAULT_CLI_STEP_TIMEOUT_MS;

/** Grace between SIGTERM and SIGKILL. */
export const SIGKILL_GRACE_MS = 10_000;

/** How often the executor re-reads the run record while the child runs. */
export const RUN_POLL_INTERVAL_MS = 60_000;

/** Sanity bound on prompt size (prompt goes on stdin, not argv). */
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;

/** Bytes of stderr kept for diagnostics on failure. */
export const STDERR_TAIL_BYTES = 2048;

/** Bundled `.system` skills shipped by codex-cli 0.177.3; all disabled in config.toml. */
export const CODEX_BUNDLED_SYSTEM_SKILLS: readonly string[] = [
  'imagegen',
  'openai-docs',
  'skill-creator',
  'skill-installer',
  'review-agent',
  'create-statusline',
  'match-settings-to-the-task',
];

/**
 * Built-in Codex feature flags explicitly disabled in `config.toml`.
 * Every entry was verified accepted under `codex exec --strict-config` on 0.177.3.
 */
export const CODEX_DISABLED_FEATURES: readonly string[] = [
  'shell_tool',
  'unified_exec',
  'unified_exec_tty',
  'shell_snapshot',
  'view_image',
  'apps',
  'plugins',
  'plugin_sharing',
  'remote_plugin',
  'multi_agent',
  'multi_agent_v2',
  'memories',
  'hooks',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'in_app_browser',
  'computer_use',
  'image_generation',
  'goals',
  'pets',
  'pets_creation',
  'sleep_tool',
  'daemon_auto_start',
  'daemon_updates',
  'mcp_connection_sharing',
  'skill_mcp_dependency_install',
  'tool_suggest',
  'in_app_local_automation',
];

/**
 * Built-in JSONL item types that must never execute in a redbtn neuron step.
 * Observing any of these triggers immediate child termination and fails closed
 * with `codex_tool_denied`.
 */
export const CODEX_FORBIDDEN_ITEM_TYPES: ReadonlySet<string> = new Set([
  'command_execution',
  'commandExecution',
  'file_change',
  'fileChange',
  'web_search',
  'webSearch',
  'collab_tool_call',
  'collabAgentToolCall',
  'sub_agent_activity',
  'subAgentActivity',
  'image_view',
  'imageView',
  'image_generation',
  'imageGeneration',
  'sleep',
  'hook_prompt',
  'hookPrompt',
  'dynamic_tool_call',
  'dynamicToolCall',
  'computer_use',
  'computerUse',
  'browser_use',
  'browserUse',
]);

/** Fixed preamble prepended to developer_instructions. */
export const BRIDGE_PREAMBLE =
  `Your only tools are the tools of the '${BRIDGE_SERVER_NAME}' MCP server; they act on ` +
  'the workspace machine at %TREE%. Every built-in capability (shell, file editing, file ' +
  'reading, web search, image viewing, sub-agents, apps, plugins) is disabled or denied by ' +
  'policy and will fail without running. You have no local filesystem, shell, or network.';

/** Statuses after which a run will never make progress again. */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'error',
  'interrupted',
]);

/** Shape check only: stops flags or whitespace reaching argv. Not a fixed model list. */
const CODEX_MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

// =============================================================================
// Errors
// =============================================================================

/**
 * A step failure with a stable machine-readable `code` (`codex_*`).
 *
 * Codes and whether `neuronFallback` hops to `fallbackNeuronId`
 * (see `CODEX_CLI_FALLBACK_CODES` in `neuronFallback.ts`):
 *
 *   - `codex_no_token`             : no auth.json secret resolved.        NO hop.
 *   - `codex_invalid_auth`         : malformed or API-key auth secret.    NO hop.
 *   - `codex_auth_required`        : sign-in expired/revoked; human must
 *                                    re-login via device-auth.            NO hop.
 *   - `codex_secret_write_failed`  : cannot persist rotated token back
 *                                    to RedSecrets (or no Redis for lock).NO hop.
 *   - `codex_bad_model`            : empty/invalid model or CLI refused
 *                                    model/effort.                        NO hop.
 *   - `codex_prompt_too_large`     : prompt exceeds MAX_PROMPT_BYTES.     NO hop.
 *   - `codex_bad_structured_output`: structuredOutput requested but CLI
 *                                    returned non-JSON.                   NO hop.
 *   - `codex_tool_denied`          : forbidden built-in or non-bridge
 *                                    tool attempted; failed closed.       NO hop.
 *   - `codex_bridge_invalid`       : bridge MCP config malformed.         NO hop.
 *   - `codex_spawn_failed`         : codex binary missing/not executable. hop.
 *   - `codex_rate_limited`         : ChatGPT subscription usage limit.    hop.
 *   - `codex_queue_timeout`        : never got a worker CLI slot.         hop.
 *   - `codex_refresh_lock_timeout` : Redis refresh lock timed out.        hop.
 *   - `codex_timeout`              : step wall-clock timeout hit.         hop.
 *   - `codex_failed`               : exited without a usable result.      hop.
 *   - `codex_error_result`         : turn.failed with upstream error.     hop.
 */
export class CodexCliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CodexCliError';
    this.code = code;
  }
}

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

// =============================================================================
// Worker-wide concurrency semaphore
// =============================================================================

const slots = createCliSlotQueue({
  provider: 'codex-cli',
  maxConcurrent,
  queueTimeoutError: (maxWaitMs, max) =>
    new CodexCliError(
      'codex_queue_timeout',
      max !== undefined
        ? `waited ${maxWaitMs} ms for one of ${max} codex-cli slot(s) on this ` +
          'worker and never got one; raise CODEX_CLI_MAX_CONCURRENT or add workers'
        : `waited ${maxWaitMs} ms for codex-cli CLI memory budget on this ` +
          'worker and never got room; raise CLI_MEMORY_BUDGET_MB or add workers',
    ),
});

export function maxConcurrent(): number | undefined {
  return resolveProviderMaxConcurrent('codex-cli');
}

/** How long a step may wait for a slot. Defaults to its whole budget. */
export function queueWaitMs(timeoutMs: number): number {
  const raw = Number.parseInt(process.env.CODEX_CLI_QUEUE_WAIT_MS || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : timeoutMs;
}

export function acquireSlot(
  abortSignal: AbortSignal | undefined,
  maxWaitMs: number,
  onWaiting?: (reason: string) => void,
): Promise<void> {
  return slots.acquire(abortSignal, maxWaitMs, onWaiting);
}

export function releaseSlot(): void {
  slots.release();
}

/** Test-only: current occupancy of the worker-wide semaphore. */
export function __codexSlotsInUse(): number {
  return slots.inUse();
}

// =============================================================================
// Live children: surviving the worker's own death
// =============================================================================

const livePgids = new Set<number>();
let exitHooksInstalled = false;

function killAllLiveChildren(signal: NodeJS.Signals = 'SIGTERM'): void {
  for (const pgid of livePgids) {
    try {
      process.kill(-pgid, signal);
    } catch {
      /* already gone */
    }
  }
  livePgids.clear();
}

function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;

  process.on('exit', () => killAllLiveChildren('SIGKILL'));

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      // Let the host (for example redworker's SIGTERM drain handler) drain
      // in-flight runs when it owns shutdown.
      if (process.listenerCount(signal) > 1) return;
      killAllLiveChildren('SIGTERM');
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
}

/** Test-only: pgids currently registered as live. */
export function __codexLiveChildCount(): number {
  return livePgids.size;
}

// =============================================================================
// Model and reasoning effort
// =============================================================================

/**
 * The neuron's `model`, passed to `codex exec -m` as written.
 *
 * There is no fixed list of known models in code. OpenAI updates the ChatGPT
 * Codex model catalog independently of engine releases; an unknown or
 * unsupported model is rejected by Codex and surfaced as `codex_bad_model`.
 */
export function resolveCodexModel(raw: unknown): string {
  if (typeof raw === 'string' && CODEX_MODEL_SHAPE.test(raw)) return raw;
  throw new CodexCliError(
    'codex_bad_model',
    raw === undefined || raw === null || raw === ''
      ? 'the neuron names no model; set one on the neuron'
      : `neuron model ${JSON.stringify(raw)} is not a valid model id`,
  );
}

/**
 * Reasoning effort (`model_reasoning_effort` in `config.toml`), preferring the
 * node's parameters over the neuron doc. Passed as written so new model levels
 * work without an engine release.
 */
export function resolveCodexEffort(state: AnyObject, neuronCfg: AnyObject): string | undefined {
  for (const candidate of [state?.parameters?.effort, neuronCfg?.parameters?.effort]) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    if (typeof candidate === 'string' && /^[a-z]{1,16}$/.test(candidate)) return candidate;
    console.warn(`[CodexCli] ignoring reasoning effort ${JSON.stringify(candidate)}: not a level name`);
  }
  return undefined;
}

// =============================================================================
// Private HOME, CODEX_HOME, environment allowlist, and config.toml
// =============================================================================

/**
 * The child's entire environment. An allowlist built from nothing.
 *
 * Worker secrets (`MONGODB_URI`, `REDIS_URL`, `INTERNAL_SERVICE_KEY`,
 * `WEBAPP_URL`) never enter the child. `OPENAI_API_KEY`, `CODEX_API_KEY`,
 * `OPENAI_BASE_URL`, `OPENAI_ORG_ID` and `OPENAI_PROJECT` never enter either:
 * a leaked `OPENAI_API_KEY` or `CODEX_API_KEY` would move the bill from the
 * ChatGPT subscription onto the metered OpenAI API.
 */
export function buildCodexChildEnv(params: {
  home: string;
  codexHome: string;
  dir: string;
  parentEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const parent = params.parentEnv ?? process.env;
  return {
    PATH: parent.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: params.home,
    CODEX_HOME: params.codexHome,
    TMPDIR: params.dir,
    XDG_CONFIG_HOME: path.join(params.home, '.config'),
    XDG_CACHE_HOME: path.join(params.home, '.cache'),
    LANG: parent.LANG || 'C.UTF-8',
    TZ: 'UTC',
    TERM: 'dumb',
    NO_COLOR: '1',
  };
}

export interface CodexBridgeStdioConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Extract and validate the single private redbtn stdio bridge server config. */
export function extractBridgeServerConfig(bridge: RunToolBridge): CodexBridgeStdioConfig {
  const map = bridge.mcpConfig?.mcpServers;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new CodexCliError('codex_bridge_invalid', 'Run bridge did not provide an mcpServers map');
  }
  const entries = Object.entries(map as AnyObject);
  if (entries.length !== 1 || entries[0][0] !== BRIDGE_SERVER_NAME) {
    throw new CodexCliError(
      'codex_bridge_invalid',
      `Refusing to configure any MCP server other than '${BRIDGE_SERVER_NAME}'`,
    );
  }
  const cfg = entries[0][1] as AnyObject;
  if (
    !cfg ||
    typeof cfg.command !== 'string' ||
    !cfg.command ||
    !Array.isArray(cfg.args) ||
    !cfg.args.every((a: unknown) => typeof a === 'string') ||
    !cfg.env ||
    typeof cfg.env !== 'object' ||
    Array.isArray(cfg.env)
  ) {
    throw new CodexCliError('codex_bridge_invalid', 'Private Redbtn MCP bridge configuration is incomplete');
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.env as AnyObject)) {
    if (typeof v === 'string') env[k] = v;
  }
  return { command: cfg.command, args: cfg.args as string[], env };
}

function tomlString(value: string): string {
  // JSON string escaping is a strict subset of TOML basic strings.
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

export interface BuildCodexConfigTomlInput {
  developerInstructions: string;
  effort?: string;
  bridgeServer?: CodexBridgeStdioConfig | null;
  bridgeToolNames?: string[];
  toolTimeoutSec?: number;
}

/**
 * Generate the locked-down `$CODEX_HOME/config.toml` for one step.
 *
 * Kept pure so every lockdown rule and MCP approval setting is asserted in
 * unit tests. Verified against `codex exec --strict-config` on 0.177.3.
 */
export function buildCodexConfigToml(input: BuildCodexConfigTomlInput): string {
  const lines: string[] = [
    'web_search = "disabled"',
    'default_permissions = "redbtn-none"',
    'approval_policy = "on-request"',
    'approvals_reviewer = "user"',
    'project_doc_max_bytes = 0',
    'forced_login_method = "chatgpt"',
    'cli_auth_credentials_store = "file"',
    'mcp_oauth_credentials_store = "file"',
    'allow_login_shell = false',
    'check_for_update_on_startup = false',
    'suppress_unstable_features_warning = true',
  ];

  if (input.effort) {
    lines.push(`model_reasoning_effort = ${tomlString(input.effort)}`);
  }
  if (input.developerInstructions) {
    lines.push(`developer_instructions = ${tomlString(input.developerInstructions)}`);
  }

  lines.push(
    '',
    '[permissions.redbtn-none.filesystem]',
    '"/" = "none"',
    '',
    '[permissions.redbtn-none.network]',
    'enabled = false',
    '',
    '[agents]',
    'enabled = false',
    '',
    '[analytics]',
    'enabled = false',
    '',
    '[feedback]',
    'enabled = false',
    '',
    '[apps._default]',
    'enabled = false',
    '',
    '[tools]',
    'web_search = false',
  );

  for (const skill of CODEX_BUNDLED_SYSTEM_SKILLS) {
    lines.push('', '[[skills.config]]', `name = ${tomlString(skill)}`, 'enabled = false');
  }

  lines.push('', '[features]');
  for (const feature of CODEX_DISABLED_FEATURES) {
    lines.push(`${feature} = false`);
  }
  lines.push('skip_host_skill_discovery = true');

  const toolNames = input.bridgeToolNames ?? [];
  if (input.bridgeServer && toolNames.length > 0) {
    const toolTimeout = Math.max(60, Math.min(Math.ceil(input.toolTimeoutSec ?? 600), 86_400));
    lines.push(
      '',
      `[mcp_servers.${BRIDGE_SERVER_NAME}]`,
      `command = ${tomlString(input.bridgeServer.command)}`,
      `args = [${input.bridgeServer.args.map(tomlString).join(', ')}]`,
      'enabled = true',
      'required = true',
      'default_tools_approval_mode = "approve"',
      `enabled_tools = [${toolNames.map(tomlString).join(', ')}]`,
      'startup_timeout_sec = 30',
      `tool_timeout_sec = ${toolTimeout}`,
    );
    const envEntries = Object.entries(input.bridgeServer.env);
    if (envEntries.length > 0) {
      lines.push('', `[mcp_servers.${BRIDGE_SERVER_NAME}.env]`);
      for (const [k, v] of envEntries) {
        lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Create the child's private `HOME` and `CODEX_HOME` with 0700 dirs and 0600 files.
 */
export function buildCodexHome(params: {
  home: string;
  codexHome: string;
  childAuthJson: string;
  configToml: string;
}): void {
  const { home, codexHome, childAuthJson, configToml } = params;
  for (const dir of [home, path.join(home, '.config'), path.join(home, '.cache'), codexHome]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  const authPath = path.join(codexHome, 'auth.json');
  fs.writeFileSync(authPath, childAuthJson, { mode: 0o600 });
  fs.chmodSync(authPath, 0o600);

  const configPath = path.join(codexHome, 'config.toml');
  fs.writeFileSync(configPath, configToml, { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
}

// =============================================================================
// argv
// =============================================================================

export interface CodexSpawnArgsInput {
  model: string;
  cwd: string;
  outputSchemaPath?: string;
  resumeSessionId?: string;
}

/**
 * Build the exact argv for `codex exec` or `codex exec resume`.
 *
 * Pure so unit tests can assert that dangerous escape flags
 * (`--dangerously-bypass-approvals-and-sandbox`, `--yolo`, `--full-auto`,
 * `--approve-for-me`, `--search`, `--dangerously-bypass-hook-trust`) are never
 * passed and that the user prompt always arrives via stdin (`-`).
 */
export function buildCodexSpawnArgs(input: CodexSpawnArgsInput): string[] {
  if (input.resumeSessionId) {
    // Verified against `codex exec resume --help` (0.177.3): resume does not
    // accept `-C` or `--color`; cwd is still passed to spawn().
    const args: string[] = [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '--ignore-rules',
      '--strict-config',
      '-m',
      input.model,
    ];
    if (input.outputSchemaPath) {
      args.push('--output-schema', input.outputSchemaPath);
    }
    args.push(input.resumeSessionId, '-');
    return args;
  }

  const args: string[] = [
    'exec',
    '--json',
    '--color',
    'never',
    '--skip-git-repo-check',
    '--ignore-rules',
    '--strict-config',
    '-C',
    input.cwd,
    '-m',
    input.model,
  ];
  if (input.outputSchemaPath) {
    args.push('--output-schema', input.outputSchemaPath);
  }
  args.push('-');
  return args;
}

// =============================================================================
// JSONL event parsing, forbidden-item guard, and usage mapping
// =============================================================================

export interface CodexUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  uncached_input_tokens: number;
  thinking_tokens?: number;
  input_token_details: { cache_creation?: number; cache_read?: number };
}

export interface ParsedCodexStream {
  threadId: string | null;
  finalAnswer: string | null;
  lastAgentMessage: string | null;
  usage: CodexUsage;
  turnCompleted: boolean;
  turnFailedError: string | null;
  fatalError: string | null;
  nonFatalErrors: string[];
  forbiddenItems: string[];
  mcpToolCalls: number;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Map Codex's `turn.completed` `usage` object onto the engine's `usage_metadata`.
 *
 * Verified live on codex-cli 0.177.3 (2026-12-29):
 *   - `cached_input_tokens` is INCLUDED in `input_tokens` (for example
 *     `input_tokens: 16611, cached_input_tokens: 16302`), matching the OpenAI
 *     Responses API and `extractCacheUsage`.
 *   - `reasoning_output_tokens` is INCLUDED in `output_tokens` (for example
 *     `output_tokens: 531, reasoning_output_tokens: 34`).
 */
export function mapCodexUsage(usage: AnyObject | undefined): CodexUsage {
  const u = usage || {};
  const input = num(u.input_tokens);
  const cacheRead = num(u.cached_input_tokens);
  const cacheCreation = num(u.cache_write_input_tokens);
  const output = num(u.output_tokens);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    uncached_input_tokens: Math.max(0, input - cacheRead - cacheCreation),
    ...reported({ thinking_tokens: u.reasoning_output_tokens }),
    input_token_details: reported({
      cache_creation: u.cache_write_input_tokens,
      cache_read: u.cached_input_tokens,
    }),
  };
}

function addUsage(acc: CodexUsage, next: CodexUsage): CodexUsage {
  const input = acc.input_tokens + next.input_tokens;
  const output = acc.output_tokens + next.output_tokens;
  const details = addReported(acc.input_token_details, next.input_token_details);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    uncached_input_tokens: Math.max(0, input - (details.cache_read ?? 0) - (details.cache_creation ?? 0)),
    ...addReported(reported({ thinking_tokens: acc.thinking_tokens }), { thinking_tokens: next.thinking_tokens }),
    input_token_details: details,
  };
}

/**
 * Inspect one JSONL `item` object. Returns a human-readable descriptor when
 * the item represents a forbidden built-in ability or non-bridge MCP server,
 * or `null` when allowed.
 */
export function checkForbiddenCodexItem(item: unknown): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = item as AnyObject;
  const itemType = typeof obj.type === 'string' ? obj.type : '';
  if (!itemType) return null;

  if (itemType === 'mcp_tool_call' || itemType === 'mcpToolCall') {
    const server = typeof obj.server === 'string' ? obj.server : '';
    const tool = typeof obj.tool === 'string' ? obj.tool : 'unknown';
    if (server !== BRIDGE_SERVER_NAME) {
      return `mcp_tool_call(${server.slice(0, 40)}/${tool.slice(0, 64)})`;
    }
    return null;
  }

  if (CODEX_FORBIDDEN_ITEM_TYPES.has(itemType) || /_tool_call$|ToolCall$/.test(itemType)) {
    let detail = '';
    if (typeof obj.command === 'string') detail = obj.command.slice(0, 120);
    else if (typeof obj.tool === 'string') detail = obj.tool.slice(0, 80);
    else if (typeof obj.query === 'string') detail = obj.query.slice(0, 80);
    else if (typeof obj.path === 'string') detail = obj.path.slice(0, 120);
    else if (Array.isArray(obj.changes) && obj.changes[0]?.path) {
      detail = String(obj.changes[0].path).slice(0, 120);
    }
    const name = itemType.slice(-64);
    return detail ? `${name}(${detail})` : name;
  }

  return null;
}

/** True when a top-level `error` event is a transient WebSocket/HTTP retry notice. */
function isTransientReconnectMessage(msg: string): boolean {
  return /^Reconnecting\.\.\.\s*\d+\/\d+/i.test(msg.trim());
}

/**
 * Incremental parser of `codex exec --json` stdout. Keeps the last messages,
 * usage totals and a bounded number of errors and denials, never the stream.
 */
export function createCodexJsonlParser(): {
  push: (rawLine: string) => AnyObject | null;
  result: () => ParsedCodexStream;
} {
  let threadId: string | null = null;
  let finalAnswer: string | null = null;
  let lastAgentMessage: string | null = null;
  let usage = mapCodexUsage(undefined);
  let turnCompleted = false;
  let turnFailedError: string | null = null;
  let fatalError: string | null = null;
  const nonFatalErrors: string[] = [];
  const forbiddenItems: string[] = [];
  let mcpToolCalls = 0;

  const addError = (message: string): void => {
    nonFatalErrors.push(clipMiddle(message));
    if (nonFatalErrors.length > 20) nonFatalErrors.shift();
  };

  const consume = (ev: AnyObject): void => {
    const type = typeof ev.type === 'string' ? ev.type : '';
    if (type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id) {
      threadId = ev.thread_id.slice(0, MAX_ID_CHARS);
    } else if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
      const item = ev.item as AnyObject | undefined;
      if (!item || typeof item !== 'object') return;
      const forbidden = checkForbiddenCodexItem(item);
      if (forbidden && forbiddenItems.length < 20 && !forbiddenItems.includes(forbidden)) {
        forbiddenItems.push(forbidden);
      }
      if (type === 'item.completed') {
        const itemType = typeof item.type === 'string' ? item.type : '';
        if (itemType === 'agent_message' || itemType === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text : '';
          lastAgentMessage = text;
          if (item.phase === 'final_answer' || item.phase === undefined || item.phase === null) {
            finalAnswer = text;
          }
        } else if (itemType === 'mcp_tool_call' || itemType === 'mcpToolCall') {
          if (item.server === BRIDGE_SERVER_NAME) mcpToolCalls += 1;
        } else if (itemType === 'error' && typeof item.message === 'string') {
          addError(item.message);
        }
      }
    } else if (type === 'turn.completed') {
      turnCompleted = true;
      if (ev.usage && typeof ev.usage === 'object') {
        usage = addUsage(usage, mapCodexUsage(ev.usage as AnyObject));
      }
    } else if (type === 'turn.failed') {
      const msg =
        typeof ev.error?.message === 'string'
          ? ev.error.message
          : typeof ev.message === 'string'
            ? ev.message
            : 'Codex turn failed';
      turnFailedError = clipMiddle(msg);
    } else if (type === 'error' && typeof ev.message === 'string') {
      if (isTransientReconnectMessage(ev.message)) {
        addError(ev.message);
      } else {
        fatalError = clipMiddle(ev.message);
      }
    }
  };

  return {
    push(rawLine) {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return null;
      let ev: AnyObject;
      try {
        ev = JSON.parse(line) as AnyObject;
      } catch {
        return null;
      }
      if (!ev || typeof ev !== 'object') return null;
      consume(ev);
      return ev;
    },
    result: () => ({
      threadId,
      finalAnswer,
      lastAgentMessage,
      usage,
      turnCompleted,
      turnFailedError,
      fatalError,
      nonFatalErrors,
      forbiddenItems,
      mcpToolCalls,
    }),
  };
}

/** Parse a complete JSONL stdout from `codex exec --json`. */
export function parseCodexJsonl(stdout: string): ParsedCodexStream {
  const parser = createCodexJsonlParser();
  for (const line of stdout.split('\n')) parser.push(line);
  return parser.result();
}

// =============================================================================
// Error classifiers & redaction
// =============================================================================

export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) {
      out = out.split(s).join('[REDACTED:CODEX_AUTH]');
    }
  }
  return out;
}

/** Recognizes Codex auth failures (never falls back; human must re-sign in). */
export function looksLikeCodexAuthError(text: string): boolean {
  if (!text) return false;
  return (
    /Not logged in\. Run `codex login`/i.test(text) ||
    /access token could not be refreshed/i.test(text) ||
    /refresh_token_(reused|invalidated|expired)/i.test(text) ||
    /please log out and sign in again/i.test(text) ||
    /authentication token is not from a valid issuer/i.test(text) ||
    /invalid_issuer|invalid_grant/i.test(text) ||
    /\b401\b[^\n]{0,60}unauthori[sz]ed/i.test(text) ||
    /unauthori[sz]ed\s*\(401\)/i.test(text) ||
    /token.*(expired|revoked|invalid).*sign in/i.test(text)
  );
}

/** Recognizes ChatGPT subscription usage / rate limits (eligible for fallback). */
export function looksLikeCodexRateLimit(text: string): boolean {
  if (!text) return false;
  return (
    /usage[_ ]?limit/i.test(text) ||
    /usageLimitExceeded/i.test(text) ||
    /rateLimitExceeded/i.test(text) ||
    /rate[ _-]?limit/i.test(text) ||
    /\b429\b/.test(text) ||
    /too many requests/i.test(text) ||
    /quota[_ ]?(exceeded|exhausted|reached)/i.test(text) ||
    /serverOverloaded|overloaded|at capacity/i.test(text) ||
    /hit your (chatgpt|codex|plus|pro) (usage )?limit/i.test(text)
  );
}

/** Recognizes an unknown/unsupported model or reasoning effort error. */
export function looksLikeCodexBadModel(text: string): boolean {
  if (!text) return false;
  return (
    /model is not supported/i.test(text) ||
    /is not supported when using Codex/i.test(text) ||
    /modelNotFound|model_not_found|unknown model|unsupported model/i.test(text) ||
    /invalid reasoning effort|unsupported reasoning effort|model_reasoning_effort/i.test(text) ||
    /does not exist or you do not have access to it/i.test(text)
  );
}

// =============================================================================
// Session rollout collection / restoration (StepResumeTracker)
// =============================================================================

/**
 * Collect the rollout JSONL file(s) for `threadId` relative to `codexHome`.
 * Verified on codex-cli 0.177.3: only `sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`
 * is required on disk for `codex exec resume <id> -`.
 */
export function collectCodexRollout(
  codexHome: string,
  threadId: string,
): Record<string, string> {
  const files: Record<string, string> = {};
  if (!threadId) return files;
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return files;

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
        try {
          const rel = path.relative(codexHome, full);
          files[rel] = packFile(fs.readFileSync(full));
        } catch {
          /* unreadable file skipped */
        }
      }
    }
  };

  walk(sessionsRoot);
  return files;
}

/** Restore collected rollout file(s) under `codexHome`, refusing any path escape. */
export function restoreCodexRollout(codexHome: string, files: Record<string, string>): number {
  const root = path.resolve(codexHome);
  let restored = 0;
  for (const [rel, packed] of Object.entries(files)) {
    const target = path.resolve(root, rel);
    if (!target.startsWith(root + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, unpackFile(packed), { mode: 0o600 });
    restored += 1;
  }
  return restored;
}

// =============================================================================
// The executor
// =============================================================================

export interface CodexCliDependencies {
  authStore?: CodexAuthStore | null;
  redisFactory?: (opts: { signal?: AbortSignal; timeoutMs: number }) => Promise<CodexLockRedisClient>;
  fetchFn?: typeof fetch;
  now?: () => number;
  lockTtlMs?: number;
  lockWaitMs?: number;
  lockPollMs?: number;
}

export interface RunCodexCliStepOptions {
  config: NeuronStepConfig;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: any;
  /** Neuron config resolved by `NeuronRegistry.getConfig` (carries apiKey + secretName). */
  neuronCfg: AnyObject;
  neuronId: string;
  userId: string | undefined;
  callRunId: string | undefined;
  abortSignal: AbortSignal | undefined;
  emitUsage: (providerResponse: unknown, modelHint?: string, stepIdOverride?: string) => void;
  /** Called after an OAuth refresh writes back to RedSecrets so caches can clear. */
  onSecretRefreshed?: () => void;
  /** Internal test seams; never configurable from neuron documents. */
  dependencies?: CodexCliDependencies;
}

/**
 * Run one `codex-cli` neuron step.
 *
 * Returns `{ [outputField]: output, 'data._cli': cliBag }` matching every other
 * CLI neuron executor.
 */
export async function runCodexCliStep(
  options: RunCodexCliStepOptions,
): Promise<Record<string, unknown>> {
  const { config, state, neuronCfg, neuronId, userId, callRunId, abortSignal, emitUsage } = options;

  const stepId = config.outputField;
  const runId = callRunId || state?.runId || state?.data?.runId || 'norun';
  const publisher: AnyObject | undefined = getRunPublisher(state);

  const resumeTracker = await StepResumeTracker.create(state, config as AnyObject, 'cli', neuronId);
  let stepCompleted = false;
  let effectiveThreadId = '';

  const initialRawAuth =
    (typeof neuronCfg?.apiKey === 'string' && neuronCfg.apiKey.trim()) || '';
  if (!initialRawAuth) {
    throw new CodexCliError(
      'codex_no_token',
      `Neuron '${neuronId}' is provider 'codex-cli' but no subscription auth.json resolved. ` +
        'Set secretName on the neuron and store the auth.json created by ' +
        '`codex login --device-auth` in an empty CODEX_HOME.',
    );
  }

  const model = resolveCodexModel(neuronCfg?.model);
  const effort = resolveCodexEffort(state, neuronCfg);
  const mount = resolveWorkspaceMount(state);
  const lane = laneFor(runId);
  const timeoutMs = lane ? Infinity : resolveStepTimeoutMs((config as AnyObject).timeoutMs, DEFAULT_TIMEOUT_MS);

  const dir = path.join(
    runDirRoot(),
    sanitizeSegment(runId, 'norun'),
    `codex-${sanitizeSegment(stepId, 'step')}-${crypto.randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const realStepDir = realDir(dir);
  const home = path.join(realStepDir, 'home');
  const codexHome = path.join(realStepDir, 'codex-home');
  const cwd = ensureCwd(mount.tree, realStepDir);

  let bridge: RunToolBridge | null = null;
  let child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  let publishQueue: PublishQueue | null = null;
  let unregisterCancel: (() => void) | null = null;
  let onAbort: (() => void) | null = null;
  let wallTimer: NodeJS.Timeout | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let slotHeld = false;
  let spawnedPgid: number | null = null;

  const ctl: {
    killReason: string | null;
    timedOut: boolean;
    forbiddenTool: string | null;
  } = {
    killReason: null,
    timedOut: false,
    forbiddenTool: null,
  };

  const signalGroup = (signal: NodeJS.Signals): void => {
    const pid = child?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child?.kill(signal);
      } catch {
        /* already gone */
      }
    }
  };

  let killSnapshot: Record<string, string> | null = null;
  const requestKill = (reason: string): void => {
    if (ctl.killReason) return;
    if (effectiveThreadId && /cancel|abort/i.test(reason)) {
      try {
        killSnapshot = collectCodexRollout(codexHome, effectiveThreadId);
      } catch {
        /* best effort */
      }
    }
    ctl.killReason = reason;
    publishQueue?.release();
    console.warn(`[CodexCli] killing CLI child for run ${runId}: ${reason}`);
    signalGroup('SIGTERM');
    killTimer = setTimeout(() => signalGroup('SIGKILL'), SIGKILL_GRACE_MS);
    killTimer.unref?.();
  };

  try {
    // ── Prompts (validate size before acquiring a slot) ────────────────────
    const preambleTree =
      typeof state?.data?.workingDir === 'string' && state.data.workingDir.trim()
        ? state.data.workingDir
        : mount.tree;
    const preamble = BRIDGE_PREAMBLE.replace('%TREE%', preambleTree);
    const systemPrompt = buildSystemPrompt(config, state, preamble);
    const userPrompt = resumeTracker.userPrompt(buildUserPrompt(config, state));

    const promptBytes =
      Buffer.byteLength(systemPrompt, 'utf8') + Buffer.byteLength(userPrompt, 'utf8');
    if (promptBytes > MAX_PROMPT_BYTES) {
      throw new CodexCliError(
        'codex_prompt_too_large',
        `codex-cli step '${stepId}' built a ${promptBytes} byte prompt; maximum is ${MAX_PROMPT_BYTES} bytes.`,
      );
    }

    // ── Worker slot queue ──────────────────────────────────────────────────
    const queueBudgetMs = lane ? Infinity : Math.min(timeoutMs, queueWaitMs(timeoutMs));
    const queueStartedAt = Date.now();
    await waitInLane(lane, acquireSlot(
      abortSignal,
      queueBudgetMs,
      slotWaitReporter({
        publisher,
        currentNodeId: () => runControlRegistry.get(runId)?.currentNodeId,
        stepId,
        runId,
        logPrefix: 'CodexCli',
      }),
    ));
    slotHeld = true;
    const queuedMs = Date.now() - queueStartedAt;

    const runTimeoutMs = timeoutMs - queuedMs;
    if (runTimeoutMs <= 0) {
      throw new CodexCliError(
        'codex_queue_timeout',
        `codex-cli step '${stepId}' spent its entire ${timeoutMs} ms budget queued for a slot`,
      );
    }
    logSlotAdmission('CodexCli', stepId, queuedMs);

    if (abortSignal?.aborted) {
      throw abortError(`codex-cli step '${stepId}' aborted while queued for a slot`);
    }
    if (runControlRegistry.wasCancelled(runId)) {
      throw abortError(`codex-cli step '${stepId}' was cancelled while queued for a slot`);
    }
    if (queuedMs > 0 && publisher?.getState) {
      try {
        const queuedRunState = await publisher.getState();
        const queuedStatus = queuedRunState?.status;
        if (typeof queuedStatus === 'string' && TERMINAL_RUN_STATUSES.has(queuedStatus)) {
          throw abortError(
            `codex-cli step '${stepId}' not started: run went ${queuedStatus} while queued`,
          );
        }
      } catch (err) {
        if ((err as AnyObject)?.name === 'AbortError') throw err;
      }
    }

    // ── Coordinated OAuth auth (Redis lock + RedSecrets write-back) ────────
    const secretName =
      typeof neuronCfg?.secretName === 'string' && neuronCfg.secretName.trim()
        ? neuronCfg.secretName.trim()
        : undefined;
    const ownerUserId = resolveSecretOwnerUserId(neuronCfg, userId);

    let preparedAuth;
    try {
      preparedAuth = await prepareCodexAuth({
        initialRawAuth,
        secretName,
        ownerUserId,
        stepBudgetMs: runTimeoutMs,
        abortSignal,
        onRefreshed: options.onSecretRefreshed,
        store: options.dependencies?.authStore,
        redisFactory: options.dependencies?.redisFactory,
        fetchFn: options.dependencies?.fetchFn,
        now: options.dependencies?.now,
        lockTtlMs: options.dependencies?.lockTtlMs,
        lockWaitMs: options.dependencies?.lockWaitMs,
        lockPollMs: options.dependencies?.lockPollMs,
      });
    } catch (err) {
      if (err instanceof CodexAuthError) {
        throw new CodexCliError(err.code, err.message);
      }
      throw err;
    }

    // ── Tools -> per-run MCP bridge ────────────────────────────────────────
    const attached = Array.isArray(config.tools) ? config.tools : [];
    const { clientRefs, hostedCapabilities } = partitionToolRefs(attached);
    if (hostedCapabilities.length > 0) {
      console.warn(
        `[CodexCli] ignoring ${hostedCapabilities.length} hosted tool capability/ies ` +
          `(${hostedCapabilities.join(', ')}): provider 'codex-cli' executes its own loop.`,
      );
    }
    const resolved = await resolveTools(clientRefs, state);
    const servable: RunBridgeToolRef[] = [];
    for (const tool of resolved) {
      if (isForbiddenForBridge(tool.name)) {
        console.warn(`[CodexCli] tool '${tool.name}' is forbidden for a bridge caller; dropped`);
        continue;
      }
      servable.push(tool);
    }

    let bridgeServer: CodexBridgeStdioConfig | null = null;
    if (servable.length > 0) {
      bridge = await startRunToolBridge({
        runId,
        state,
        publisher: (publisher as RunBridgePublisher | undefined) ?? null,
        resolvedTools: servable,
        environmentId:
          typeof state?.data?.environmentId === 'string' ? state.data.environmentId : '',
        workingDir:
          typeof state?.data?.workingDir === 'string' && state.data.workingDir
            ? state.data.workingDir
            : mount.tree,
        abortSignal: abortSignal ?? null,
        neuronStepId: stepId,
        dir: realStepDir,
        maxToolIterations: config.maxToolIterations as number | string | undefined,
        maxRepeatedToolCalls: (config as AnyObject).maxRepeatedToolCalls,
        toolImages: (config as AnyObject).toolImages === 'describe' ? 'describe' : 'pass',
        onCancel: () => requestKill('run cancelled'),
      });
      bridgeServer = extractBridgeServerConfig(bridge);
    }

    // ── Private HOME and CODEX_HOME ────────────────────────────────────────
    const configToml = buildCodexConfigToml({
      developerInstructions: systemPrompt,
      effort,
      bridgeServer,
      bridgeToolNames: bridge?.toolNames ?? [],
      toolTimeoutSec: Math.ceil(runTimeoutMs / 1000),
    });
    buildCodexHome({
      home,
      codexHome,
      childAuthJson: preparedAuth.childAuthJson,
      configToml,
    });

    // Optional structured output JSON Schema file (0600 inside step dir)
    let outputSchemaPath: string | undefined;
    if (config.structuredOutput) {
      outputSchemaPath = path.join(realStepDir, 'output-schema.json');
      fs.writeFileSync(
        outputSchemaPath,
        JSON.stringify(config.structuredOutput.schema, null, 2),
        { mode: 0o600 },
      );
      fs.chmodSync(outputSchemaPath, 0o600);
    }

    // Interrupt continuation: restore prior rollout JSONL into CODEX_HOME/sessions
    let resumeSessionId: string | undefined;
    const prior = resumeTracker.resumed;
    if (prior?.cli === 'codex-cli' && prior.sessionId && prior.files) {
      try {
        const count = restoreCodexRollout(codexHome, prior.files);
        if (count > 0) {
          resumeSessionId = prior.sessionId;
          effectiveThreadId = prior.sessionId;
          await resumeTracker.recordSession('codex-cli', prior.sessionId);
        }
      } catch (err) {
        console.warn(
          `[CodexCli] could not restore interrupted rollout (starting fresh): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (prior) {
      console.warn(
        `[CodexCli] step '${stepId}': interrupted run left no rollout to resume; continuing with notice only`,
      );
    }

    // A cancel or abort that arrived while we prepared had no child to kill yet.
    if (ctl.killReason || abortSignal?.aborted || runControlRegistry.wasCancelled(runId)) {
      throw abortError(`codex-cli step '${stepId}' stopped before it started`);
    }

    const args = buildCodexSpawnArgs({
      model,
      cwd,
      outputSchemaPath,
      resumeSessionId,
    });
    const env = buildCodexChildEnv({ home, codexHome, dir: realStepDir });
    const bin = process.env.CODEX_CLI_BIN || 'codex';
    const startedAt = Date.now();

    console.log('[CodexCli] spawning', {
      neuronId,
      userId,
      model,
      effort,
      cwd,
      timeoutMs,
      tools: bridge?.toolNames.length ?? 0,
      promptBytes,
      refreshedAuth: preparedAuth.refreshed,
      resuming: Boolean(resumeSessionId),
      argv: args,
    });

    child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });

    // Deliver the user prompt on stdin and close immediately.
    child.stdin.on('error', () => {
      /* EPIPE if the child exited before reading stdin */
    });
    try {
      child.stdin.end(userPrompt);
    } catch (err) {
      console.warn(`[CodexCli] could not write prompt to stdin: ${(err as Error)?.message}`);
    }

    if (child.pid) {
      installExitHooks();
      livePgids.add(child.pid);
      spawnedPgid = child.pid;
    }

    // ── Cancellation, abort, wall-clock timeout, run-record polling ────────
    unregisterCancel = runControlRegistry.registerOnCancel(runId, () =>
      requestKill('run cancelled'),
    );
    if (abortSignal) {
      if (abortSignal.aborted) {
        requestKill('run aborted');
      } else {
        onAbort = () => requestKill('run aborted');
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (!lane) wallTimer = setTimeout(() => {
      ctl.timedOut = true;
      requestKill(`wall-clock timeout after ${runTimeoutMs} ms`);
    }, runTimeoutMs);
    wallTimer?.unref?.();

    if (publisher?.getState) {
      pollTimer = setInterval(() => {
        void (async () => {
          try {
            const runState = await publisher.getState();
            const status = runState?.status;
            if (typeof status === 'string' && TERMINAL_RUN_STATUSES.has(status)) {
              requestKill(`run is terminal (${status})`);
            }
          } catch {
            /* transient Redis error must not kill a healthy child */
          }
        })();
      }, RUN_POLL_INTERVAL_MS);
      pollTimer.unref?.();
    }

    // ── Real-time stdout JSONL monitor + optional streaming ────────────────
    const streamToUser =
      (config as AnyObject).stream === true && typeof publisher?.chunk === 'function';
    publishQueue = createPublishQueue(child.stdout, (err) =>
      console.warn('[CodexCli] chunk publish failed:', err),
    );
    const queue = publishQueue;
    // A kill that already happened must not leave stdout paused.
    if (ctl.killReason) queue.release();
    const parser = createCodexJsonlParser();
    let published = '';
    const liveForbidden: string[] = [];

    const onStdoutLine = (rawLine: string): void => {
      const ev = parser.push(rawLine);
      if (!ev) return;
      if (ev.type === 'thread.started' && typeof ev.thread_id === 'string' && ev.thread_id) {
        if (!effectiveThreadId) {
          effectiveThreadId = ev.thread_id.slice(0, MAX_ID_CHARS) as string;
          void resumeTracker.recordSession('codex-cli', effectiveThreadId);
        }
        return;
      }
      if (ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') {
        if (ev.item?.text) lane?.activity();
        const forbidden = checkForbiddenCodexItem(ev.item);
        if (forbidden) {
          if (liveForbidden.length < 20 && !liveForbidden.includes(forbidden)) {
            liveForbidden.push(forbidden);
          }
          if (!ctl.forbiddenTool) {
            ctl.forbiddenTool = forbidden;
            console.error(
              `[CodexCli][security] run ${runId} step ${stepId}: forbidden Codex item '${forbidden}'; terminating child`,
            );
            requestKill(`forbidden built-in or non-bridge tool: ${forbidden}`);
          }
          return;
        }
        if (
          streamToUser &&
          ev.type === 'item.completed' &&
          (ev.item?.type === 'agent_message' || ev.item?.type === 'agentMessage') &&
          ev.item?.phase !== 'commentary' &&
          typeof ev.item?.text === 'string' &&
          ev.item.text.length > 0
        ) {
          const safeText = redactSecrets(ev.item.text, preparedAuth.secretsToRedact);
          published = appendTail(published, safeText);
          queue.push(safeText.length, () => publisher!.chunk(safeText));
        }
      }
    };

    const lines = createLineReader(onStdoutLine);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => lines.push(chunk));

    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = redactSecrets(stderrTail + chunk, preparedAuth.secretsToRedact).slice(
        -STDERR_TAIL_BYTES,
      );
    });

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child!.once('error', (err: NodeJS.ErrnoException) => {
          reject(
            new CodexCliError(
              'codex_spawn_failed',
              `failed to spawn '${bin}': ${err?.message ?? String(err)}`,
            ),
          );
        });
        child!.once('close', (code, signal) => resolve({ code, signal }));
      },
    );

    lines.end();
    await queue.done();

    // ── Outcome ────────────────────────────────────────────────────────────
    const parsed = parser.result();
    const stderrClean = stderrTail.trim();
    const allForbidden = [...new Set([...liveForbidden, ...parsed.forbiddenItems])];

    // Meter tokens spent even on failure or denial.
    if (parsed.usage.total_tokens > 0) {
      emitUsage({ usage_metadata: parsed.usage }, `codex-cli/${model}`, `${stepId}:cli`);
    }

    // Security guard wins over every other outcome: fail closed.
    if (allForbidden.length > 0 || ctl.forbiddenTool) {
      await auditForbiddenItems(publisher, stepId, allForbidden);
      throw new CodexCliError(
        'codex_tool_denied',
        `codex-cli step '${stepId}' failed closed: the CLI attempted forbidden built-in or ` +
          `non-bridge tool activity (${allForbidden.slice(0, 6).join(', ') || ctl.forbiddenTool}). ` +
          `Only '${BRIDGE_SERVER_NAME}' MCP bridge tools are permitted.`,
      );
    }

    if (ctl.timedOut) {
      throw new CodexCliError(
        'codex_timeout',
        `codex-cli step '${stepId}' exceeded ${runTimeoutMs} ms of run time ` +
          `(of a ${timeoutMs} ms budget) and was killed`,
      );
    }

    if (ctl.killReason && !parsed.turnCompleted) {
      throw abortError(`codex-cli step '${stepId}' stopped: ${ctl.killReason}`);
    }

    const turnError = parsed.turnFailedError || parsed.fatalError;
    if (turnError) {
      const safeDetail = redactSecrets(turnError, preparedAuth.secretsToRedact);
      const combined = `${safeDetail}\n${stderrClean}`;
      if (looksLikeCodexAuthError(combined)) {
        throw new CodexCliError(
          'codex_auth_required',
          `ChatGPT Codex sign-in failed and needs re-authentication (codex login --device-auth): ${safeDetail}`,
        );
      }
      if (looksLikeCodexBadModel(combined)) {
        throw new CodexCliError(
          'codex_bad_model',
          `codex refused model '${model}'${effort ? ` at effort '${effort}'` : ''}; edit the neuron. ${safeDetail}`,
        );
      }
      if (looksLikeCodexRateLimit(combined)) {
        throw new CodexCliError(
          'codex_rate_limited',
          `ChatGPT Codex subscription usage limit reached for step '${stepId}': ${safeDetail}`,
        );
      }
      throw new CodexCliError(
        'codex_error_result',
        `codex-cli step '${stepId}' failed: ${safeDetail}`,
      );
    }

    if (!parsed.turnCompleted) {
      if (looksLikeCodexAuthError(stderrClean)) {
        throw new CodexCliError(
          'codex_auth_required',
          `ChatGPT Codex sign-in failed and needs re-authentication (codex login --device-auth): ${stderrClean}`,
        );
      }
      if (looksLikeCodexBadModel(stderrClean)) {
        throw new CodexCliError(
          'codex_bad_model',
          `codex refused model '${model}'${effort ? ` at effort '${effort}'` : ''}; edit the neuron. ${stderrClean}`,
        );
      }
      if (looksLikeCodexRateLimit(stderrClean)) {
        throw new CodexCliError(
          'codex_rate_limited',
          `ChatGPT Codex subscription usage limit reached: ${stderrClean}`,
        );
      }
      throw new CodexCliError(
        'codex_failed',
        `codex exited ${exit.code ?? 'null'}${exit.signal ? ` (${exit.signal})` : ''} ` +
          `without a turn.completed event. stderr tail: ${stderrClean || '(empty)'}`,
      );
    }

    const rawText = parsed.finalAnswer ?? parsed.lastAgentMessage ?? '';
    const finalText = redactSecrets(rawText, preparedAuth.secretsToRedact);

    let output: unknown = finalText;
    if (config.structuredOutput) {
      try {
        output = JSON.parse(finalText);
      } catch (err) {
        throw new CodexCliError(
          'codex_bad_structured_output',
          `step '${stepId}' declares structuredOutput but codex returned non-JSON ` +
            `(${err instanceof Error ? err.message : String(err)}): ${finalText.slice(0, 200)}`,
        );
      }
    }

    if (
      streamToUser &&
      typeof output === 'string' &&
      output &&
      (!published || !published.trimEnd().endsWith(output.trimEnd()))
    ) {
      try {
        if (published) await publisher?.replaceOutputContent?.(output);
        else await publisher?.chunk?.(output);
      } catch (err) {
        console.warn('[CodexCli] final content reconciliation failed:', err);
      }
    }

    const cli = {
      provider: 'codex-cli',
      model,
      effort: effort ?? null,
      threadId: parsed.threadId ?? effectiveThreadId ?? null,
      mcpToolCalls: parsed.mcpToolCalls,
      durationMs: Date.now() - startedAt,
      totalCostUsdEstimate: 0,
      permissionDenials: 0,
      permissionDenialNames: [] as string[],
      usage: parsed.usage,
      exitCode: exit.code,
      queuedMs,
      refreshedAuth: preparedAuth.refreshed,
    };

    const cliBag: AnyObject = { ...(state?.data?._cli ?? {}), [stepId]: cli };
    if (state?.data && typeof state.data === 'object') state.data._cli = cliBag;

    stepCompleted = true;
    return { [stepId]: output, 'data._cli': cliBag };
  } finally {
    // Interrupt continuation: preserve rollout JSONL so a continuing run can resume.
    try {
      const interrupted =
        abortSignal?.aborted === true || /cancel|abort/i.test(ctl.killReason ?? '');
      if (!stepCompleted && interrupted && effectiveThreadId && !ctl.forbiddenTool) {
        let files: Record<string, string> = {};
        try {
          files = collectCodexRollout(codexHome, effectiveThreadId);
        } catch {
          files = {};
        }
        files = pickTranscriptFiles(files, killSnapshot);
        if (Object.keys(files).length > 0) {
          await resumeTracker.recordInterruptedCli('codex-cli', effectiveThreadId, files);
        } else {
          await resumeTracker.complete();
        }
      } else {
        await resumeTracker.complete();
      }
    } catch (err) {
      console.warn('[CodexCli] could not preserve interrupted rollout:', err);
    }

    if (wallTimer) clearTimeout(wallTimer);
    if (killTimer) clearTimeout(killTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (unregisterCancel) unregisterCancel();
    if (onAbort && abortSignal) {
      try {
        abortSignal.removeEventListener('abort', onAbort);
      } catch {
        /* ignore */
      }
    }
    if (bridge) {
      try {
        await bridge.close({ removeDir: false });
      } catch (err) {
        console.warn('[CodexCli] bridge close failed:', err);
      }
    }
    // Remove private HOME, CODEX_HOME (auth.json + config.toml + rollout), schema, and socket.
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[CodexCli] failed to remove step dir ${dir}:`, err);
    }
    try {
      fs.rmdirSync(path.dirname(dir));
    } catch {
      /* not empty (a sibling step is still running) or already gone */
    }
    if (spawnedPgid !== null) livePgids.delete(spawnedPgid);
    if (slotHeld) releaseSlot();
  }
}

// =============================================================================
// Executor-local helpers
// =============================================================================

function realDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function ensureCwd(tree: string, dir: string): string {
  // Always use an empty private placeholder directory inside `dir` so no
  // ambient AGENTS.md, .codex/config.toml, rules or skills from any shared
  // tree on the worker can ever be discovered.
  const fallback = path.join(dir, 'cwd');
  fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
  fs.chmodSync(fallback, 0o700);
  void tree;
  return fallback;
}

function buildSystemPrompt(config: NeuronStepConfig, state: AnyObject, preamble: string): string {
  const parts: string[] = [];
  if (typeof state?.systemPrefix === 'string' && state.systemPrefix) parts.push(state.systemPrefix);
  parts.push(preamble);
  if (config.systemPrompt) {
    const rendered = renderTemplate(config.systemPrompt, state);
    if (rendered) parts.push(rendered);
  }
  const instructions = state?.data?.workspaceInstructions;
  if (typeof instructions === 'string' && instructions.trim()) parts.push(instructions);
  return parts.join('\n\n');
}

function buildUserPrompt(config: NeuronStepConfig, state: AnyObject): string {
  const match = config.userPrompt?.match(/^\{\{state\.([\w.]+)\}\}$/);
  if (match) {
    const value = attachmentsAsText(getNestedProperty(state, match[1]), config, state);
    if (Array.isArray(value)) {
      return value
        .map((msg: AnyObject) => {
          const role = msg?.role || msg?._getType?.() || 'user';
          return `${role}: ${flattenContent(msg?.content)}`;
        })
        .filter((line) => line.trim().length > 2)
        .join('\n\n');
    }
  }
  return renderTemplate(config.userPrompt, state);
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: AnyObject) =>
        typeof part === 'string' ? part : part?.type === 'text' ? (part.text ?? '') : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  return content == null ? '' : String(content);
}

async function auditForbiddenItems(
  publisher: AnyObject | undefined,
  stepId: string,
  items: string[],
): Promise<void> {
  if (!publisher?.toolStart || !publisher?.toolError) return;
  for (const [index, name] of items.slice(0, 20).entries()) {
    const toolId = `tool_codex_denied_${Date.now()}_${index}`;
    try {
      await publisher.toolStart(toolId, name.slice(0, 64), 'native', {
        triggeredBy: 'neuron',
        neuronStepId: stepId,
        cli: true,
        denied: true,
      });
      await publisher.toolError(toolId, `codex-cli forbidden tool attempt: ${name}`, {
        triggeredBy: 'neuron',
        neuronStepId: stepId,
      });
    } catch (err) {
      console.warn('[CodexCli] failed to publish denial audit:', err);
    }
  }
}
