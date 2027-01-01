/**
 * Graph Execution
 *
 * Clean execution engine focused purely on graph execution.
 * No message storage, no conversation management - those are caller responsibilities.
 *
 * Features:
 * - Uses RunPublisher for unified event publishing
 * - Acquires distributed lock per user+graph
 * - Returns RunResult with clean separation of content/thinking/data
 * - Callers (Chat API, Automation API) handle their own storage
 *
 * @module functions/run
 */
import { accountTimeZone, sentTime } from '../lib/conversation/message-times';
import { loadAccountDoc } from '../lib/accounts/account-doc';
import type { Red } from '../index';
import { createRunMcpClient, resolveRunMcpScope } from '../lib/mcp/run-scope';
import { Lane, laneFor } from '../lib/run/lane';
import { RunPublisher, RunLock, createRunPublisher, publishRunError, type RunState, RunKeys, RunConfig, type SecretsIdentity } from '../lib/run';
import { endPrivateDesktopAgents, withPrivateDesktopRun } from '../lib/run/private-desktops';
import { noteContinuedRun } from '../lib/run/step-resume';
import { unanswered } from '../lib/run/unanswered';
import { runControlRegistry, waitAtMost, type CancelResult, type CancelAck } from '../lib/run/RunControlRegistry';
import { endJobsOnCancel } from '../lib/run/background-jobs';
import { adoptRunJobs, forgetRunJobs } from '../lib/tools/native/_job-store';
import { TOOL_CANCEL_GRACE_MS_DEFAULT } from '../lib/run/tool-cancel';
import { getOrCreateMeteringClient, withOrgStamp } from '../lib/run/meteringClient';
import { resolveCapabilityProfile } from '../lib/permissions/resolve';
import { normalizeProfile } from '../lib/permissions/enforce';
import { constrainProfile } from '../lib/permissions/constrain';
import type { CapabilityProfile } from '../lib/permissions/types';
import { ConnectionManager, type UserConnection, type ConnectionProvider } from '../lib/connections';
import { createMongoCheckpointer } from '../lib/graphs/MongoCheckpointer';
import { resolveRecursionLimit, isGraphRecursionError, formatRecursionLimitError } from '../lib/graphs/recursionLimit';
import { loadPrompts, promptsFor } from '../lib/config/prompts';
import { initialSystemMessage } from '../lib/utils/node-helpers';
import { forStoredRun } from '../lib/run/stored-state';
import { isPlainObject } from '../lib/nodes/universal/scopePruning';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const IORedisModule = require('ioredis');
const IORedis = IORedisModule.default || IORedisModule;

/**
 * Per-process worker identifier — used in interrupt ACK payloads so the
 * webapp endpoint can tell WHICH worker handled the cancel (useful for
 * debugging cross-worker scenarios).
 *
 * Sourced from env vars in priority order:
 *   - WORKER_NAME (set by worker startup, e.g. "worker", "worker-2")
 *   - HOSTNAME (k8s default)
 *   - falls back to "engine-${pid}"
 *
 * This is intentionally cheap to compute — no introspection of cluster
 * topology, just a stable per-process string for diagnostics.
 */
const WORKER_ID =
  process.env.WORKER_NAME ||
  process.env.HOSTNAME ||
  `engine-${process.pid}`;

export { RunPublisher, type RunState };

/**
 * Sentinel error thrown when the run's AbortController fires (external
 * interrupt via `run:interrupt:{runId}`). Distinguished from generic errors
 * via `error.name === 'RunInterruptedError'` so the outer execution wrapper
 * can call `publisher.interrupt()` instead of `publisher.fail()`.
 *
 * Carries the optional reason string supplied by the interrupter.
 */
export class RunInterruptedError extends Error {
  readonly name = 'RunInterruptedError';
  constructor(public readonly reason?: string) {
    super(reason ? `Run interrupted: ${reason}` : 'Run interrupted');
  }
}

export class RunProgressWatchdogError extends Error {
  readonly name = 'RunProgressWatchdogError';
  readonly code = 'RUN_PROGRESS_STALE';

  constructor(
    public readonly runId: string,
    public readonly lastProgressAt: string | undefined,
    public readonly idleMs: number,
  ) {
    super(
      lastProgressAt
        ? `Run ${runId} made no progress for ${idleMs}ms (lastProgressAt=${lastProgressAt})`
        : `Run ${runId} has no progress heartbeat`,
    );
  }
}

export class RunConfigTimeoutError extends Error {
  readonly name = 'RunConfigTimeoutError';
  readonly code = 'RUN_CONFIG_TIMEOUT';

  constructor(
    public readonly runId: string,
    public readonly timeoutMs: number,
  ) {
    super(
      `Run ${runId} exceeded configured timeout of ${timeoutMs}ms. You can adjust it by setting graph.config.timeout (capped by ENGINE_MAX_RUN_TIMEOUT_S) or the ENGINE_DEFAULT_RUN_TIMEOUT_S environment variable.`,
    );
  }
}

/** Type guard for the abort sentinel — used by universalNode + execution wrappers. */
export function isRunInterruptedError(err: unknown): err is RunInterruptedError {
  return (
    err instanceof RunInterruptedError ||
    (err instanceof Error && err.name === 'RunInterruptedError') ||
    (typeof err === 'object' && err !== null && (err as any).name === 'RunInterruptedError')
  );
}

/**
 * Connection fetcher callbacks for runtime credential access
 */
export interface ConnectionFetcher {
  fetchConnection: (connectionId: string) => Promise<{
    connection: UserConnection;
    provider: ConnectionProvider;
  } | null>;
  fetchDefaultConnection: (providerId: string) => Promise<{
    connection: UserConnection;
    provider: ConnectionProvider;
  } | null>;
  refreshConnection?: (connectionId: string) => Promise<UserConnection | null>;
}

export interface RunOptions {
  userId: string;
  /**
   * Run-as-caller delegation (docs/RUN-AS-CALLER-DELEGATION-SPEC.md). When set,
   * user OAuth CONNECTIONS resolve against THIS user (the triggering caller)
   * instead of `userId` (the owner) — so a service-owned graph can act on each
   * caller's own accounts. Secrets, LLM/compute and metering stay on `userId`
   * (owner). Absent ⇒ owner-resolved (today's behaviour). Unspoofable (set
   * server-side from the caller's verified auth); resolution is fail-closed (a
   * missing caller connection never falls back to the owner's).
   */
  connectionIdentityUserId?: string;
  /**
   * Org connection mode (Step 3 of the org ownership program). When set
   * server side, the run resolves connections and MCP registrations for
   * this org only: the worker builds the connection fetcher with the org
   * subject and passes the org principal ('org:' plus this id) as the
   * run's connection subject, so the ConnectionManager gate and the MCP
   * run scope key on the org. Never a caller supplied field; Step 5's
   * dispatch sets it from the automation's execution mode.
   */
  connectionOrgId?: string;
  /**
   * Org secret mode (Step 4 of the org ownership program). When set server
   * side, the run's secrets resolve from the org's buckets only: the org
   * owned automation's bucket, then the org bucket, then nothing, failing
   * closed on missing names. Set by the worker's job translation from the
   * job's secretsOrgId after the identity standing gates pass; never a
   * caller supplied field, and never combined with a caller delegation.
   */
  secretsOrgId?: string;
  /**
   * Step 5: the org identity this run acts as, named by the org owned
   * automation's runsAsIdentityId. Server set only: stamped by dispatch
   * from the automation document, never accepted from a caller, a
   * trigger payload, or graph input.
   */
  runsAsIdentityId?: string;
  /**
   * The server resolved org stamp for this run's metering (Step 3,
   * carrying the Step 0 fields). Resolved by the worker from server
   * side records only, never copied from a job or request field. When
   * present, the metering bundle attaches it to every usage event the
   * run emits; when absent, events keep the exact old shape.
   */
  orgStamp?: import('../lib/run/meteringClient').RunOrgStamp;
  /**
   * Which identity a DELEGATED run resolves `secretRefs` against
   * (docs/RUN-AS-CALLER-DELEGATION-SPEC.md §4). Only meaningful together with
   * `connectionIdentityUserId`; ignored on an undelegated run, which always
   * resolves as `userId`.
   *
   *   'caller' (default) — today's behaviour: secrets come from the CALLER's
   *     own scope, fail-closed (`SecretsDelegationError`). Right for a user's
   *     personal credentials.
   *   'owner' — secrets resolve against the automation OWNER, exactly as an
   *     undelegated run does. For a platform BOT lending its OWN credentials
   *     (a board API token, the executor's SSH key) to work it performs on a
   *     tenant's behalf: the tenant's connections, environments and
   *     workspaces still resolve as the caller, only the bot's secrets do not.
   *
   * Set from `automation.secretsIdentity` by the hub's trigger route and
   * carried on the BullMQ job; never a run-time parameter.
   */
  secretsIdentity?: SecretsIdentity;
  graphId?: string;
  /** For chat only. null disables the account's default fallback. */
  fallbackGraphId?: string | null;
  conversationId?: string;
  threadId?: string;
  runId?: string;
  /**
   * AutomationRun.runId for durable progress-heartbeat mirroring. When set,
   * RunPublisher mirrors lastProgressAt into the automationruns collection
   * while keeping Redis as the hot liveness source.
   */
  automationRunId?: string;
  /**
   * Automation concurrency slot this run occupies. Set by the trigger path
   * (webhook receiver / cron scheduler) AFTER it atomically claimed a slot via
   * `tryAcquireAutomationSlot`. Threaded to RunPublisher so the slot heartbeats
   * while the run makes progress and is released on terminal. Absent for
   * non-automation runs.
   */
  concurrencySlot?: { automationId: string; triggerId?: string };
  /**
   * Pre-allocated id for the assistant message this run will produce on the
   * conversation. Threaded through to RunPublisher.init so dispatch responses
   * and downstream SSE events share the same messageId.
   */
  messageId?: string;
  /** A server-side limit on this conversation. */
  elementsMode?: 'chat' | 'canvas' | 'off';
  innerWidth?: number;
  stream?: boolean;
  source?: {
    device?: 'phone' | 'speaker' | 'web';
    application?: string;
  };
  connectionFetcher?: ConnectionFetcher;
  /**
   * Resume from a previous run that was interrupted (or any prior run with a
   * checkpoint). Reads channel_values from MongoCheckpointer keyed on the
   * prior run's thread_id and merges them onto `state.previousRun` of the
   * NEW run's initial state. Templates can read prior fields via
   * `{{state.previousRun.someField}}`.
   *
   * The new run uses its OWN runId/thread_id — checkpoints aren't shared,
   * just replayed once at startup.
   */
  resumeFromRunId?: string;
  /**
   * Opt-in bounded wait (ms) for a busy conversation run lock.
   * Used by the steer-dispatch handoff path, which may arrive while the
   * previous run's lock release is still propagating (interrupt ACK → run
   * finalize → release). Default 0 = fail fast with `lock-busy`. Callers
   * must bound this inside the steer time budget — never set globally.
   */
  lockWaitMs?: number;
  /**
   * The caller re-queues this run when the conversation lock is busy (the
   * worker's chat lock-contention retry). A busy lock then throws WITHOUT
   * publishing a terminal run error: the run is not over, and a stream
   * subscriber would otherwise see a failed turn seconds before the retry
   * succeeds. The caller's last attempt omits this, so a run that never gets
   * the lock still ends with a published error.
   */
  lockBusyRetry?: boolean;
  /**
   * ENGINE-INTERNAL. A capability profile to enforce on this run instead of
   * the one its graph declares; the graph's own profile (when it declares one)
   * stays the CEILING — a grant the declared profile does not cover is
   * dropped. Set by in-process engine callers that derived it from a parent
   * run's grants (`workspace_task`, and `invoke_graph` for a parent that
   * itself runs under an override). No API accepts it.
   *
   * The override follows the run into every graph it reaches: `invoke_graph`
   * child runs get the parent's profile as their own override, and a subgraph
   * step or graph tool that declares its own profile is narrowed to it rather
   * than widening past it.
   */
  capabilityProfileOverride?: CapabilityProfile;
}

export interface RunResult {
  runId: string;
  graphId: string;
  graphName: string;
  status: 'completed' | 'error' | 'interrupted';
  content: string;
  thinking: string;
  data: Record<string, unknown>;
  error?: string;
  /**
   * Set when this run was halted by an external interrupt (see
   * `RunOptions.resumeFromRunId` to replay state into a successor run).
   * The optional reason is whatever the interrupter passed to publishRunInterrupt().
   */
  interruptedReason?: string;
  metadata: {
    startedAt: number;
    completedAt: number;
    duration: number;
    nodesExecuted: number;
    executionPath: string[];
    model?: string;
    tokens?: {
      input?: number;
      output?: number;
      total?: number;
    };
  };
  graphTrace: {
    executionPath: string[];
    nodeProgress: Record<string, {
      status: string;
      nodeName: string;
      nodeType: string;
      startedAt?: number;
      completedAt?: number;
      error?: string;
    }>;
    startTime?: number;
    endTime?: number;
  };
  tools: unknown[];
}

export interface StreamingRunResult {
  runId: string;
  publisher: RunPublisher;
  completion: Promise<RunResult>;
}

// =============================================================================
// Configuration
// =============================================================================

const DEFAULT_RUN_PROGRESS_IDLE_TIMEOUT_MS = RunConfig.RUN_PROGRESS_STALE_MS;
const DEFAULT_RUN_PROGRESS_WATCHDOG_INTERVAL_MS = 30 * 1000;
// Wall-clock run timeout is governed by getRunConfigTimeoutMs():
// - Graphs without timeout default to 24h (DEFAULT_RUN_TIMEOUT_S / ENGINE_DEFAULT_RUN_TIMEOUT_S).
// - Explicit timeout: 0 or "unlimited" is treated as "no graph limit" and receives the platform ceiling (7 days).
// - Explicit positive timeouts are honoured, capped at the platform ceiling (DEFAULT_MAX_RUN_TIMEOUT_S / ENGINE_MAX_RUN_TIMEOUT_S).
// In parallel, the progress-idle watchdog (DEFAULT_RUN_PROGRESS_IDLE_TIMEOUT_MS, 30 min of NO progress)
// protects ordinary graphs. Lanes have a separate activity clock and no wall timer.

function generateRunId(): string {
  return `run_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

async function loadUserSettings(userId: string, callerId?: string) {
  const defaults = {
    accountTier: 4,
    defaultNeuronId: 'zTijXiWPXbtQ',
    defaultWorkerNeuronId: '9cBDomqQIsZ7',
    defaultGraphId: undefined as string | undefined,
    timeZone: undefined as string | undefined,
  };
  try {
    const user = await loadAccountDoc(userId);
    const person = callerId && callerId !== userId ? await loadAccountDoc(callerId).catch(() => null) : user;
    defaults.timeZone = accountTimeZone(person);
    if (user) {
      return {
        timeZone: defaults.timeZone,
        accountTier: user.accountLevel ?? defaults.accountTier,
        defaultNeuronId: user.defaultNeuronId || defaults.defaultNeuronId,
        defaultWorkerNeuronId: user.defaultWorkerNeuronId || defaults.defaultWorkerNeuronId,
        defaultGraphId: user.defaultGraphId || defaults.defaultGraphId,
      };
    }
    console.warn(`[run] User ${userId} not found, using defaults`);
    return defaults;
  } catch (error) {
    console.error('[run] Error loading user settings:', error);
    return defaults;
  }
}

/** A fallback is a single, independently access-checked lookup. */
export async function loadGraph(
  red: Pick<Red, 'graphRegistry'>, graphId: string, userId: string,
  { fallbackGraphId }: { fallbackGraphId?: string | null } = {},
): Promise<{
  compiledGraph: any;
  graphId: string;
  graphName: string;
}> {
  try {
    const compiledGraph = await red.graphRegistry.getGraph(graphId, userId);
    return {
      compiledGraph,
      graphId,
      graphName: compiledGraph.config?.name || graphId,
    };
  } catch (error: any) {
    const isRecoverable =
      error.name === 'GraphAccessDeniedError' ||
      error.name === 'GraphNotFoundError';
    if (isRecoverable && fallbackGraphId && graphId !== fallbackGraphId) {
      console.warn(`[run] Graph ${graphId} not accessible, using configured fallback ${fallbackGraphId}`);
      return loadGraph(red, fallbackGraphId, userId);
    }
    throw new Error(`Failed to load graph '${graphId}': ${error.message}`);
  }
}

/**
 * A finished text as a few pieces. Every published piece is a round trip: sent
 * letter by letter, the 8,000 letter report of an agent held its run open for
 * two and a half minutes. Splits between code points, never inside an emoji.
 */
function inPieces(text: string): string[] {
  return text.match(/[\s\S]{1,200}/gu) ?? [];
}

function extractThinkingFromContent(content: string): { thinking: string; cleanedContent: string } {
  const thinkingRegex = /<think>([\s\S]*?)<\/think>/gi;
  let thinking = '';
  let cleanedContent = content;
  let match;
  while ((match = thinkingRegex.exec(content)) !== null) {
    thinking += match[1].trim() + '\n';
  }
  cleanedContent = content.replace(thinkingRegex, '').trim();
  return { thinking: thinking.trim(), cleanedContent };
}

/**
 * Detect a node failure that reached graph END without being consumed.
 *
 * When a step fails, universalNode records `data.error` and routes toward
 * `error_handler` — but graphs without that node (or with a static join edge
 * that outruns the routing hint) discard it, and the run used to complete
 * "successfully" with empty output (2026-08-10: Become run camxw4 completed
 * empty after its ssh_shell step died on a keepalive timeout).
 *
 * The failure is UNCONSUMED when the error is set AND the run produced no
 * user-visible output — no streamed/aggregated content AND no `data.response`
 * (the canonical field tool-responder graphs set after delivering a reply).
 * A graph that recovered and answered keeps its `completed` status; the error
 * still travels in the output data for observability.
 */
function unconsumedNodeError(
  data: Record<string, unknown> | undefined,
  content: string,
): string | null {
  const err = data?.error;
  if (typeof err !== 'string' || err.length === 0) return null;
  if (content && content.trim().length > 0) return null;
  const response = data?.response;
  if (typeof response === 'string' && response.trim().length > 0) return null;
  if (response && typeof response === 'object') return null;
  return err;
}

// =============================================================================
// Resume helper — load checkpointed state from a prior run
// =============================================================================

/**
 * Snapshot of a prior run's terminal state, materialised from MongoCheckpointer
 * and surfaced on the new run as `state.previousRun` (and `state.data.previousRun`).
 *
 * Templates can dereference any field the prior graph wrote to its state root:
 * e.g. `{{state.previousRun.state.systemPrompt}}` or
 * `{{state.previousRun.state.data.executionPlan}}`.
 */
export interface PreviousRunSnapshot {
  /** Source run identifier */
  runId: string;
  /** When the source run was interrupted (or last checkpointed) */
  interruptedAt: number;
  /** Optional reason captured from the interrupt event */
  reason?: string;
  /**
   * The new triggering input — what caused this resume to fire. Useful for
   * graphs that need to know "the user said this NEW thing while the prior
   * run was processing X".
   */
  newTrigger?: Record<string, unknown>;
  /**
   * Full channel_values from the prior LangGraph checkpoint. Shape mirrors
   * whatever the prior graph wrote: top-level fields like `data`, `messages`,
   * etc., plus any custom state-root fields. Service objects (memory,
   * neuronRegistry, mcpClient, runPublisher, _abortController) are stripped.
   */
  state: Record<string, unknown>;
}

// redToken process-singleton metering bundle lives in ../lib/run/meteringClient
// so surfaces outside the run hot-path (e.g. EnvironmentManager) can reach it
// via getProcessMeteringClient() without importing this module.

/**
 * List of state keys that hold service objects / closures and must NOT be
 * carried into a resumed run. They're rebuilt fresh from the new Red instance
 * by buildInitialState().
 */
const NON_SERIALIZABLE_STATE_KEYS = new Set([
  'memory',
  'neuronRegistry',
  '_graphRegistry',
  'mcpClient',
  'connectionManager',
  'runPublisher',
  '_abortController',
  'systemPrefix',
]);

function stripNonSerializable(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (NON_SERIALIZABLE_STATE_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function readPositiveMs(raw: unknown, fallback: number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isFinite(value) && value > 0) return value;
  return fallback;
}

function isLane(compiledGraph: any): boolean {
  return (compiledGraph?.config?.config?.lane ?? compiledGraph?.config?.lane) === true;
}

function getRunProgressIdleTimeoutMs(compiledGraph: any): number {
  if (isLane(compiledGraph)) return promptsFor({ graphConfig: compiledGraph.config?.config }).lane.idleMs;
  // Same nesting issue as getRunConfigTimeoutMs — read both nested
  // (`config.config.X`) and legacy top-level positions.
  return readPositiveMs(
    compiledGraph?.config?.config?.progressIdleTimeoutMs
      ?? compiledGraph?.config?.config?.runProgressIdleTimeoutMs
      ?? compiledGraph?.config?.progressIdleTimeoutMs
      ?? compiledGraph?.config?.runProgressIdleTimeoutMs
      ?? process.env.RUN_PROGRESS_IDLE_TIMEOUT_MS,
    DEFAULT_RUN_PROGRESS_IDLE_TIMEOUT_MS,
  );
}

function getRunProgressWatchdogIntervalMs(idleTimeoutMs: number): number {
  return Math.min(
    readPositiveMs(process.env.RUN_PROGRESS_WATCHDOG_INTERVAL_MS, DEFAULT_RUN_PROGRESS_WATCHDOG_INTERVAL_MS),
    Math.max(1000, Math.floor(idleTimeoutMs / 4)),
  );
}

export const DEFAULT_MAX_RUN_TIMEOUT_S = 604800; // 7 days ceiling (was 24 h; raised 2026-10-13 for multi-hour runs)
export const DEFAULT_RUN_TIMEOUT_S = 86400; // 24 hours default for unset timeout (was 12 h)

export function getMaxRunTimeoutSeconds(): number {
  return readPositiveMs(
    process.env.ENGINE_MAX_RUN_TIMEOUT_S ? Number(process.env.ENGINE_MAX_RUN_TIMEOUT_S) * 1000 : undefined,
    DEFAULT_MAX_RUN_TIMEOUT_S * 1000,
  ) / 1000;
}

export function getDefaultRunTimeoutSeconds(): number {
  return readPositiveMs(
    process.env.ENGINE_DEFAULT_RUN_TIMEOUT_S ? Number(process.env.ENGINE_DEFAULT_RUN_TIMEOUT_S) * 1000 : undefined,
    DEFAULT_RUN_TIMEOUT_S * 1000,
  ) / 1000;
}

export function getRunConfigTimeoutMs(compiledGraph: any): number {
  // `compiledGraph.config` is the whole GraphConfig; per-graph timeout lives
  // on its nested `config: GraphGlobalConfig` block. Read the nested path,
  // falling back to legacy top-level position for forward-compat.
  //
  // Decided semantics:
  // - unset: default 24h (ENGINE_DEFAULT_RUN_TIMEOUT_S, default 86400s), capped at ceiling.
  // - explicit 0 / "unlimited": treated as "no graph limit", so it receives the platform ceiling.
  // - Only an explicit lane opts out of both default and ceiling.
  // - explicit positive: honoured, capped at the platform ceiling (ENGINE_MAX_RUN_TIMEOUT_S, default 604800s / 7 days).
  // - RUN_CONFIG_TIMEOUT_MS env var: if set and positive, honoured (when graph timeout is unset), capped at ceiling.
  if (isLane(compiledGraph)) return 0;
  const maxTimeoutMs = getMaxRunTimeoutSeconds() * 1000;
  const configuredSeconds =
    compiledGraph?.config?.config?.timeout ?? compiledGraph?.config?.timeout;
  if (typeof configuredSeconds === 'string' && /^(unlimited|none|infinity)$/i.test(configuredSeconds.trim())) {
    return maxTimeoutMs;
  }
  if (configuredSeconds !== undefined && configuredSeconds !== null) {
    const seconds = typeof configuredSeconds === 'number' ? configuredSeconds : Number(configuredSeconds);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, maxTimeoutMs);
    }
    if (seconds === 0) {
      return maxTimeoutMs; // Explicit 0 -> treated as "no graph limit" -> platform ceiling
    }
  }
  const envTimeoutMs = readPositiveMs(process.env.RUN_CONFIG_TIMEOUT_MS, 0);
  if (envTimeoutMs > 0) {
    return Math.min(envTimeoutMs, maxTimeoutMs);
  }
  const defaultTimeoutMs = getDefaultRunTimeoutSeconds() * 1000;
  return Math.min(defaultTimeoutMs, maxTimeoutMs);
}

async function getLastProgressAt(publisher: RunPublisher): Promise<string | undefined> {
  try {
    const state = await publisher.getState();
    return state?.lastProgressAt || publisher.getCachedState()?.lastProgressAt;
  } catch {
    return publisher.getCachedState()?.lastProgressAt;
  }
}

function abortRunForTerminalError(runId: string, abortController: AbortController, message: string): void {
  try {
    const ctx = runControlRegistry.get(runId);
    ctx?.controller.abort({ reason: message });
  } catch { /* ignore */ }
  try { abortController.abort({ reason: message } as any); } catch {
    try { abortController.abort(); } catch { /* ignore */ }
  }
}

function startRunProgressWatchdog(args: {
  runId: string;
  publisher: RunPublisher;
  abortController: AbortController;
  idleTimeoutMs: number;
  intervalMs?: number;
  /** Called right before the watchdog aborts the run for its own terminal error. */
  onTerminal?: () => void;
}): { promise: Promise<never>; stop: () => void } {
  const intervalMs = () => {
    if (args.intervalMs !== undefined) return args.intervalMs;
    const policy = laneFor(args.runId)?.policy;
    // A step can shorten the clock when it begins. Keep the old heartbeat ceiling.
    return policy ? Math.min(30_000, policy.idleMs, policy.graceMs) : getRunProgressWatchdogIntervalMs(args.idleTimeoutMs);
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const promise = new Promise<never>((_resolve, reject) => {
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(check, intervalMs());
      timer.unref?.();
    };

    const check = async () => {
      if (stopped) return;
      const lane = laneFor(args.runId);
      if (lane) void args.publisher.refreshProgress?.().catch(() => {});
      const lastProgressAt = lane ? new Date(lane.lastActivity).toISOString() : await getLastProgressAt(args.publisher);
      // stop() may have been called while the state read was in flight
      // (run settled / interrupted) — don't abort a run we no longer own.
      if (stopped) return;
      const lastProgressMs = lastProgressAt ? Date.parse(lastProgressAt) : NaN;
      const stale = lane ? lane.expired() :
        !Number.isFinite(lastProgressMs)
        || Date.now() - lastProgressMs >= args.idleTimeoutMs;
      if (stale) {
        const error = new RunProgressWatchdogError(args.runId, lastProgressAt, args.idleTimeoutMs);
        args.onTerminal?.();
        abortRunForTerminalError(args.runId, args.abortController, error.message);
        stop();
        reject(error);
        return;
      }
      schedule();
    };

    schedule();
  });

  return { promise, stop };
}

function startRunConfigTimeout(args: {
  runId: string;
  abortController: AbortController;
  configTimeoutMs: number;
  /** Called right before the timeout aborts the run for its own terminal error. */
  onTerminal?: () => void;
}): { promise: Promise<never>; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (stopped) return;
      const error = new RunConfigTimeoutError(args.runId, args.configTimeoutMs);
      args.onTerminal?.();
      abortRunForTerminalError(args.runId, args.abortController, error.message);
      stop();
      reject(error);
    }, args.configTimeoutMs);
    timer.unref?.();
  });

  return { promise, stop };
}

/**
 * Normalise an AbortSignal reason into the interrupter's reason string.
 * The registry aborts with `{ reason }`; other callers may abort with a bare
 * string. Mirrors the extraction executeStreaming does between events.
 */
function extractAbortReason(reasonRaw: unknown): string | undefined {
  if (typeof reasonRaw === 'string') return reasonRaw;
  if (reasonRaw && typeof (reasonRaw as { reason?: unknown }).reason === 'string') {
    return (reasonRaw as { reason: string }).reason;
  }
  return undefined;
}

/**
 * Race the run's AbortSignal. Rejects with RunInterruptedError as soon as the
 * signal fires (or immediately if it already has), unless `isSuppressed()`
 * says the abort was self-inflicted by the watchdog's own timeout paths — in
 * that case the watchdog's own error wins the race and this never settles.
 *
 * `stop()` detaches the listener so a settled run leaks nothing.
 */
function startRunAbortWatch(args: {
  signal: AbortSignal;
  isSuppressed?: () => boolean;
}): { promise: Promise<never>; stop: () => void } {
  let onAbort: (() => void) | null = null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (onAbort) {
      args.signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  };

  const promise = new Promise<never>((_resolve, reject) => {
    const fire = () => {
      if (stopped || args.isSuppressed?.()) {
        stop();
        return;
      }
      stop();
      reject(new RunInterruptedError(extractAbortReason(args.signal.reason)));
    };
    if (args.signal.aborted) {
      fire();
      return;
    }
    onAbort = fire;
    args.signal.addEventListener('abort', onAbort, { once: true });
  });

  return { promise, stop };
}

const SETTLED_RUN_STATUSES: ReadonlySet<string> = new Set(['completed', 'error', 'interrupted']);

/**
 * True once this process has already published a terminal verdict for the
 * run. `RunPublisher.complete/fail/interrupt` flip `state.status`
 * synchronously before their first await, so checking the cached state is a
 * race-free first-writer-wins guard between the watchdog's early settle and a
 * graph step that ignored the abort and finishes (or throws) later.
 */
function isRunSettled(publisher: RunPublisher): boolean {
  const status = publisher.getCachedState?.()?.status;
  return typeof status === 'string' && SETTLED_RUN_STATUSES.has(status);
}

/**
 * The run ends by itself, so what it still has running it left on purpose: a
 * later run does not take that over. One that was steered is continued. Sent on
 * the connection that then says "completed", so nobody can be faster; not awaited.
 */
function leaveJobs(publisher: RunPublisher): void {
  if (runControlRegistry.isGracefulStopRequested(publisher.id)) return;
  forgetRunJobs(publisher.id, (publisher as any).redis).catch((err: unknown) =>
    console.warn(`[run] Could not let go of the jobs of ${publisher.id}:`, err instanceof Error ? err.message : err));
}

/**
 * Settle an interrupted run from the watchdog when the graph step in flight
 * ignores the abort. Publishes the same terminal `run_interrupted` verdict
 * and returns the same `interrupted` RunResult shape that executeStreaming /
 * executeNonStreaming produce for a cooperative interrupt.
 */
async function interruptRunFromWatchdog(
  publisher: RunPublisher,
  error: RunInterruptedError,
): Promise<RunResult> {
  const reason = await terminalMessage(publisher, error.reason);
  if (!isRunSettled(publisher)) {
    try {
      await waitAtMost(publisher.interrupt(reason), 1_000);
    } catch (publishErr) {
      console.error('[run:watchdog] publisher.interrupt() failed:', publishErr);
    }
  }
  const state = publisher.getCachedState();
  return {
    runId: publisher.id,
    graphId: state?.graphId || '',
    graphName: state?.graphName || '',
    status: 'interrupted',
    content: state?.output?.content || '',
    thinking: state?.output?.thinking || '',
    data: {},
    interruptedReason: reason,
    metadata: {
      startedAt: state?.startedAt || Date.now(),
      completedAt: Date.now(),
      duration: state?.startedAt ? Date.now() - state.startedAt : 0,
      nodesExecuted: state?.graph.nodesExecuted || 0,
      executionPath: state?.graph.executionPath || [],
    },
    graphTrace: {
      executionPath: state?.graph.executionPath || [],
      nodeProgress: Object.fromEntries(
        Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
          nodeId,
          { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
        ])
      ),
      startTime: state?.startedAt,
      endTime: Date.now(),
    },
    tools: state?.tools || [],
  };
}

async function failRunFromWatchdog(
  publisher: RunPublisher,
  error: RunProgressWatchdogError | RunConfigTimeoutError,
): Promise<RunResult> {
  const stack = error.stack;
  const message = await terminalMessage(publisher, error.message);
  try {
    if (!isRunSettled(publisher)) await publisher.fail(message, stack);
  } catch (publishErr) {
    console.error('[run:watchdog] publisher.fail() failed:', publishErr);
    try {
      await publishRunError(
        (publisher as any).redis,
        publisher.id,
        message,
        { errorStack: stack, userId: publisher.user },
      );
    } catch { /* give up — we tried */ }
  }
  const state = await publisher.getState();
  return {
    runId: publisher.id,
    graphId: state?.graphId || '',
    graphName: state?.graphName || '',
    status: 'error',
    content: '',
    thinking: '',
    data: {},
    error: message,
    metadata: {
      startedAt: state?.startedAt || Date.now(),
      completedAt: Date.now(),
      duration: state?.startedAt ? Date.now() - state.startedAt : 0,
      nodesExecuted: state?.graph.nodesExecuted || 0,
      executionPath: state?.graph.executionPath || [],
    },
    graphTrace: {
      executionPath: state?.graph.executionPath || [],
      nodeProgress: Object.fromEntries(
        Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
          nodeId,
          { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
        ])
      ),
      startTime: state?.startedAt,
      endTime: Date.now(),
    },
    tools: state?.tools || [],
  };
}

/** Said when a lane answers before its rescue has finished. One sentence. */
const RESCUE_PENDING = 'Unsaved work in the workspace is being checked; the result will be added to this run.';

/**
 * A lane's terminal message never waits for its rescue: whatever has already
 * been saved is reported, a pending rescue says so, and `settleLane` records
 * the result on the run once it is known. Without a lane the message is
 * returned unchanged (an absent reason stays absent).
 */
async function terminalMessage(publisher: RunPublisher, message: string, ended?: 'normally'): Promise<string>;
async function terminalMessage(publisher: RunPublisher, message?: string): Promise<string | undefined>;
async function terminalMessage(publisher: RunPublisher, message?: string, ended?: 'normally'): Promise<string | undefined> {
  const lane = laneFor(publisher.id);
  if (!lane) return message;
  // A lane that ended normally is never rescued, so nothing is pending.
  const extra = lane.settled || ended ? lane.reports : [RESCUE_PENDING];
  return extra.length ? [message, ...extra].filter(Boolean).join('\n\n') : message;
}

/** Finish a lane's releases after the run answered and keep any rescue result on the run. */
async function settleLane(lane: Lane, publisher: RunPublisher): Promise<void> {
  try {
    await lane.finish();
    if (lane.rescue.length) await publisher.recordRescue(lane.rescue, lane.reports);
  } catch (err) {
    console.warn(`[run] ${publisher.id}: could not record the lane rescue:`, err);
  }
}

async function executeWithRunProgressWatchdog(
  operation: () => Promise<RunResult>,
  args: {
    runId: string;
    publisher: RunPublisher;
    abortController: AbortController;
    idleTimeoutMs: number;
    configTimeoutMs: number;
  },
): Promise<RunResult> {
  console.log(`[run] ${args.runId} effective configTimeoutMs: ${args.configTimeoutMs}, idleTimeoutMs: ${args.idleTimeoutMs}`);
  // The watchdog's own timeout paths abort the run controller before
  // rejecting with their terminal error. Flag that so the abort watch below
  // doesn't mistake a self-inflicted abort for an external interrupt.
  let terminalAbortInFlight = false;
  const onTerminal = () => { terminalAbortInFlight = true; };
  const progressWatchdog = startRunProgressWatchdog({ ...args, onTerminal });
  // Only the explicit lane policy returns zero.
  const configTimeout = args.configTimeoutMs > 0 ? startRunConfigTimeout({ ...args, onTerminal }) : null;
  // Race the run's AbortSignal too. A graph step that ignores the abort would
  // otherwise keep the run (and its lock renewal) alive until it finished on
  // its own; this settles the run as `interrupted` promptly so the caller's
  // cleanup (lock release, registry unregister) runs through the normal path.
  const abortWatch = startRunAbortWatch({
    signal: args.abortController.signal,
    isSuppressed: () => terminalAbortInFlight,
  });
  try {
    const racers: Promise<RunResult>[] = [operation(), progressWatchdog.promise, abortWatch.promise];
    if (configTimeout) racers.push(configTimeout.promise);
    return await Promise.race(racers);
  } catch (err) {
    if (err instanceof RunProgressWatchdogError || err instanceof RunConfigTimeoutError) {
      return failRunFromWatchdog(args.publisher, err);
    }
    if (err instanceof RunInterruptedError) {
      console.warn(`[run] ${args.runId} interrupted while a step was still executing — settling without waiting for it`);
      return interruptRunFromWatchdog(args.publisher, err);
    }
    throw err;
  } finally {
    progressWatchdog.stop();
    configTimeout?.stop();
    abortWatch.stop();
  }
}

/**
 * Load the most-recent checkpoint for a prior run and assemble a
 * PreviousRunSnapshot suitable for embedding on the new run's initial state.
 *
 * Returns null when no checkpoint exists (prior run never reached its first
 * `on_chain_end`) or when MongoCheckpointer fails — the new run still starts,
 * just without prior context.
 *
 * @param prevRunId - Source run to replay (used as both thread_id and conversation_id fallback)
 * @param conversationId - New run's conversation (also used as conversation_id for checkpoint lookup when matching)
 * @param newTrigger - The new triggering input (just for metadata on the snapshot)
 * @param reason - Optional reason from the interrupt event
 */
async function loadPreviousRunSnapshot(
  prevRunId: string,
  conversationId: string | undefined,
  newTrigger: Record<string, unknown> | undefined,
  reason?: string,
): Promise<PreviousRunSnapshot | null> {
  newTrigger = forStoredRun(newTrigger);
  try {
    const checkpointer = createMongoCheckpointer();
    // First try: lookup with the new conversation_id. If MongoCheckpointer
    // was using a composite key and the new run is in the same conversation,
    // the prior thread_id alone is enough.
    let tuple = conversationId
      ? await checkpointer.getTuple({
          configurable: { conversation_id: conversationId, thread_id: prevRunId },
        })
      : null;
    // Fallback: legacy callers that flat-stored conversation_id == thread_id.
    if (!tuple) {
      tuple = await checkpointer.getTuple({
        configurable: { conversation_id: prevRunId, thread_id: prevRunId },
      });
    }
    if (!tuple) {
      // Still surface WHICH run this continues: neuron steps continue from
      // their own per-step records (lib/run/step-resume.ts), which do not
      // depend on a graph checkpoint (an interrupt mid-first-node has none).
      console.warn(`[run] resumeFromRunId=${prevRunId} requested but no checkpoint found; continuing with step records only`);
      return { runId: prevRunId, interruptedAt: Date.now(), reason, newTrigger, state: {} };
    }
    const channelValues = (tuple.checkpoint?.channel_values as Record<string, unknown>) || {};
    const stripped = stripNonSerializable(channelValues);
    // Keep the predecessor's identity, but don't nest a full checkpoint for
    // every steer. The step transcript carries the work across the whole chain.
    const data = stripped.data;
    if (isPlainObject(data) && isPlainObject(data.previousRun) && typeof data.previousRun.runId === 'string') {
      stripped.data = { ...data, previousRun: { runId: data.previousRun.runId } };
    }
    return {
      runId: prevRunId,
      interruptedAt: Date.now(),
      reason,
      newTrigger,
      state: forStoredRun(stripped),
    };
  } catch (err) {
    console.warn(`[run] loadPreviousRunSnapshot(${prevRunId}) failed:`, err);
    return null;
  }
}

// =============================================================================
// Initial State Builder
// =============================================================================

/**
 * Extracts a prompt message or task from diverse input formats.
 * Supports explicit message, task, content, or RedBoard dispatch payloads
 * (title, body, acceptance criteria, comments).
 */
export function extractTaskOrMessage(input: Record<string, unknown>): string {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.message === 'string' && input.message.trim()) return input.message.trim();
  if (typeof input.task === 'string' && input.task.trim()) return input.task.trim();
  if (typeof input.content === 'string' && input.content.trim()) return input.content.trim();
  if (input.source === 'redboard' || (input.cardId && (input.title || input.body))) {
    const parts: string[] = [];
    if (input.title) parts.push(`# ${input.title}`);
    if (input.body) parts.push(String(input.body));
    if (Array.isArray(input.acceptance) && input.acceptance.length > 0) {
      parts.push('\n## Acceptance Criteria:');
      for (const item of input.acceptance as any[]) {
        parts.push(`- [${item.done ? 'x' : ' '}] (${item.id || ''}) ${item.text || ''}`);
      }
    }
    if (Array.isArray(input.comments) && input.comments.length > 0) {
      parts.push('\n## Card Discussion:');
      for (const c of input.comments as any[]) {
        parts.push(`**${c.author || 'User'}**: ${c.body}`);
      }
    }
    return parts.join('\n\n');
  }
  return '';
}

/**
 * Sanitizes caller-supplied messages to prevent system prompt injection.
 * Only 'user' and 'assistant' roles are permitted; 'system' messages are stripped.
 */
export function sanitizeInputMessages(
  messages: unknown,
  fallbackMessage?: string,
  messageTimestamp?: unknown,
): Array<{ role: 'user' | 'assistant'; content: string; sentAtMs?: number }> {
  const filtered = Array.isArray(messages)
    ? messages
        .filter(
          (m: any) =>
            m &&
            typeof m === 'object' &&
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string'
        )
        .map((m: any) => ({ role: m.role as 'user' | 'assistant', content: m.content, ...sentTime(m.sentAtMs ?? m.timestamp) }))
    : [];
  if (filtered.length) return filtered;
  const time = sentTime(messageTimestamp);
  // A picture or recording may be the entire message.
  return fallbackMessage || (fallbackMessage === '' && time.sentAtMs !== undefined)
    ? [{ role: 'user', content: fallbackMessage, ...time }]
    : [];
}

function buildInitialState(
  _red: Red,
  input: Record<string, unknown>,
  options: RunOptions,
  userSettings: Awaited<ReturnType<typeof loadUserSettings>>,
  runId: string,
  _publisher: RunPublisher,
  abortController: AbortController,
  previousRun: PreviousRunSnapshot | null,
  systemTemplate?: string,
) {
  const message = extractTaskOrMessage(input);
  const task = (input.task as string) || message;
  const systemPrompt = initialSystemMessage(systemTemplate, options.source);
  const now = new Date();

  // Infrastructure (neuronRegistry, mcpClient, memory, connectionManager,
  // runPublisher, graphRegistry) is NOT placed in graph state any more. It
  // carried Mongoose-internal Symbols that broke checkpoint serialization
  // silently — see RunControlRegistry.ts docstring and the
  // `lib/run/contextLookup.ts` helpers for the new lookup pattern. All of
  // it lives in runControlRegistry keyed by runId; step executors read via
  // `getRunPublisher(state)` etc. The registry attachment happens at the
  // `runControlRegistry.register()` site below.
  return {
    // Top-level runId for ergonomic access by step executors / universalNode
    // when resolving the run-control registry context. Mirrors the canonical
    // `state.data.runId` path but saves the lookup hop. This is a primitive
    // string so it survives MongoCheckpointer JSON round-trips.
    runId,
    // Top-level userId mirror — same rationale as runId. Some neuron paths
    // need the user for tier-gated model access.
    userId: options.userId,
    // Run-as-caller delegation: the CALLER's identity, set iff this run
    // executes with executionIdentity:'caller'. Tools that resolve per-user
    // resources (ssh_shell environments, environment secretRefs) key on this
    // when present so a delegated run reaches the CALLER's machines and
    // credentials — never the owner's. Deliberately a SEPARATE field from
    // `userId`: neuron tier-gating and redToken metering must stay on the
    // owner (docs/RUN-AS-CALLER-DELEGATION-SPEC.md).
    ...(options.connectionIdentityUserId
      ? { callerUserId: options.connectionIdentityUserId }
      : {}),
    // LEGACY — kept for any callers that still read `state._abortController`
    // directly. The authoritative signal source for new code is the
    // RunControlRegistry (per-process, survives checkpoints). This local
    // controller is wired to abort whenever the registry's controller does.
    // Will be removed once we're confident no external code depends on it.
    _abortController: abortController,
    // Replayed prior-run state surface — populated when RunOptions.resumeFromRunId
    // is set. Templates can read fields via `{{state.previousRun.someField}}`.
    // `state` carries the entire prior LangGraph channel_values (after they
    // were materialised from the checkpoint via `.data.previousRun.*`).
    previousRun: previousRun ?? undefined,
    data: {
      query: { message },
      input,
      options: { ...options, runId },
      runId,
      conversationId: options.conversationId,
      task,
      messages: sanitizeInputMessages(input.messages, message, input.messageTimestamp),
      ...(userSettings.timeZone ? { timeZone: userSettings.timeZone } : {}),
      userId: options.userId,
      // Mirror of the top-level callerUserId (same rationale as userId/runId).
      ...(options.connectionIdentityUserId
        ? { callerUserId: options.connectionIdentityUserId }
        : {}),
      // Audit: which identity this delegated run resolved secrets against.
      // Only stamped on a delegated run — an undelegated one always resolves
      // as the owner, so the field would carry no information. Default
      // 'caller' keeps every pre-existing delegated run reading the same as
      // before (docs/RUN-AS-CALLER-DELEGATION-SPEC.md §4).
      ...(options.connectionIdentityUserId
        ? { secretsIdentity: options.secretsIdentity ?? 'caller' }
        : {}),
      accountTier: userSettings.accountTier,
      defaultNeuronId: userSettings.defaultNeuronId,
      defaultWorkerNeuronId: userSettings.defaultWorkerNeuronId,
      systemMessage: systemPrompt,
      currentDateISO: now.toISOString(),
      currentDate: now.toLocaleDateString(),
      currentDateTime: now.toLocaleString(),
      // Mirror previousRun under .data so the dot-path templates that the
      // `transform` step executor uses (`{{data.previousRun.foo}}`) work too.
      ...(previousRun ? { previousRun } : {}),
    },
  };
}

// =============================================================================
// Non-Streaming Execution
// =============================================================================

async function executeNonStreaming(
  _red: Red,
  compiledGraph: any,
  initialState: any,
  publisher: RunPublisher,
  userSettings: Awaited<ReturnType<typeof loadUserSettings>>,
): Promise<RunResult> {
  const runId = publisher.id;
  try {
    const conversationId = initialState.data.conversationId;
    const threadId = initialState.data.options.threadId || runId;
    const recursionLimit = resolveRecursionLimit(compiledGraph?.config);
    const invokeConfig = { 
      configurable: { 
        conversation_id: conversationId,
        thread_id: threadId 
      },
      recursionLimit,
    };
    const result = await compiledGraph.graph.invoke(initialState, invokeConfig);
    const rawResponse = result.data?.response || result.response;
    const responseContent =
      rawResponse === undefined
        ? ''
        : typeof rawResponse === 'string'
        ? rawResponse
        : rawResponse?.content || '';
    const { thinking, cleanedContent: answer } = extractThinkingFromContent(responseContent);
    const cleanedContent = await terminalMessage(publisher, answer, 'normally');
    // A node failure that reached END with no output is a FAILED run, not a
    // completed one — report it as such instead of a silent empty success. So
    // is one that leaves the person who wrote without any answer.
    const nodeError = unconsumedNodeError(result.data, answer) ?? unanswered(initialState, result.data, answer);
    if (nodeError) {
      throw new Error(nodeError);
    }
    // Pass the FULL final graph state as the second arg so the run_complete
    // event's `output` carries every state-root field (not just the
    // content/thinking/data quadrant). Canonical aliases are still layered
    // on top by RunPublisher for backwards compatibility.
    if (!isRunSettled(publisher)) leaveJobs(publisher);
    if (!isRunSettled(publisher)) await publisher.complete(
      { content: cleanedContent, thinking, data: result.data || {} },
      result as Record<string, unknown>,
    );
    const state = await publisher.getState();
    return {
      runId,
      graphId: state?.graphId || '',
      graphName: state?.graphName || '',
      status: 'completed',
      content: cleanedContent,
      thinking,
      data: result.data || {},
      metadata: {
        startedAt: state?.startedAt || Date.now(),
        completedAt: state?.completedAt || Date.now(),
        duration: state?.completedAt ? state.completedAt - state.startedAt : 0,
        nodesExecuted: state?.graph.nodesExecuted || 0,
        executionPath: state?.graph.executionPath || [],
        model: userSettings.defaultNeuronId,
        tokens: state?.metadata?.tokens,
      },
      graphTrace: {
        executionPath: state?.graph.executionPath || [],
        nodeProgress: Object.fromEntries(
          Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
            nodeId,
            { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
          ])
        ),
        startTime: state?.startedAt,
        endTime: state?.completedAt,
      },
      tools: state?.tools || [],
    };
  } catch (error) {
    const recursionLimit = resolveRecursionLimit(compiledGraph?.config);
    const failureMessage = isGraphRecursionError(error)
      ? formatRecursionLimitError(error, recursionLimit)
      : error instanceof Error ? error.message : String(error);
    const errorMessage = await terminalMessage(publisher, failureMessage);
    const errorStack = error instanceof Error ? error.stack : undefined;
    // External interrupt — emit a terminal `run_interrupted` event instead of
    // `run_error`. State at the last completed graph node is already in
    // MongoCheckpointer; a successor run can replay it via resumeFromRunId.
    if (isRunInterruptedError(error)) {
      const reason = await terminalMessage(publisher, (error as RunInterruptedError).reason);
      try {
        if (!isRunSettled(publisher)) await publisher.interrupt(reason);
      } catch (publishErr) {
        console.error('[run:executeNonStreaming] publisher.interrupt() failed:', publishErr);
      }
      const state = await publisher.getState();
      return {
        runId,
        graphId: state?.graphId || '',
        graphName: state?.graphName || '',
        status: 'interrupted',
        content: '',
        thinking: '',
        data: {},
        interruptedReason: reason,
        metadata: {
          startedAt: state?.startedAt || Date.now(),
          completedAt: Date.now(),
          duration: state?.startedAt ? Date.now() - state.startedAt : 0,
          nodesExecuted: state?.graph.nodesExecuted || 0,
          executionPath: state?.graph.executionPath || [],
        },
        graphTrace: {
          executionPath: state?.graph.executionPath || [],
          nodeProgress: Object.fromEntries(
            Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
              nodeId,
              { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
            ])
          ),
          startTime: state?.startedAt,
          endTime: Date.now(),
        },
        tools: state?.tools || [],
      };
    }
    try {
      if (!isRunSettled(publisher)) await publisher.fail(errorMessage, errorStack);
    } catch (publishErr) {
      // If even publisher.fail() fails (e.g., Redis disconnected mid-run),
      // fall back to the raw helper so subscribers still see a terminal
      // event and don't hang on the 60s timeout.
      console.error('[run:executeNonStreaming] publisher.fail() failed, falling back:', publishErr);
      try {
        await publishRunError(
          (publisher as any).redis,
          publisher.id,
          errorMessage,
          { errorStack, userId: publisher.user },
        );
      } catch { /* give up — we tried */ }
    }
    const state = await publisher.getState();
    return {
      runId,
      graphId: state?.graphId || '',
      graphName: state?.graphName || '',
      status: 'error',
      content: '',
      thinking: '',
      data: {},
      error: errorMessage,
      metadata: {
        startedAt: state?.startedAt || Date.now(),
        completedAt: Date.now(),
        duration: state?.startedAt ? Date.now() - state.startedAt : 0,
        nodesExecuted: state?.graph.nodesExecuted || 0,
        executionPath: state?.graph.executionPath || [],
      },
      graphTrace: {
        executionPath: state?.graph.executionPath || [],
        nodeProgress: Object.fromEntries(
          Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
            nodeId,
            { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
          ])
        ),
        startTime: state?.startedAt,
        endTime: Date.now(),
      },
      tools: state?.tools || [],
    };
  }
}

// =============================================================================
// Streaming Execution
// =============================================================================

async function executeStreaming(
  _red: Red,
  compiledGraph: any,
  initialState: any,
  publisher: RunPublisher,
  userSettings: Awaited<ReturnType<typeof loadUserSettings>>,
): Promise<RunResult> {
  const runId = publisher.id;
  let fullContent = '';
  let thinkingBuffer = '';
  let inThinkingTag = false;
  let pendingBuffer = '';
  // True once the respond node streamed ANY token. Tokens sit in
  // `pendingBuffer` until more than 8 chars have arrived (so a `<think>` /
  // `</think>` tag is never split), which means a reply of <= 8 chars is still
  // entirely in the buffer at on_chain_end: `fullContent` is empty there. The
  // "graph produced a response nobody streamed" fallback below used
  // `!fullContent` as its "nothing was streamed" test, emitted the response,
  // and then the drain after the loop emitted the buffered copy too: every
  // short streamed reply was published twice ("44174417", "lock oklock ok")
  // and persisted that way.
  let respondStreamed = false;
  let graphOutputData: Record<string, unknown> | null = null;
  // Full final graph state (state-root object, not just .data). Captured at
  // LangGraph on_chain_end so we can pass it to publisher.complete() and thus
  // into the run_complete event's `output` field. This is what enables graphs
  // to return arbitrary state-root fields (e.g. `systemPrompt`, `setupOutput`).
  let graphFinalState: Record<string, unknown> | null = null;
  try {
    const conversationId = initialState.data.conversationId;
    const threadId = initialState.data.options.threadId || runId;
    const recursionLimit = resolveRecursionLimit(compiledGraph?.config);
    const streamConfig = { 
      version: 'v1' as const, 
      configurable: { 
        conversation_id: conversationId,
        thread_id: threadId 
      },
      recursionLimit,
    };
    const stream = compiledGraph.graph.streamEvents(initialState, streamConfig);
    // Read the run-control AbortSignal from the registry. This is the
    // authoritative source — it survives any LangGraph checkpoint round
    // trip (state-stashed controllers are stripped between nodes — see
    // RunControlRegistry.ts for the full rationale). We capture once
    // outside the loop because `runId` doesn't change.
    const runCtrlForStream = runControlRegistry.get(runId);
    for await (const event of stream) {
      // External-interrupt check between every streamed event. The signal is
      // tripped by the `run:interrupt:{runId}` Redis subscriber set up in
      // run() before this generator was created. We throw the sentinel so
      // the outer catch (below) routes to publisher.interrupt() instead of
      // publisher.fail().
      const ctrlSignal = runCtrlForStream?.controller?.signal;
      const legacySignal = initialState._abortController?.signal;
      const aborted = ctrlSignal?.aborted || legacySignal?.aborted;
      const graceful = runControlRegistry.isGracefulStopRequested(runId);
      if (aborted || graceful) {
        const reasonRaw = ctrlSignal?.aborted
          ? ctrlSignal.reason
          : (graceful ? runControlRegistry.get(runId)?.gracefulStopReason : legacySignal?.reason);
        const reason = reasonRaw as { reason?: string } | string | undefined;
        const reasonStr =
          typeof reason === 'string'
            ? reason
            : reason && typeof (reason as any).reason === 'string'
              ? (reason as any).reason
              : undefined;
        throw new RunInterruptedError(reasonStr);
      }
      const runName = event.metadata?.langgraph_node || '';
      const isRespondNode = runName === 'respond' || runName === 'responder';
      if (event.event === 'on_llm_stream' && event.data?.chunk?.content && isRespondNode) {
        const content = event.data.chunk.content;
        respondStreamed = true;
        pendingBuffer += content;
        while (pendingBuffer.length > 8) {
          if (!inThinkingTag && pendingBuffer.startsWith('<think>')) {
            inThinkingTag = true;
            pendingBuffer = pendingBuffer.slice(7);
            continue;
          }
          if (inThinkingTag && pendingBuffer.startsWith('</think>')) {
            inThinkingTag = false;
            pendingBuffer = pendingBuffer.slice(8);
            await publisher.thinkingComplete();
            continue;
          }
          const char = pendingBuffer[0];
          pendingBuffer = pendingBuffer.slice(1);
          if (inThinkingTag) {
            thinkingBuffer += char;
            await publisher.thinkingChunk(char);
          } else {
            fullContent += char;
            await publisher.chunk(char);
          }
        }
      }
      if (event.event === 'on_chain_end' && event.name === 'LangGraph') {
        const graphOutput = event.data?.output;
        // Capture graph output data for the final result
        if (graphOutput?.data) {
          graphOutputData = graphOutput.data;
        }
        // Capture the FULL final state object so publisher.complete() can emit
        // every state-root field in the run_complete event. Non-serialisable
        // service objects are stripped by RunPublisher before publish.
        if (graphOutput && typeof graphOutput === 'object') {
          graphFinalState = graphOutput as Record<string, unknown>;
        }

        // Try multiple response content locations used by different graph types:
        // - data.response (standard graphs with responder node)
        // - data.response.content (wrapped response object)
        // - data.finding.naturalResponse (claude-assistant workflow graphs)
        const responseContent =
          graphOutput?.data?.response?.content ||
          graphOutput?.data?.response ||
          graphOutput?.data?.finding?.naturalResponse;

        // Also check if content was already streamed by the tool parser (via runPublisher.chunk)
        const alreadyStreamed = publisher.getCachedState()?.output?.content;
        if (
          responseContent &&
          typeof responseContent === 'string' &&
          !respondStreamed &&
          !fullContent &&
          !pendingBuffer &&
          !alreadyStreamed
        ) {
          const { thinking, cleanedContent } = extractThinkingFromContent(responseContent);
          if (thinking) {
            thinkingBuffer = thinking;
            for (const piece of inPieces(thinking)) await publisher.thinkingChunk(piece);
            await publisher.thinkingComplete();
          }
          fullContent = cleanedContent;
          for (const piece of inPieces(cleanedContent)) await publisher.chunk(piece);
        }
      }
    }
    while (pendingBuffer.length > 0) {
      const char = pendingBuffer[0];
      pendingBuffer = pendingBuffer.slice(1);
      if (inThinkingTag) {
        thinkingBuffer += char;
        await publisher.thinkingChunk(char);
      } else {
        fullContent += char;
        await publisher.chunk(char);
      }
    }
    // Use tool-parser-streamed content/thinking if local buffers are empty
    const cachedState = publisher.getCachedState();
    const answer = fullContent || cachedState?.output?.content || '';
    const finalContent = await terminalMessage(publisher, answer, 'normally');
    const finalThinking = thinkingBuffer || cachedState?.output?.thinking || '';
    // Use graph output data if available, fall back to initial state data
    const finalData = graphOutputData || initialState.data || {};
    // A node failure that reached END with no output is a FAILED run, not a
    // completed one — report it as such instead of a silent empty success. So
    // is one that leaves the person who wrote without any answer.
    const nodeError = unconsumedNodeError(finalData, answer) ?? unanswered(initialState, finalData, answer);
    if (nodeError) {
      throw new Error(nodeError);
    }
    // Pass the full captured graph state (when available) so the run_complete
    // event's `output` carries every state-root field — not just the legacy
    // content/thinking/data quadrant. Falls back to just the convenience
    // fields when on_chain_end never fired (defensive).
    if (!isRunSettled(publisher)) leaveJobs(publisher);
    if (!isRunSettled(publisher)) await publisher.complete(
      { content: finalContent, thinking: finalThinking, data: finalData },
      graphFinalState ?? undefined,
    );
    const state = await publisher.getState();
    return {
      runId,
      graphId: state?.graphId || '',
      graphName: state?.graphName || '',
      status: 'completed',
      content: finalContent,
      thinking: finalThinking,
      data: finalData,
      metadata: {
        startedAt: state?.startedAt || Date.now(),
        completedAt: state?.completedAt || Date.now(),
        duration: state?.completedAt ? state.completedAt - state.startedAt : 0,
        nodesExecuted: state?.graph.nodesExecuted || 0,
        executionPath: state?.graph.executionPath || [],
        model: userSettings.defaultNeuronId,
        tokens: state?.metadata?.tokens,
      },
      graphTrace: {
        executionPath: state?.graph.executionPath || [],
        nodeProgress: Object.fromEntries(
          Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
            nodeId,
            { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
          ])
        ),
        startTime: state?.startedAt,
        endTime: state?.completedAt,
      },
      tools: state?.tools || [],
    };
  } catch (error) {
    const recursionLimit = resolveRecursionLimit(compiledGraph?.config);
    const failureMessage = isGraphRecursionError(error)
      ? formatRecursionLimitError(error, recursionLimit)
      : error instanceof Error ? error.message : String(error);
    const errorMessage = await terminalMessage(publisher, failureMessage);
    const errorStack = error instanceof Error ? error.stack : undefined;
    // External interrupt — clean shutdown via publisher.interrupt() so
    // subscribers see a terminal `run_interrupted` event (not `run_error`).
    if (isRunInterruptedError(error)) {
      const reason = await terminalMessage(publisher, (error as RunInterruptedError).reason);
      try {
        if (!isRunSettled(publisher)) await publisher.interrupt(reason);
      } catch (publishErr) {
        console.error('[run:executeStreaming] publisher.interrupt() failed:', publishErr);
      }
      const state = await publisher.getState();
      return {
        runId,
        graphId: state?.graphId || '',
        graphName: state?.graphName || '',
        status: 'interrupted',
        content: fullContent,
        thinking: thinkingBuffer,
        data: {},
        interruptedReason: reason,
        metadata: {
          startedAt: state?.startedAt || Date.now(),
          completedAt: Date.now(),
          duration: state?.startedAt ? Date.now() - state.startedAt : 0,
          nodesExecuted: state?.graph.nodesExecuted || 0,
          executionPath: state?.graph.executionPath || [],
        },
        graphTrace: {
          executionPath: state?.graph.executionPath || [],
          nodeProgress: Object.fromEntries(
            Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
              nodeId,
              { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
            ])
          ),
          startTime: state?.startedAt,
          endTime: Date.now(),
        },
        tools: state?.tools || [],
      };
    }
    try {
      if (!isRunSettled(publisher)) await publisher.fail(errorMessage, errorStack);
    } catch (publishErr) {
      // If publisher.fail() itself fails (Redis hiccup mid-run), fall back
      // to the raw helper so subscribers still see a terminal event.
      console.error('[run:executeStreaming] publisher.fail() failed, falling back:', publishErr);
      try {
        await publishRunError(
          (publisher as any).redis,
          publisher.id,
          errorMessage,
          { errorStack, userId: publisher.user },
        );
      } catch { /* give up — we tried */ }
    }
    const state = await publisher.getState();
    return {
      runId,
      graphId: state?.graphId || '',
      graphName: state?.graphName || '',
      status: 'error',
      content: fullContent,
      thinking: thinkingBuffer,
      data: {},
      error: errorMessage,
      metadata: {
        startedAt: state?.startedAt || Date.now(),
        completedAt: Date.now(),
        duration: state?.startedAt ? Date.now() - state.startedAt : 0,
        nodesExecuted: state?.graph.nodesExecuted || 0,
        executionPath: state?.graph.executionPath || [],
      },
      graphTrace: {
        executionPath: state?.graph.executionPath || [],
        nodeProgress: Object.fromEntries(
          Object.entries(state?.graph.nodeProgress || {}).map(([nodeId, progress]: [string, any]) => [
            nodeId,
            { status: progress.status, nodeName: progress.nodeName, nodeType: progress.nodeType, startedAt: progress.startedAt, completedAt: progress.completedAt, error: progress.error },
          ])
        ),
        startTime: state?.startedAt,
        endTime: Date.now(),
      },
      tools: state?.tools || [],
    };
  }
}

// =============================================================================
// Interrupt subscriber helper
// =============================================================================

/**
 * Subscribe to `run:interrupt:{runId}` and cancel the run via
 * `runControlRegistry.cancel(runId)` on the first message. After cancellation
 * lands, publishes an ACK to `run:interrupt:ack:{runId}` carrying diagnostic
 * data so the webapp interrupt endpoint's handshake can confirm the worker
 * received and processed the request.
 *
 * Returns the dedicated subscriber Redis client so the caller can `quit()`
 * it during cleanup (we don't reuse the engine's main client because ioredis
 * enters subscriber mode on `subscribe()` and can no longer issue regular
 * commands).
 *
 * The payload is intentionally only minimally parsed — any message trips
 * the cancel. If the message contains `{ reason: "..." }`, we forward it
 * through the registry's cancel method (which threads it into the AbortSignal
 * `reason` field) and into the ACK payload.
 *
 * We also cancel the local AbortController for legacy/fallback paths
 * (anyone reading `state._abortController` directly — should be no one
 * left, but it's cheap insurance).
 */
async function subscribeForInterrupt(
  runId: string,
  controller: AbortController,
  publisherRedis?: any,
  RedisCtor: typeof IORedis = IORedis,
): Promise<{ quit: () => Promise<void> }> {
  if (process.env.RUN_DISABLE_INTERRUPT_SUBSCRIBER === 'true') {
    return { quit: async () => { /* disabled for tests/local harnesses */ } };
  }
  const url = process.env.REDIS_URL || 'redis://localhost:6379';
  // Dedicated subscriber connection — required for ioredis subscribe mode.
  const sub = new RedisCtor(url, { maxRetriesPerRequest: null, enableReadyCheck: false });
  // Dedicated publisher connection for the ACK channel. We don't reuse `sub`
  // (it's in subscriber mode) and don't reuse the engine's main client
  // because ioredis can be in subscriber mode there too. Cheap and isolated.
  const ackPub = new RedisCtor(url, { maxRetriesPerRequest: null, enableReadyCheck: false });
  const channel = RunKeys.interrupt(runId);
  const ackChannel = RunKeys.interruptAck(runId);
  try {
    await sub.subscribe(channel);
  } catch (err) {
    console.warn(`[run] subscribeForInterrupt(${runId}): subscribe failed:`, err);
    try { await sub.quit(); } catch { /* ignore */ }
    try { await ackPub.quit(); } catch { /* ignore */ }
    return { quit: async () => { /* noop */ } };
  }
  sub.on('message', async (_chan: string, raw: string) => {
    let reason: string | undefined;
    let mode: string | undefined;
    try {
      const parsed = raw ? JSON.parse(raw) : {};
      if (typeof parsed?.reason === 'string') reason = parsed.reason;
      if (typeof parsed?.mode === 'string') mode = parsed.mode;
    } catch {
      // Malformed JSON — still cancel, just without a reason.
    }
    const isSteer = mode === 'steer' || mode === 'graceful';
    console.log(`[run] Interrupt received for ${runId}${reason ? ` (reason: ${reason})` : ''}${isSteer ? ` (mode: ${mode})` : ''}`);

    // 1. Drive the registry — either request a graceful stop (steering: stop after
    //    current step finishes, leave running tools alone) or full cancel (abort now,
    //    kill remote process groups, abort controller immediately).
    let cancelResult: CancelResult;
    try {
      if (isSteer) {
        const stopped = runControlRegistry.requestGracefulStop(runId, reason);
        cancelResult = {
          ack: stopped,
          runId,
          workerId: WORKER_ID,
          reason,
          mode: 'steer',
          neuronCallsCancelled: 0,
        } as CancelAck;
        // A steered run's in-flight tool must not hold the session forever:
        // graceful stop lets text stop immediately and short tools finish,
        // but a long tool (e.g. `sleep 40` via the CLI connector) would
        // otherwise serialize every later turn behind it (DesktopAgentSession
        // op-chain) until it exits on its own. Escalate to a full cancel
        // after the tool-cancel grace window so the tool's process group is
        // killed (exec_cancel → connector SIGKILL) and the op chain frees.
        // Skipped automatically when the run already settled (unregistered).
        if (stopped) {
          const graceMs = TOOL_CANCEL_GRACE_MS_DEFAULT;
          const escalateReason = reason ? `${reason} (steer grace expired)` : 'steer grace expired';
          const timer = setTimeout(() => {
            try {
              if (!runControlRegistry.isGracefulStopRequested(runId)) return;
              console.log(`[run] Steer grace expired for ${runId} — escalating to cancel`);
              // The next run continues this one's work, so its background jobs stay.
              runControlRegistry.cancel(runId, escalateReason, { keepJobs: true });
              try { controller.abort({ reason: escalateReason } as any); } catch {
                try { controller.abort(); } catch { /* ignore */ }
              }
            } catch (err) {
              console.warn(`[run] steer escalation cancel(${runId}) threw:`, err);
            }
          }, graceMs);
          // Never hold the worker open for the escalation timer alone.
          try { (timer as unknown as { unref?: () => void }).unref?.(); } catch { /* ignore */ }
        }
      } else {
        cancelResult = runControlRegistry.cancel(runId, reason);
      }
    } catch (err) {
      console.warn(`[run] runControlRegistry.cancel(${runId}) threw:`, err);
      cancelResult = { ack: false, runId, reason };
    }

    // 2. Also abort the local controller for any legacy callers that
    //    might still read `state._abortController` (defensive, abort-only).
    if (!isSteer) {
      try { controller.abort({ reason } as any); } catch {
        try { controller.abort(); } catch { /* ignore */ }
      }
    }

    // 3. Publish ACK so the webapp interrupt endpoint's handshake can
    //    confirm the worker received and processed the request. We send
    //    the same JSON shape regardless of ack-success — endpoint reads
    //    `ack` field to discriminate.
    try {
      const ackPayload = {
        ...cancelResult,
        ackedAt: new Date().toISOString(),
        // Ensure workerId always lands on the wire even when the run isn't
        // registered (e.g. cancellation arrived after run completion).
        workerId: cancelResult.ack ? cancelResult.workerId : WORKER_ID,
      };
      const subscribers = await ackPub.publish(ackChannel, JSON.stringify(ackPayload));
      console.log(
        `[run] Published interrupt ACK for ${runId} ` +
        `(ack=${cancelResult.ack} subscribers=${subscribers}` +
        (cancelResult.ack ? ` neuronCallsCancelled=${cancelResult.neuronCallsCancelled}` : '') +
        ')'
      );
    } catch (err) {
      // ACK publish failure is logged but not fatal — the abort still
      // happened locally. The webapp endpoint will time out and force-kill,
      // which is the correct fallback for an unhealthy worker.
      console.warn(`[run] Failed to publish interrupt ACK for ${runId}:`, err);
    }

    // Also append to events log via the publisher's redis (cheap forward
    // for SSE-replay clients) — best-effort, ignore failure.
    if (publisherRedis) {
      try {
        const ev = {
          type: 'run_interrupt_acked',
          runId,
          workerId: cancelResult.ack ? cancelResult.workerId : WORKER_ID,
          ack: cancelResult.ack,
          reason,
          timestamp: Date.now(),
          ...(cancelResult.ack
            ? {
                currentNodeId: cancelResult.currentNodeId,
                currentStep: cancelResult.currentStep,
                neuronCallsCancelled: cancelResult.neuronCallsCancelled,
              }
            : {}),
        };
        await publisherRedis.rpush(RunKeys.events(runId), JSON.stringify(ev));
        await publisherRedis.expire(RunKeys.events(runId), 60 * 60);
        await publisherRedis.publish(RunKeys.stream(runId), JSON.stringify(ev));
      } catch {
        /* ignore */
      }
    }
  });
  return {
    quit: async () => {
      try {
        await sub.unsubscribe(channel);
      } catch { /* ignore */ }
      try {
        await sub.quit();
      } catch { /* ignore */ }
      try {
        await ackPub.quit();
      } catch { /* ignore */ }
    },
  };
}

export const __test__ = {
  executeStreaming,
  subscribeForInterrupt,
  buildInitialState,
  executeWithRunProgressWatchdog,
  startRunAbortWatch,
};

// =============================================================================
// Main Entry Point
// =============================================================================

export async function run(
  red: Red,
  input: Record<string, unknown>,
  options: RunOptions,
): Promise<RunResult | StreamingRunResult> {
  const { userId } = options;
  if (!userId) throw new Error('[run] userId is required');

  const runId = options.runId || generateRunId();
  const stream = options.stream ?? true;

  console.log(`[run] Starting run ${runId} for user ${userId}`);

  // Track RunPublisher readiness so we can publish a fallback terminal
  // `run_error` event if anything throws BEFORE `publisher.init()` succeeds
  // (loadGraph / runLock.acquire / publisher.init itself). Without this,
  // subscribers on the run stream channel (dispatchToolCall, runStartupGraph,
  // _subscribeAndRouteOutput) have no terminal event to latch onto and hang
  // until their 60s timeout.
  const redisForFallback = red.redis;
  // ioredis gives a command up after 20 reconnects, about 10 s. 50 take a minute.
  // Set by the first run and not on the client: the hub executes no run, and
  // what it asks Redis for must not take longer to fail.
  if (redisForFallback?.options?.maxRetriesPerRequest) redisForFallback.options.maxRetriesPerRequest = 50;
  const publishFallbackError = async (err: unknown, where: string) => {
    if (!redisForFallback) return;
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    try {
      await publishRunError(redisForFallback, runId, `[run:${where}] ${message}`, {
        errorStack: stack,
        userId,
        graphId: options.graphId,
        conversationId: options.conversationId,
      });
    } catch (publishErr) {
      console.error(`[run] Fallback publishRunError failed for ${runId}:`, publishErr);
    }
  };

  let userSettings: Awaited<ReturnType<typeof loadUserSettings>>;
  let actualGraphId: string;
  let graphName: string;
  let compiledGraph: any;
  try {
    [userSettings] = await Promise.all([loadUserSettings(userId, options.connectionIdentityUserId), loadPrompts()]);
    const graphId = options.graphId || userSettings.defaultGraphId;
    if (!graphId) throw new Error('No graph was requested and this account has no default graph.');
    const fallbackGraphId = options.fallbackGraphId === undefined ? userSettings.defaultGraphId : options.fallbackGraphId;
    const loaded = await loadGraph(red, graphId, userId, { fallbackGraphId: options.automationRunId ? null : fallbackGraphId });
    compiledGraph = loaded.compiledGraph;
    actualGraphId = loaded.graphId;
    graphName = loaded.graphName;
    console.log(`[run] Using graph: ${actualGraphId} (${graphName})`);
  } catch (err) {
    await publishFallbackError(err, 'pre-init');
    throw err;
  }

  const redis = red.redis;
  if (!redis) {
    // Can't publish without redis — just throw for the worker's outer catch.
    throw new Error('[run] Redis client not available');
  }

  // First of all: a run that is stopped while it still waits for the lock is continued as well.
  const prompts = promptsFor({ graphConfig: compiledGraph.config?.config });
  if (options.resumeFromRunId && prompts.resume.enabled) {
    noteContinuedRun(redis, runId, options.resumeFromRunId, prompts.resume).catch((err: unknown) =>
      console.warn(`[run] Could not note that ${runId} continues ${options.resumeFromRunId}:`, err instanceof Error ? err.message : err));
  }

  const lockKey = options.conversationId || runId;
  const agentId = (options as any).agentId as string | undefined;
  const runLock = new RunLock(redis);
  let lock;
  try {
    // lockWaitMs is opt-in (steer-dispatch handoff only) — default fail-fast.
    const lockWaitMs = Math.max(0, (options as RunOptions).lockWaitMs ?? 0);
    lock = await runLock.acquire(lockKey, { agentId, ...(lockWaitMs > 0 ? { waitMs: lockWaitMs } : {}) });
  } catch (err) {
    await publishFallbackError(err, 'lock-acquire');
    throw err;
  }
  if (!lock) {
    const err = new Error(
      `[run] Conversation ${lockKey}${agentId ? `:${agentId}` : ''} already has an active run`,
    );
    if (!(options as RunOptions).lockBusyRetry) await publishFallbackError(err, 'lock-busy');
    throw err;
  }
  console.log(`[run] Acquired lock for conversation ${lockKey}${agentId ? ` agent=${agentId}` : ''}`);

  let automationRunsCollection: { updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ matchedCount?: number; modifiedCount?: number }> } | undefined;
  let runEventsCollection: { updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ matchedCount?: number; modifiedCount?: number }> } | undefined;
  let generationsCollection: { updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ matchedCount?: number; modifiedCount?: number }> } | undefined;
  try {
    const mongoose = await import('mongoose');
    const db = mongoose.default.connection?.db;
    if (db) {
      runEventsCollection = db.collection('runEvents');
      generationsCollection = db.collection('generations');
      if (options.automationRunId) {
        automationRunsCollection = db.collection('automationruns');
      }
    }
  } catch (err) {
    console.warn(`[run] Unable to initialize Mongo heartbeat mirrors for ${runId}:`, err);
  }

  const publisher = createRunPublisher({
    redis,
    runId,
    userId,
    // agentId is not yet a typed RunOptions field — accessed via cast until it
    // is promoted. The worker passes it top-level on the run options (see
    // worker run processor: `...(agentId && { agentId })`); no caller embeds
    // it anywhere else.
    agentId,
    log: red.redlog,
    automationRunId: options.automationRunId,
    automationRunsCollection,
    runEventsCollection,
    generationId: runId,
    generationsCollection,
    concurrencySlot: options.concurrencySlot,
  });

  // W-3: extract triggerType from the already-enriched input so that publisher.init()
  // can guarantee it ends up in this.state.input._trigger even for direct run() callers.
  const triggerType = (input as Record<string, any>)?._trigger?.type as string | undefined;

  console.log(`[run] ${new Date().toISOString()} Calling publisher.init() for run ${runId}`);
  try {
    await publisher.init(actualGraphId, graphName, input, options.conversationId, triggerType, options.messageId);
  } catch (err) {
    // publisher.init() bootstraps Redis state + emits run_start. If it fails,
    // the publisher isn't usable for `fail()` — emit a terminal error via the
    // bare helper and release the lock before rethrowing.
    await publishFallbackError(err, 'publisher-init');
    try { await lock.release(); } catch { /* ignore */ }
    throw err;
  }
  console.log(`[run] ${new Date().toISOString()} publisher.init() complete for run ${runId}`);

  // Check for existing checkpoint (crash recovery)
  try {
    const checkpointer = createMongoCheckpointer();
    const threadIdForRecovery = options.threadId || runId;
    const existingCheckpoint = await checkpointer.getTuple({
      configurable: {
        conversation_id: options.conversationId,
        thread_id: threadIdForRecovery
      }
    });
    if (existingCheckpoint) {
      const step = existingCheckpoint.metadata?.step;
      const source = existingCheckpoint.metadata?.source;
      console.log(`[run] Crash recovery: found checkpoint for run ${runId} (step=${step}, source=${source}) — resuming from last completed node`);
      await (publisher as any).publish({
        type: 'run_resuming',
        runId,
        checkpointStep: step,
        checkpointSource: source,
        message: 'Resuming from last checkpoint after crash/retry',
        timestamp: Date.now(),
      });
    }
  } catch (checkpointErr) {
    console.warn('[run] Could not check for existing checkpoint:', checkpointErr);
  }

  // ── Resume from a prior interrupted run (loads channel_values) ─────────────
  let previousRun: PreviousRunSnapshot | null = null;
  if (options.resumeFromRunId) {
    console.log(`[run] Resuming context from prior run ${options.resumeFromRunId}`);
    previousRun = await loadPreviousRunSnapshot(
      options.resumeFromRunId,
      options.conversationId,
      input,
      // We don't carry the prior interrupt's reason here — the caller (worker
      // concurrency block) is welcome to enrich `input._resumeReason`.
      typeof (input as any)?._resumeReason === 'string' ? (input as any)._resumeReason : undefined,
    );
    if (previousRun) {
      try {
        await (publisher as any).publish({
          type: 'status',
          action: 'resumed',
          description: `Resumed context from prior run ${options.resumeFromRunId}`,
          timestamp: Date.now(),
        });
      } catch { /* non-fatal */ }
    }
  }

  // ── Run-control registry ───────────────────────────────────────────────────
  // Register this run with the per-process registry BEFORE the interrupt
  // subscriber so any interrupt published during/after subscribe finds a
  // valid context to cancel. The registry's controller is what
  // universalNode / step executors / neuronExecutor read via
  // `runControlRegistry.get(runId).controller.signal` — that path survives
  // LangGraph checkpoint round-trips, unlike state-stashed controllers.
  //
  // We also attach run-scoped infrastructure (RunPublisher, registries,
  // connectionManager, etc.) here instead of stuffing them into LangGraph
  // state. Step executors look them up via `lib/run/contextLookup.ts`. This
  // is what keeps the Mongoose-internal `Symbol(@@mdb.bson.type)` out of
  // checkpoint payloads — that Symbol was what fast-safe-stringify silently
  // replaced with a 69-byte placeholder, breaking every checkpoint resume.
  let runCtxConnectionManager: ConnectionManager | undefined;
  if (options.connectionFetcher) {
    // Run-as-caller delegation: the ConnectionManager's ownership gate
    // (`connection.userId !== this.userId` ⇒ reject) must key on the CALLER
    // when delegating, matching the caller-scoped connectionFetcher the worker
    // builds. Secrets/LLM/metering stay on `options.userId` (owner).
    runCtxConnectionManager = new ConnectionManager({
      userId: options.connectionIdentityUserId ?? options.userId,
      fetchConnection: options.connectionFetcher.fetchConnection,
      fetchDefaultConnection: options.connectionFetcher.fetchDefaultConnection,
      refreshConnection: options.connectionFetcher.refreshConnection,
    });
  }
  // MCP connections are scoped to the account the run EXECUTES AS (see
  // lib/mcp/run-scope) — never another account's, and there are no global
  // user connections.
  const runCtxMcpClient = createRunMcpClient(
    (toolName, args, meta, signal, scope, serverName) => red.callMcpTool(toolName, args, meta, signal, scope, serverName),
    resolveRunMcpScope(options),
    // Same account scope as callTool: lets neurons see each tool's schema.
    (toolName, scope, serverName) => red.mcpRegistry?.findTool?.(toolName, scope, serverName),
  );
  // Data-permissions: resolve the agent's capability profile from the graph
  // config (if any). `null` when the graph declares no profile → the run is
  // UNPROFILED and the native-tool gate is a no-op (backward compatible). When
  // present, the native-tool dispatch chokepoint enforces it fail-closed. We
  // resolve here (not in the tool layer) so the profile is fixed at run start
  // and can't be swapped mid-run by a state-mutating step.
  const declaredProfile = resolveCapabilityProfile(compiledGraph?.config);
  const capabilityProfile = options.capabilityProfileOverride
    ? constrainProfile(normalizeProfile(options.capabilityProfileOverride) ?? { name: 'override', capabilities: [] }, declaredProfile)
    : declaredProfile;
  const runCtx = runControlRegistry.register(runId, WORKER_ID, {
    runPublisher: publisher,
    neuronRegistry: red.neuronRegistry,
    mcpClient: runCtxMcpClient,
    memory: red.memory,
    connectionManager: runCtxConnectionManager,
    graphRegistry: red.graphRegistry,
    // redToken usage metering — process-singleton, fail-safe. Emits one usage
    // event per LLM call to the `usage:events` Redis stream (the worker's
    // consumer rates + posts to the ledger). Never blocks/breaks a run.
    meteringClient: withOrgStamp(getOrCreateMeteringClient(red.redis), options.orgStamp),
    privateDesktop: { userId: options.connectionIdentityUserId ?? userId, graphId: actualGraphId, agents: new Set() },
    identity: Object.freeze({
      userId,
      callerUserId: options.connectionIdentityUserId || undefined,
      secretsIdentity: options.connectionIdentityUserId ? options.secretsIdentity ?? 'caller' : undefined,
      accountTier: userSettings.accountTier,
      previousRunId: options.resumeFromRunId,
      conversationId: options.conversationId,
    }),
    elements: options.conversationId ? {
      userId: options.connectionIdentityUserId ?? userId,
      conversationId: options.conversationId,
      agentId,
      mode: options.elementsMode,
      innerWidth: options.innerWidth,
    } : undefined,
    capabilityProfile: capabilityProfile ?? undefined,
    // Graphs this run starts or steps into stay inside an override grant
    // (lib/run/contextLookup `getOverrideCeiling`).
    capabilityProfileIsOverride: options.capabilityProfileOverride ? true : undefined,
  });
  // Background jobs end with a cancelled run, also those another worker started
  // before this one took the run up, and those of a run that was steered or cut
  // off and that this one continues. One that ended by itself has handed on none.
  endJobsOnCancel(runCtx, redis);
  if (options.resumeFromRunId) {
    adoptRunJobs(options.resumeFromRunId, runId, redis).catch((err: unknown) =>
      console.warn(`[run] Could not take over the jobs of ${options.resumeFromRunId}:`, err instanceof Error ? err.message : err));
  }
  // Local controller kept for legacy/fallback paths (anyone reading
  // `state._abortController` directly). Wired so the run-controller
  // aborting ALSO trips this one — no functional dependency, just defense.
  const abortController = new AbortController();
  if (!runCtx.controller.signal.aborted) {
    runCtx.controller.signal.addEventListener('abort', () => {
      try { abortController.abort(runCtx.controller.signal.reason as any); } catch {
        try { abortController.abort(); } catch { /* ignore */ }
      }
    }, { once: true });
  } else {
    try { abortController.abort(); } catch { /* ignore */ }
  }

  // ── External-interrupt subscriber ──────────────────────────────────────────
  // Spin up before the graph executes so any interrupt published during
  // execution reaches the registry. The subscriber:
  //   1. Calls `runControlRegistry.cancel(runId)` (aborts run controller +
  //      every in-flight NeuronCall).
  //   2. Publishes an ACK to `run:interrupt:ack:{runId}` so the webapp
  //      handshake protocol can confirm receipt. Without this ACK, the
  //      webapp endpoint times out and force-kills the run.
  let interruptSub: { quit: () => Promise<void> } | null = null;
  try {
    interruptSub = await subscribeForInterrupt(runId, abortController, redis);
  } catch (subErr) {
    // If we can't subscribe, the run still proceeds — interrupts will simply
    // be no-ops (and the webapp endpoint will time out → force-kill). Log
    // but don't fail.
    console.warn(`[run] Could not subscribe to interrupt channel for ${runId}:`, subErr);
  }

  let initialState: any;
  try {
    initialState = buildInitialState(
      red, input, options, userSettings, runId, publisher, abortController, previousRun, compiledGraph.config?.config?.initialSystemMessage,
    );

    const nodeCount = compiledGraph.config?.nodes?.length || 0;
    const entryNodeId = compiledGraph.config?.nodes?.[0]?.id || 'entry';
    console.log(`[run] ${new Date().toISOString()} Publishing graph_start for run ${runId}`);
    const caller = runCtx.identity?.callerUserId;
    await publisher.graphStart(nodeCount, entryNodeId, !!caller && caller !== userId);
  } catch (err) {
    // Any failure here (state builder throws, graphStart publish fails) must
    // still emit a terminal error via the initialised publisher — and if that
    // itself fails, fall through to the raw helper as a last resort.
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    try {
      await publisher.fail(`[run:graph-start] ${message}`, stack);
    } catch {
      await publishFallbackError(err, 'graph-start');
    }
    try { await lock.release(); } catch { /* ignore */ }
    if (interruptSub) { try { await interruptSub.quit(); } catch { /* ignore */ } }
    runControlRegistry.unregister(runId);
    throw err;
  }

  const lane = isLane(compiledGraph) ? new Lane(runId, prompts.lane) : undefined;
  const configuredTimeout = Number(compiledGraph?.config?.config?.timeout ?? compiledGraph?.config?.timeout);
  if (lane && configuredTimeout > 0) {
    console.warn(`[run] ${runId}: graph timeout ${configuredTimeout}s is ignored; a lane ends on inactivity, never on time`);
  }
  const cleanup = async () => {
    // Answer first. A rescue still running continues here and records its
    // result on the run, so a cancel never waits for it.
    if (lane) {
      lane.close();
      void settleLane(lane, publisher);
    }
    // A stopped run does not wait for a Redis that is down; both go on without it.
    const stopped = abortController.signal.aborted;
    const brief = <T>(work: Promise<T>) => (stopped ? waitAtMost(work, 50) : work);
    // Stop renewing the lock first: nothing below may be allowed to keep an
    // abandoned run's lock alive. release() below still deletes it only if
    // we hold the token.
    try { lock.stopRenewal(); } catch { /* ignore */ }
    if (interruptSub) {
      try { await brief(interruptSub.quit()); } catch { /* ignore */ }
    }
    // Fire the run-level AbortController BEFORE unregistering. Indicator
    // loops + other long-running Promises spawned in parallel branches
    // hold references to this signal via getRunSignal() — when run()
    // reaches its terminal state (success / fail / interrupt), those
    // Promises are still live in the JS event loop because LangGraph
    // returned without awaiting their parallel-branch completion.
    // Without this abort, the loop's `delay` step keeps ticking past
    // run cleanup, fires typing into Discord forever, and only stops
    // on worker restart. The delay step's existing onAbort listener
    // observes this signal and rejects cleanly.
    try {
      const ctx = runControlRegistry.get(runId);
      ctx?.controller.abort('run-completed');
    } catch { /* ignore */ }
    // Unregister AFTER the interrupt subscriber has stopped accepting
    // messages. If we unregistered first, an interrupt arriving in the gap
    // would find no context and ack:false even though the run was healthy.
    await endPrivateDesktopAgents(runCtx);
    runControlRegistry.unregister(runId);
    await brief(lock.release());
    console.log(`[run] Released lock for conversation ${lockKey}`);
  };

  if (stream) {
    const completion = (async () => {
      try {
        console.log(`[run] ${new Date().toISOString()} Starting execution for run ${runId}`);
        return await executeWithRunProgressWatchdog(
          () => withPrivateDesktopRun(runCtx, () => executeStreaming(red, compiledGraph, initialState, publisher, userSettings)),
          {
            runId,
            publisher,
            abortController,
            idleTimeoutMs: getRunProgressIdleTimeoutMs(compiledGraph),
            configTimeoutMs: getRunConfigTimeoutMs(compiledGraph),
          },
        );
      } finally {
        await cleanup();
      }
    })();
    return { runId, publisher, completion };
  } else {
    try {
      return await executeWithRunProgressWatchdog(
        () => withPrivateDesktopRun(runCtx, () => executeNonStreaming(red, compiledGraph, initialState, publisher, userSettings)),
        {
          runId,
          publisher,
          abortController,
          idleTimeoutMs: getRunProgressIdleTimeoutMs(compiledGraph),
          configTimeoutMs: getRunConfigTimeoutMs(compiledGraph),
        },
      );
    } finally {
      await cleanup();
    }
  }
}

// =============================================================================
// Helper: Check if result is streaming
// =============================================================================

export function isStreamingResult(result: RunResult | StreamingRunResult): result is StreamingRunResult {
  return 'publisher' in result && 'completion' in result;
}
