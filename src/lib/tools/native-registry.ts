/**
 * Native Tool Registry
 *
 * Native tools run in-process with direct access to the RunPublisher
 * for real-time streaming. No MCP protocol overhead, no timeouts.
 *
 * The native path is checked BEFORE the MCP path in toolExecutor.
 * Results are returned in MCP-compatible format so no special handling
 * is required downstream.
 */

import { loanConnector } from '../environments/loan-connector';
import { environmentLoans, type EnvironmentLoans, type LoanTarget } from '../permissions/environment-loans';
import { workspaceCopy } from './native/workspace-copy';
import { registerElements } from './native/elements';
import { withInteractiveTurn } from '../run/environment-turns';
import { callTool, searchTools } from './all/meta';
import { currentInvocation, RunAccessError, runIdentity, withToolPass, withDispatcher } from '../run/identity';
import { getCapabilityProfile } from '../run/contextLookup';
import { enforceToolCapability, isFailClosedResource } from '../permissions/enforce';
import { CapabilityDeniedError } from '../permissions/types';
import { persistDenial } from '../permissions/persist-denial';
import { privateDesktopContext, type PrivateDesktopStream } from '../run/private-desktops';
import { isTargetError, withVisibility } from './native/_environment-target';
import { isGuardedExecTool, runExecGuard, ExecBlockedError, auditAttempt } from '../permissions/exec-guard';
import { getDataToolRule, isDataTool } from '../permissions/tool-map';
import { resolveWorkspaceToolAddress } from '../permissions/workspace-address';
import { resolvePinnedEnvironmentId } from './native/library-upload';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

export interface NativeToolContext {
  /** RunPublisher instance for streaming events — null if not in a run context */
  publisher: AnyObject | null;
  /** Current graph state */
  state: AnyObject;
  /** Current run ID */
  runId: string | null;
  /** Set by the agent executor or the hub, never by a tool parameter. */
  privateDesktopAgentId?: string;
  privateDesktopStream?: PrivateDesktopStream;
  /** Graph node ID that invoked the tool */
  nodeId: string | null;
  /** Unique tool execution ID — use with publisher.toolProgress(toolId, ...) */
  toolId: string | null;
  /** Set only by the node dispatcher. Meta calls retain the outer name. */
  listedTools?: readonly string[];
  /** Stable provider or step call id, independent of the event id. */
  callId?: string;
  /** AbortSignal for cancellation support */
  abortSignal: AbortSignal | null;
  /**
   * Set for callers whose URL/args are model-controlled; disables
   * internal-auth attachment.
   *
   * # What it means
   *
   * `true` says "the arguments of this tool call were chosen by a language
   * model, not by a graph author". Its consumers:
   *
   *   - `fetch_url` will NOT attach the run's `Authorization` / `X-User-Id` /
   *     `X-Internal-Key` headers when this flag is set — even for an
   *     allowlisted internal host — because a prompt-injected model that picks
   *     the URL would otherwise be handing itself the platform's
   *     `INTERNAL_SERVICE_KEY` against an arbitrary internal endpoint,
   *     authenticated as the run's user. It is the only tool that attaches
   *     those headers at all.
   *   - `send_webhook` (via `native/_outbound-url`) drops a CALLER-supplied
   *     copy of the same three headers when an untrusted caller aims at an
   *     allowlisted internal host.
   *   - `invoke_graph`, `trigger_automation` and `start_stream_session` stamp
   *     the taint marker into the child run/session they start.
   *   - every URL-taking tool passes it, inverted, as `trusted` to the SSRF
   *     guard, where it gates the `SSRF_ALLOW_HOSTS` escape hatch and nothing
   *     else.
   *
   * # Who sets it
   *
   * - `tool-resolver.ts` `resolveNative` — the neuron tool-use loop. Always
   *   set: the LLM emitted the tool_call, so it chose the URL.
   * - The stream-parser tool executors in `neuronExecutor.ts` and
   *   `toolExecutor.ts`. Always set: those args are parsed out of a model's (or
   *   a remote agent's) streamed stdout.
   * - `toolExecutor.ts` for a graph `tool` step — CONDITIONALLY, decided by
   *   `resolveToolStepTrust` in `lib/tools/caller-trust.ts`.
   * - `invoke_tool` forwards the caller's context unchanged, so the flag
   *   propagates through meta dispatch.
   *
   * # Default, and why a graph `tool` step is not automatically trusted
   *
   * Absent/`false` means "the caller chose these arguments" and internal auth
   * still attaches. Do NOT read that as "graph tool steps are trusted": every
   * parameter of a tool step goes through
   * `renderParameters(config.parameters, state)`, so a step configured as
   * `{ toolName:'fetch_url', parameters:{ url:'{{data.answer}}' } }` puts a
   * fully model-chosen URL in front of this flag — and so does a template that
   * renders to an OBJECT with a `url` inside it, which is the shape
   * `invoke_tool` takes. Nor is the flag inherited across a graph-as-tool
   * boundary — both `tool-resolver`'s `resolveGraph` and the `invoke_graph`
   * native tool start a whole sub-run — so a neuron could otherwise
   * re-escalate through any published sub-graph that fetches a templated URL.
   *
   * `resolveToolStepTrust` closes both: a graph tool step stays trusted only
   * while its URL-bearing parameters are literals the author typed (any
   * templated leaf that renders to a non-scalar counts as a destination), and
   * a step running inside a model-invoked sub-graph is untrusted outright. The
   * still-trusted case is the intended one — a step calling a fixed
   * `https://app.redbtn.io/api/...` URL that needs the run owner's identity,
   * even if its BODY is templated.
   *
   * # Exactly what "inside a model-invoked sub-graph" covers
   *
   * The claim holds only because the taint marker is stamped at every boundary
   * that starts a sub-run from model-chosen arguments, and read at every
   * boundary that continues one. Every such boundary in the tree today, and
   * its status — this is an inventory, not an aspiration:
   *
   *   - `tool-resolver.resolveGraph` — a neuron invoking a published graph as
   *     a tool (`markStateModelDriven`). STAMPED.
   *   - `invoke_graph` — the native tool, when its own caller is untrusted or
   *     its parent run is already tainted; it rides on the child `input`,
   *     because `run()`/`buildInitialState` exposes nothing else. STAMPED.
   *   - `graphExecutor` — copies the marker forward across each nested hop,
   *     including the `inputMapping` branch that rebuilds `data` from empty.
   *     PROPAGATED.
   *   - `trigger_automation` — a model-chosen `automationId` + `input` start a
   *     run through the webapp trigger route. STAMPED into `input`, which the
   *     route spreads into the run's input and therefore into
   *     `state.data.input`.
   *   - `start_stream_session` — a model-chosen `streamId` + `metadata` create
   *     a session. STAMPED into `metadata`, but read the honest caveat in
   *     `start-stream-session.ts`: the webapp stores it as the session's
   *     `triggerData` and does not currently spread `triggerData` into the
   *     input of the runs a session spawns, so today the marker is provenance
   *     and a forward guarantee rather than an active control on that path.
   *
   * And the boundary taint cannot close, stated plainly rather than left to be
   * discovered: `create_graph` + `update_automation` + a CRON trigger. A model
   * can author a graph and point an automation at it; when that automation
   * fires on its own schedule there is no model context in scope to taint, so
   * the run starts trusted. The fix for that is capability-gating the
   * graph-authoring tools, not a marker. Do not read the list above as saying
   * otherwise.
   *
   * Any NEW path that starts a run or sub-run from model-chosen arguments must
   * stamp it too, or this sentence stops being true. New model-facing entry
   * points (the per-run MCP tool bridge, any future CLI/agent surface) MUST set
   * `untrustedCaller: true`.
   *
   * Note that the SSRF guard in `lib/net/ssrf-guard.ts` applies regardless of
   * this flag — trusted callers are trusted with credentials, not with reaching
   * the private network. It covers every tool whose destination is
   * caller-supplied: `fetch_url`, `scrape_url`, `web_search`'s content
   * extraction, `ssh_copy(sourceUrl)`, `send_webhook`, `download_file`,
   * `upload_attachment(url)`, `invoke_function(url)` and
   * `transcribe_audio(audioUrl)`. That list is maintained in the `ssrf-guard`
   * module header; a tool whose URL comes from an env var (`BASE_URL`,
   * `REDRUN_URL`, `STT_URL`, ...) is deliberately not on it.
   */
  untrustedCaller?: boolean;
  /** Trusted hooks supplied by a live session, never read from model arguments. */
  meta?: {
    mintGatewayToken: () => string;
    allow: (source: 'native' | 'gateway', namespace: string, name: string) => boolean;
    prepareNative: (name: string, args: AnyObject) => Promise<AnyObject>;
    /** A voice session can join an existing request once the gateway target is known. */
    claimGatewayCall?: (namespace: string, name: string, args: AnyObject) => boolean;
  };
  listComputers?: () => Promise<Array<{ environmentId: string; name: string; online: boolean }>>;
  /** A graph author chose a caller bearer. Never substitute the run token if it is missing. */
  requireToolAuthorization?: boolean;
  /** Callback for real-time chunk interception (used by stream parsers) */
  onChunk?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  /**
   * Resolved connection credentials from UserConnection.
   * Present when the tool step config specifies connectionId or providerId.
   * Contains auth headers and raw credentials for authenticated API calls.
   */
  credentials?: {
    type: 'api_key' | 'bearer' | 'basic' | 'custom';
    headers: Record<string, string>;
    providerId: string;
    connectionId: string;
    accountInfo?: { email?: string; name?: string; externalId?: string };
  } | null;
}

/**
 * A single MCP content block returned by a native tool.
 *
 * Text blocks are the overwhelming majority. The `image` variant mirrors the
 * MCP `ImageContent` shape (`{ type:'image', data:<base64>, mimeType }`) so a
 * tool like `desktop_screenshot` can hand back a real image the model can see
 * — any consumer that understands image blocks (e.g. an MCP transport, or a
 * future neuron-side passthrough) gets the pixels, while the existing
 * text-first `content[0]` extraction in toolExecutor remains backward
 * compatible. Tools that want the screenshot to land usefully in graph state
 * should ALSO emit a text block (with the base64 / dataUrl + geometry) — see
 * `desktop-screenshot.ts`.
 */
export type NativeMcpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface NativeMcpResult {
  content: NativeMcpContent[];
  isError?: boolean;
  [key: string]: any;
}

export interface NativeToolDefinition {
  /** Human-readable description shown in the UI */
  description: string;
  /** JSON Schema for input validation */
  inputSchema: AnyObject;
  /** Source server name for grouping in UI */
  server?: string;
  /** Resolve a connector once, before the audit, and pin it on a new args object. */
  bindTarget?: (args: AnyObject, context: NativeToolContext) => Promise<{ args: AnyObject; environmentId: string }>;
  /** The actual tool implementation */
  handler: (args: AnyObject, context: NativeToolContext) => Promise<NativeMcpResult>;
  /**
   * Whether this tool may be invoked from outside a graph run — i.e. via
   * `POST /api/v1/tools/:name` and from there as a remote MCP tool through
   * mcp.redbtn.io. Defaults to false. Tools that need a real publisher,
   * runId, abortSignal, in-process filesystem, or live SSH session should
   * leave this false. Tools that are thin proxies in front of the webapp
   * REST API (or pure stateless utilities) should set this true.
   *
   * Centrally enforced via the `MCP_EXPOSED_TOOLS` allowlist below — the
   * `register()` method applies it at registration time, so tool authors
   * do NOT need to touch their tool files when (un)exposing.
   */
  mcpExposed?: boolean;
}

export interface NativeToolInfo {
  name: string;
  description: string;
  inputSchema: AnyObject;
  server: string;
  /** Mirrors NativeToolDefinition.mcpExposed — surfaced so callers (the
   *  webapp's `/api/v1/tools` route) can filter the listing without
   *  re-resolving each tool. */
  mcpExposed: boolean;
}

/**
 * Centralized allowlist of native tools that are safe to invoke from outside
 * a graph run — i.e. through the webapp's `POST /api/v1/tools/:name` route
 * and from there as remote MCP tools through `mcp.redbtn.io/redbtn`.
 *
 * What goes in here:
 *   - tools that are thin proxies in front of webapp REST endpoints
 *     (auth + permission checks happen on the webapp side, not in the tool),
 *   - pure stateless utilities that don't touch run state.
 *
 * What stays OUT:
 *   - tools that need a real publisher / runId / abortSignal,
 *   - tools that read/write the worker's local filesystem,
 *   - long-lived SSH sessions,
 *   - the meta pack (list_available_tools, get_tool_schema, invoke_tool —
 *     they enable infinite indirection from outside),
 *   - worker-internal log / function-invoke tools.
 *
 * Adding a new tool: drop the name in here and ship. The webapp's
 * `/api/v1/tools` route will pick it up automatically. No gateway or
 * webapp changes required.
 */
export const MCP_EXPOSED_TOOLS: ReadonlySet<string> = new Set([
  // ── Conversations ──
  'list_conversations',
  'read_conversation',
  'get_conversation',
  'get_conversation_metadata',
  'get_conversation_summary',
  'get_messages',
  'create_conversation',
  'delete_conversation',
  'set_conversation_title',
  'add_participant',
  'list_participants',
  'list_threads',
  'create_thread',

  // ── Libraries / RAG ──
  'list_libraries',
  'create_library',
  'update_library',
  'delete_library',
  'search_all_libraries',
  'search_documents',
  'add_document',
  'get_document',
  'list_documents',
  'update_document',
  'delete_document',
  'reprocess_document',
  'upload_to_library',
  'upload_attachment',

  // ── Global State ──
  'list_namespaces',
  'list_global_state',
  'get_global_state',
  'get_global_schema',
  'set_global_state',
  'state_patch',
  'state_atomic',
  'delete_global_state',
  'delete_namespace',

  // ── State Records (per-record store under a namespace) ──
  'create_state_record',
  'get_state_record',
  'query_state_records',
  'update_state_record',
  'delete_state_record',

  // ── Automations ──
  'list_automations',
  'get_automation',
  'enable_automation',
  'disable_automation',
  'update_automation',
  'trigger_automation',

  // ── Graphs ──
  'list_graphs',
  'get_graph',
  'create_graph',
  'update_graph',
  'graph_patch',
  'delete_graph',
  'fork_graph',
  'publish_graph',
  'get_graph_compile_log',
  'validate_graph_config',
  'invoke_graph',

  // ── Nodes ──
  'list_nodes',
  'get_node',
  'create_node',
  'update_node',
  'node_patch',
  'delete_node',
  'fork_node',

  // ── Neurons ──
  'create_neuron',
  'update_neuron',
  'delete_neuron',
  'fork_neuron',

  // ── Streams ──
  'create_stream',
  'update_stream',
  'delete_stream',
  'start_stream_session',
  'end_stream_session',
  'get_stream_session',
  'list_stream_sessions',

  // ── Runs ──
  'get_recent_runs',
  'get_run',
  'get_run_logs',
  'cancel_run',

  // ── Tasks ──
  'task_create',
  'task_complete',
  'task_get',
  'task_list',
  'task_update',

  // ── Stateless utilities ──
  'now',
  'generate_id',
  'regex_match',
  'strip_formatting',
  'json_query',
  'extract_thinking',
  'count_tokens',
  'fetch_url',
  'scrape_url',
  'web_search',
  'parse_document',

  // ── Messaging ──
  'send_email',
  'send_webhook',
  'download_file',

  // ── Voice ──
  'synthesize_speech',
  'transcribe_audio',
  'tts_synthesize',
]);

const unmappedToolCalls: Map<string, number> = new Map();

/** Increment and record an unmapped tool call metric. */
export function recordUnmappedToolCall(name: string): number {
  const current = unmappedToolCalls.get(name) ?? 0;
  const next = current + 1;
  unmappedToolCalls.set(name, next);
  return next;
}

/** Get a snapshot of unmapped tool call metrics. */
export function getUnmappedToolCallMetrics(): Record<string, number> {
  return Object.fromEntries(unmappedToolCalls.entries());
}

/** Reset unmapped tool call metrics (for testing). */
export function resetUnmappedToolCallMetrics(): void {
  unmappedToolCalls.clear();
}

export class NativeToolRegistry {
  private tools: Map<string, NativeToolDefinition> = new Map();

  /**
   * Register a native tool definition.
   * The name must match what graphs use in their toolName step config.
   *
   * The MCP-exposure flag is sourced from `MCP_EXPOSED_TOOLS` (a per-name
   * allowlist) at registration time, UNLESS the definition itself already
   * sets `mcpExposed` explicitly. That lets tool authors override the
   * default in either direction from their tool file when there's a
   * tool-specific reason to do so — but the default path is the
   * centralized list, which is what we audit.
   */
  register(name: string, definition: NativeToolDefinition): void {
    if (definition.mcpExposed === undefined) {
      definition.mcpExposed = MCP_EXPOSED_TOOLS.has(name);
    }
    this.tools.set(name, definition);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): NativeToolDefinition | undefined {
    return this.tools.get(name);
  }

  /**
   * List all registered native tools in MCP-compatible format.
   * Pass `{ mcpExposedOnly: true }` to get only the tools that are safe
   * to invoke from outside a graph run.
   */
  listTools(opts: { mcpExposedOnly?: boolean } = {}): NativeToolInfo[] {
    const out: NativeToolInfo[] = [];
    for (const [name, def] of this.tools.entries()) {
      if (opts.mcpExposedOnly && !def.mcpExposed) continue;
      out.push({
        name,
        description: def.description,
        inputSchema: def.inputSchema,
        server: def.server || 'system',
        mcpExposed: def.mcpExposed === true,
      });
    }
    return out;
  }

  /**
   * Invoke a native tool handler with the given args and context.
   *
   * # Data-permissions gate (fail-closed)
   *
   * Before dispatching, we enforce the run's capability profile for DATA tools
   * (State + Knowledge). This is the chokepoint native tool calls pass through
   * — the universal-node tool executor, the neuron-driven tool-resolver, and
   * the stream-parser tool executors in `toolExecutor`/`neuronExecutor` all
   * call `callTool` — so it's the right place to gate.
   *
   * **Never call `def.handler(...)` directly.** Doing so skips
   * `enforceToolCapability` AND `runExecGuard` (exec kill switch,
   * `EXEC_RATE_MAX`, fail-closed audit) for that call. Two call sites used to,
   * and a parser-dispatched `run_command` ran completely ungated as a result.
   * Meta dispatch (invoke_tool) passes through the same checks.
   *
   * Semantics:
   *   - Unprofiled run (no `capabilityProfile` on the run context) → unchanged
   *     behavior, fully unrestricted (backward compatible).
   *   - Non-data tool → never gated.
   *   - Profiled run + data tool addressing outside its grant → DENIED. We
   *     return a model-readable `isError` result instead of throwing, so the
   *     LLM can adapt rather than crashing the run.
   */
  async callTool(name: string, args: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    try {
      // A desktop requires the original agent invocation or an authenticated
      // stream. Re-entering a run by its dispatcher ID would lose that distinction.
      if (name === 'private_desktop') return await withToolPass(() => this.dispatch(name, args, context));
      // The gateway pair must not use the legacy { state } server-handler shortcut.
      const gateway = name === 'search_tools' || name === 'call_tool';
      const dispatcher = gateway ? { runId: context.runId, publisher: context.publisher } : context;
      return await withToolPass(() => withDispatcher(dispatcher, () => {
        if (gateway && !runIdentity()) throw new RunAccessError('No trusted gateway caller available.');
        // Native handlers also use context.runId directly. Keep it aligned
        // with the invocation that supplied the identity and permissions.
        const runId = currentInvocation()?.run.runId;
        return this.dispatch(name, args, runId && runId !== context.runId ? { ...context, runId } : context);
      }));
    } catch (err) {
      if (err instanceof RunAccessError) return { isError: true, content: [{ type: 'text', text: err.message }] };
      throw err;
    }
  }

  private async dispatch(name: string, args: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Native tool not found: ${name}`);

    if (name === 'private_desktop') {
      const verified = privateDesktopContext(context);
      if (!verified) {
        return { content: [{ type: 'text', text: 'A private desktop requires an active, authenticated agent.' }], isError: true };
      }
      context = verified;
    }

    // Surface a log/metric when a tool call reaches the registry unmapped in DATA_TOOL_RULES
    if (!isDataTool(name)) {
      recordUnmappedToolCall(name);
      console.warn(`[NativeRegistry] tool call unmapped in DATA_TOOL_RULES: tool=${name}`);
    }

    const loans = environmentLoans();
    if (currentInvocation()?.loans && !loans) throw new RunAccessError('Environment access ended.');
    if (['invoke_graph', 'trigger_automation', 'call_automation', 'workspace_task'].includes(name) &&
        (args?.use !== undefined || args?.input?.use !== undefined)) {
      throw new RunAccessError('Only a direct owner request can lend Environments.');
    }
    if (name === 'workspace_copy' && !loans) {
      return { isError: true, content: [{ type: 'text', text: 'Copy requires a machine lent to this run.' }] };
    }

    // These two tools inherit a preflight environment when omitted. Pin that
    // default before capability matching and audit so both inspect the exact
    // address used by the handler, including delegated/shared checkouts.
    if (!loans?.tools.includes(name) && (name === 'run_command' || name === 'view_image') && !(typeof args?.environmentId === 'string' && args.environmentId)) {
      const id = context?.state?.data?.environmentId || (name === 'view_image' ? context?.state?.parameters?.environmentId : undefined);
      if (typeof id === 'string' && id) args = { ...args, environmentId: id };
    }
    // Match the file reader's selection from state before gating and audit.
    if (name === 'save_file_to_library') {
      const pinnedEnv = resolvePinnedEnvironmentId(context?.state);
      args = { ...(args ?? {}) };
      if (pinnedEnv) args.environmentId = pinnedEnv;
      else delete args.environmentId;
    }

    const resource = getDataToolRule(name)?.resource;
    if (loans && resource && ['computer', 'exec', 'browser', 'device'].includes(resource)) {
      try {
        const target = loans.target(name, args ?? {}, context);
        if (target) {
          const signals = [loans.run.controller.signal, currentInvocation()?.scopeSignal, context.abortSignal]
            .filter((s): s is AbortSignal => !!s);
          return await loanConnector.run({ target, signal: AbortSignal.any(signals), loanId: loans.loanId },
            () => this.invoke(name, args, context, tool, loans, target));
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : 'Environment unavailable.' }] };
      }
    }
    return this.invoke(name, args, context, tool, loans);
  }

  private async invoke(name: string, args: AnyObject, context: NativeToolContext, tool: NativeToolDefinition,
    loans?: EnvironmentLoans, target?: LoanTarget): Promise<NativeMcpResult> {
    // Capability enforcement. Wrapped defensively: a failure to RESOLVE the
    // profile (lookup throws) must never crash an otherwise-valid call, but a
    // genuine DENY (CapabilityDeniedError) must be surfaced to the model.
    try {
      const base = getCapabilityProfile(context?.state);
      const profile = loans && target ? loans.profile(base, target) : base;
      // Workspace tools name their target only through the run (its checkouts,
      // the PRs it shipped) or Mongo (an existing workspace's id), so their
      // address is resolved here, before the synchronous gate. null for every
      // other tool (the rule's own extract runs). A resolution failure must not
      // reach the fail-open catch below: it falls back to the rule's own
      // synchronous address, which is never wider.
      let resolved: Awaited<ReturnType<typeof resolveWorkspaceToolAddress>> = null;
      if (profile) {
        try {
          resolved = await resolveWorkspaceToolAddress(name, args ?? {}, context);
        } catch (resolveErr) {
          console.warn(`[NativeRegistry] workspace address resolution failed for tool=${name}:`, resolveErr);
          resolved = null;
        }
      }
      // ALWAYS call enforce (even when unprofiled): data resources short-circuit
      // to allow on a null profile (back-compat), but exec/computer are
      // FAIL-CLOSED and MUST be denied on an unprofiled run — so the null case
      // has to reach enforce. (Previously this was `if (profile)`, which skipped
      // enforcement entirely for unprofiled runs and defeated fail-closed.)
      enforceToolCapability(profile ?? null, name, args ?? {}, resolved ?? undefined);
    } catch (err) {
      if (err instanceof RunAccessError) throw err;
      if (err instanceof CapabilityDeniedError) {
        if (err.resource === 'elements') {
          return { isError: true, content: [{ type: 'text', text: 'Use only the Elements mode granted to this conversation.' }] };
        }
        // SHADOW (Goal 3): during migration, a would-be exec/computer DENY is
        // logged + audited but NOT enforced (the tool runs), so previously-ungated
        // exec users aren't broken while we enumerate + grant them. Data denials
        // (already live in prod) are ALWAYS enforced — shadow only relaxes the new
        // fail-closed exec/computer resources.
        const shadow =
          name !== 'private_desktop' && process.env.PERMISSIONS_SHADOW === 'true' && isFailClosedResource(err.resource) &&
          !loans;
        console.warn(
          `[NativeRegistry] capability ${shadow ? 'SHADOW-' : ''}DENY: tool=${name} ` +
            `resource=${err.resource} action=${err.action} address=${err.address} profile=${err.profileName}`,
        );
        // Durable audit: fire-and-forget POST to the webapp. NEVER blocks/throws.
        persistDenial(context, name, err);
        if (!shadow) {
          return {
            content: [{ type: 'text', text: `Error: ${err.message}` }],
            isError: true,
          };
        }
        // shadow: record the would-block, then fall through to run the handler.
        void auditAttempt(context, name, err.resource, err.action, err.address, 'blocked', 'shadow_capability');
      }
      else {
        if (loans) return { isError: true, content: [{ type: 'text', text: 'Could not verify the run grant.' }] };
        if (tool.server === 'elements') {
          return { isError: true, content: [{ type: 'text', text: 'Check the Elements grant before trying again.' }] };
        }
        if (name === 'private_desktop') {
          return { content: [{ type: 'text', text: 'Could not verify the private desktop grant.' }], isError: true };
        }
        // Any non-deny error in the gate is fail-OPEN for availability — the gate
        // never breaks a call it couldn't even evaluate. (Resolution errors are
        // not a security boundary; the boundary is a real CapabilityDeniedError.)
        console.warn(`[NativeRegistry] capability check errored for tool=${name} (allowing):`, err);
      }
    }

    // Exec runtime gates (kill switch / rate limit / fail-closed audit) — runs
    // AFTER the capability check, only for exec/computer/environment tools.
    let address: string | undefined;
    if (isGuardedExecTool(name)) {
      try {
        if (tool.bindTarget) {
          try {
            const bound = await tool.bindTarget(args ?? {}, context);
            args = bound.args;
            address = bound.environmentId;
            if (target && address !== target.environmentId) throw new Error('The Environment changed.');
          } catch (err) {
            // A resolver may describe other machines in an ambiguity error.
            // Only the guarded list tools may disclose their names, so the
            // message goes to the server log and the model gets a fixed text.
            console.warn(`[NativeRegistry] connector binding failed: tool=${name} error=${err instanceof Error ? err.message : String(err)}`);
            const text = isTargetError(err)
              ? 'Error: Could not verify a unique connector. Choose one environment from the list.'
              : 'Error: The connector check could not be completed because of a server-side problem, so the action was not run. This does not mean the chosen environment is wrong. Try again, and report the problem if it continues.';
            return { content: [{ type: 'text', text }], isError: true };
          }
        }
        const visible = await runExecGuard(context, name, args ?? {}, address);
        if (visible) args = withVisibility(args ?? {}, visible);
      } catch (err) {
        if (err instanceof ExecBlockedError) {
          console.warn(
            `[NativeRegistry] exec BLOCKED: tool=${name} code=${err.code} ` +
              `resource=${err.resource} address=${err.address}`,
          );
          // A policy refusal has already been persisted as a blocked attempt.
          if (err.code !== 'environment_access_denied') void auditAttempt(
            context, name, err.resource,
            getDataToolRule(name)?.action ?? 'execute', err.address, 'blocked', err.code,
          );
          return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
        }
        // Any UNEXPECTED guard error is fail-closed for these high-risk tools.
        console.warn(`[NativeRegistry] exec guard errored for tool=${name} (denying, fail-closed):`, err);
        return {
          content: [{ type: 'text', text: 'Error: exec guard failed; denied (fail-closed).' }],
          isError: true,
        };
      }
    }

    const resource = getDataToolRule(name)?.resource;
    const screen = resource === 'computer' || resource === 'browser' || resource === 'device';
    const execute = async () => {
      if ((loans && environmentLoans() !== loans) || ((loans || screen) && context.abortSignal?.aborted)) {
        throw new RunAccessError('Environment access ended.');
      }
      if (target && loans) loans.record(target, name, args);
      return tool.handler(args, context);
    };
    // Bind aliases first. Standing grants, loans and sessions all contend
    // for the very same canonical Environment, across all workers.
    const id = target?.environmentId ?? address ?? (resource === 'device' ? args?.device : args?.environmentId);
    if (!target && (!screen || name === 'private_desktop' || !id)) return execute();
    try {
      if (target && loans) return await loans.turns.use(id, target.name || id, screen, execute);
      return await withInteractiveTurn(id, execute, context.abortSignal);
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : 'Environment unavailable.' }] };
    }
  }
}

// =============================================================================
// Singleton
// =============================================================================

let _instance: NativeToolRegistry | null = null;

/**
 * Get the shared NativeToolRegistry singleton.
 * Lazily registers all built-in native tools on first call.
 */
export function getNativeRegistry(): NativeToolRegistry {
  if (!_instance) {
    _instance = new NativeToolRegistry();
    registerBuiltinTools(_instance);
  }
  return _instance;
}

/**
 * Register all built-in native tools.
 * Add new tools here as they are implemented.
 */
function registerBuiltinTools(registry: NativeToolRegistry): void {
  registerElements(registry);
  registry.register('workspace_copy', workspaceCopy);
  registry.register('search_tools', searchTools);
  registry.register('call_tool', callTool);
  try {
    // SSH Shell — requires ssh2 package
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sshShell = require('./native/ssh-shell.js');
    registry.register('ssh_shell', sshShell);
    console.log('[NativeRegistry] Registered built-in tool: ssh_shell');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register ssh_shell:', msg);
  }

  try {
    // Invoke Function — async RedRun function invocation with polling
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const invokeFunction = require('./native/invoke-function.js');
    registry.register('invoke_function', invokeFunction);
    console.log('[NativeRegistry] Registered built-in tool: invoke_function');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register invoke_function:', msg);
  }

  try {
    // SSH Copy — SFTP file transfer with Knowledge Library integration
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sshCopy = require('./native/ssh-copy.js');
    registry.register('ssh_copy', sshCopy);
    console.log('[NativeRegistry] Registered built-in tool: ssh_copy');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register ssh_copy:', msg);
  }

  try {
    // Store Message — persist messages to Redis + MongoDB (ported from context-sse.ts)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const storeMessage = require('./native/store-message.js');
    registry.register('store_message', storeMessage);
    console.log('[NativeRegistry] Registered built-in tool: store_message');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register store_message:', msg);
  }

  try {
    // Get Context — build formatted conversation context for LLM (ported from context-sse.ts)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getContext = require('./native/get-context.js');
    registry.register('get_context_history', getContext);
    console.log('[NativeRegistry] Registered built-in tool: get_context_history');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_context_history:', msg);
  }

  try {
    // Search Documents — semantic vector search (ported from rag-sse.ts)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const searchDocuments = require('./native/search-documents.js');
    registry.register('search_documents', searchDocuments);
    console.log('[NativeRegistry] Registered built-in tool: search_documents');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register search_documents:', msg);
  }

  try {
    // Add Document — chunk, embed, store in ChromaDB (ported from rag-sse.ts)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const addDocument = require('./native/add-document.js');
    registry.register('add_document', addDocument);
    console.log('[NativeRegistry] Registered built-in tool: add_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register add_document:', msg);
  }

  try {
    // Fetch URL — HTTP requests with full REST support (GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fetchUrl = require('./native/fetch-url.js');
    registry.register('fetch_url', fetchUrl);
    console.log('[NativeRegistry] Registered built-in tool: fetch_url');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register fetch_url:', msg);
  }

  try {
    // Push Message — send messages to conversation streams in real-time
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pushMessage = require('./native/push-message.js');
    registry.register('push_message', pushMessage);
    console.log('[NativeRegistry] Registered built-in tool: push_message');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register push_message:', msg);
  }

  try {
    // Alert Desktop — push an OS notification + spoken TTS alert to one targeted
    // desktop machine (redAgent) via Redis pub/sub
    // (channel desktop:cmd:{userId}:{installId}). Relayed by the webapp
    // /ws/desktop gateway.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const alertDesktop = require('./native/alert-desktop.js');
    registry.register('alert_desktop', alertDesktop.default || alertDesktop);
    console.log('[NativeRegistry] Registered built-in tool: alert_desktop');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register alert_desktop:', msg);
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const guest = require('./native/private-desktop.js');
    registry.register('private_desktop', guest.default || guest);
  } catch (error) {
    console.error('[NativeRegistry] Failed to register private_desktop:', error);
  }

  try {
    // Desktop computer-use pack — screenshot + mouse/keyboard control of the
    // calling user's targeted desktop (redAgent), driven over Redis
    // request→reply (desktop:cmd:{userId}:{installId} → desktop:reply:{id})
    // through the webapp /ws/desktop gateway.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const desktop = require('./native/desktop-computer.js');
    registry.register('desktop_screenshot', desktop.desktopScreenshot);
    registry.register('desktop_click', desktop.desktopClick);
    registry.register('desktop_move', desktop.desktopMove);
    registry.register('desktop_type', desktop.desktopType);
    registry.register('desktop_key', desktop.desktopKey);
    registry.register('desktop_scroll', desktop.desktopScroll);
    registry.register('desktop_screen_info', desktop.desktopScreenInfo);
    registry.register('desktop_exec', desktop.desktopExec);
    registry.register('desktop_settings', desktop.desktopSettings);
    registry.register('desktop_list', desktop.desktopList);
    registry.register('desktop_ping', desktop.desktopPing);
    registry.register('desktop_read_text', desktop.desktopReadText);
    registry.register('desktop_find_text', desktop.desktopFindText);
    registry.register('desktop_click_text', desktop.desktopClickText);
    registry.register('desktop_wait_for', desktop.desktopWaitFor);
    registry.register('desktop_find_image', desktop.desktopFindImage);
    registry.register('desktop_hover', desktop.desktopHover);
    registry.register('desktop_drag', desktop.desktopDrag);
    registry.register('desktop_batch', desktop.desktopBatch);
    registry.register('desktop_list_windows', desktop.desktopListWindows);
    console.log(
      '[NativeRegistry] Registered built-in tools: desktop_screenshot, desktop_click, desktop_move, desktop_type, desktop_key, desktop_scroll, desktop_screen_info, desktop_exec, desktop_settings, desktop_list, desktop_list_windows, desktop_ping, desktop_read_text, desktop_find_text, desktop_click_text, desktop_wait_for, desktop_find_image, desktop_hover, desktop_drag, desktop_batch',
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register desktop computer-use tools:', msg);
  }

  try {
    // Browser pack — tabs / snapshot / read / screenshot / navigation / input /
    // evaluate / console / network / upload / locks on the calling user's
    // targeted browser (redbtn browser extension), driven over Redis
    // request→reply (desktop:cmd:{userId}:{installId} → desktop:reply:{id})
    // through the webapp /ws/desktop gateway, kind:'browser'.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const browser = require('./native/browser-tools.js');
    registry.register('browser_list', browser.browserList);
    registry.register('browser_tabs', browser.browserTabs);
    registry.register('browser_snapshot', browser.browserSnapshot);
    registry.register('browser_read', browser.browserRead);
    registry.register('browser_screenshot', browser.browserScreenshot);
    registry.register('browser_navigate', browser.browserNavigate);
    registry.register('browser_click', browser.browserClick);
    registry.register('browser_drag', browser.browserDrag);
    registry.register('browser_mouse', browser.browserMouse);
    registry.register('browser_gamepad', browser.browserGamepad);
    registry.register('browser_input_script', browser.browserInputScript);
    registry.register('browser_resize', browser.browserResize);
    registry.register('browser_type', browser.browserType);
    registry.register('browser_press_key', browser.browserPressKey);
    registry.register('browser_hover', browser.browserHover);
    registry.register('browser_scroll', browser.browserScroll);
    registry.register('browser_select', browser.browserSelect);
    registry.register('browser_fill_form', browser.browserFillForm);
    registry.register('browser_wait_for', browser.browserWaitFor);
    registry.register('browser_dialog', browser.browserDialog);
    registry.register('browser_evaluate', browser.browserEvaluate);
    registry.register('browser_console', browser.browserConsole);
    registry.register('browser_network', browser.browserNetwork);
    registry.register('browser_network_body', browser.browserNetworkBody);
    registry.register('browser_frames', browser.browserFrames);
    registry.register('browser_upload', browser.browserUpload);
    registry.register('browser_acquire_lock', browser.browserAcquireLock);
    registry.register('browser_release_lock', browser.browserReleaseLock);
    registry.register('browser_reload', browser.browserReload);
    registry.register('browser_record_start', browser.browserRecordStart);
    registry.register('browser_record_status', browser.browserRecordStatus);
    registry.register('browser_record_stop', browser.browserRecordStop);
    console.log(
      '[NativeRegistry] Registered built-in tools: browser_list, browser_tabs, browser_snapshot, browser_read, browser_screenshot, browser_navigate, browser_click, browser_type, browser_press_key, browser_mouse, browser_gamepad, browser_input_script, browser_hover, browser_scroll, browser_select, browser_fill_form, browser_wait_for, browser_dialog, browser_evaluate, browser_console, browser_network, browser_network_body, browser_frames, browser_upload, browser_acquire_lock, browser_release_lock, browser_reload, browser_record_start, browser_record_status, browser_record_stop',
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register browser tools:', msg);
  }

  try {
    // The user's own hardware devices, over the same relay, kind:'device'.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DEVICE_TOOLS } = require('./native/device-tools.js');
    for (const [name, def] of Object.entries(DEVICE_TOOLS)) registry.register(name, def as NativeToolDefinition);
    console.log(`[NativeRegistry] Registered built-in tools: ${Object.keys(DEVICE_TOOLS).join(', ')}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register device tools:', msg);
  }

  try {
    // Push Stream Event — ephemeral status events to a Stream session's UI
    // (no conversation-history pollution, separate from terminal run results)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pushStreamEvent = require('./native/push-stream-event.js');
    registry.register('push_stream_event', pushStreamEvent);
    console.log('[NativeRegistry] Registered built-in tool: push_stream_event');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register push_stream_event:', msg);
  }

  try {
    // Upload Attachment — upload files to the attachment store and publish to run stream
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const uploadAttachment = require('./native/upload-attachment.js');
    registry.register('upload_attachment', uploadAttachment);
    console.log('[NativeRegistry] Registered built-in tool: upload_attachment');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register upload_attachment:', msg);
  }

  // ─── Voice pack (TOOL-HANDOFF.md §4.5) ────────────────────────────────────
  try {
    // Synthesize Speech — consolidated TTS (Kokoro default + Gemini fallback)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const synthesizeSpeech = require('./native/synthesize-speech.js');
    registry.register('synthesize_speech', synthesizeSpeech.default || synthesizeSpeech);
    console.log('[NativeRegistry] Registered built-in tool: synthesize_speech');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register synthesize_speech:', msg);
  }

  try {
    // Transcribe Audio — Whisper STT proxy (base64 OR audioUrl input)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const transcribeAudio = require('./native/transcribe-audio.js');
    registry.register('transcribe_audio', transcribeAudio.default || transcribeAudio);
    console.log('[NativeRegistry] Registered built-in tool: transcribe_audio');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register transcribe_audio:', msg);
  }

  try {
    // TTS Synthesize — DEPRECATED alias for synthesize_speech (provider=gemini).
    // Kept registered for one engine version so existing graphs keep working.
    // Removed in the follow-up PR.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ttsSynthesize = require('./native/tts-synthesize.js');
    registry.register('tts_synthesize', ttsSynthesize.default || ttsSynthesize);
    console.log('[NativeRegistry] Registered built-in tool: tts_synthesize (alias for synthesize_speech)');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register tts_synthesize:', msg);
  }

  try {
    // Get Recent Runs — read recent runEvents archive entries as a context source
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getRecentRuns = require('./native/get-recent-runs.js');
    registry.register('get_recent_runs', getRecentRuns);
    console.log('[NativeRegistry] Registered built-in tool: get_recent_runs');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_recent_runs:', msg);
  }

  try {
    // Web Search — Google Custom Search API (ported from web-sse.ts)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const webSearch = require('./native/web-search.js');
    registry.register('web_search', webSearch.default || webSearch);
    console.log('[NativeRegistry] Registered built-in tool: web_search');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register web_search:', msg);
  }

  try {
    // Scrape URL — fetch + smart-extract main readable content (ported from web-sse.ts)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const scrapeUrl = require('./native/scrape-url.js');
    registry.register('scrape_url', scrapeUrl.default || scrapeUrl);
    console.log('[NativeRegistry] Registered built-in tool: scrape_url');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register scrape_url:', msg);
  }

  // ─── Global-state pack (TOOL-HANDOFF.md §4.2) ─────────────────────────────
  try {
    // Get Global State — read a single namespace value
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getGlobalState = require('./native/get-global-state.js');
    registry.register('get_global_state', getGlobalState.default || getGlobalState);
    console.log('[NativeRegistry] Registered built-in tool: get_global_state');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_global_state:', msg);
  }

  try {
    // Get Global Schema — read schema metadata from a namespace
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getGlobalSchema = require('./native/get-global-schema.js');
    registry.register('get_global_schema', getGlobalSchema.default || getGlobalSchema);
    console.log('[NativeRegistry] Registered built-in tool: get_global_schema');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_global_schema:', msg);
  }

  try {
    // Set Global State — write a single namespace value (with optional TTL)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const setGlobalState = require('./native/set-global-state.js');
    registry.register('set_global_state', setGlobalState.default || setGlobalState);
    console.log('[NativeRegistry] Registered built-in tool: set_global_state');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register set_global_state:', msg);
  }

  try {
    // State Patch — JSON-patch ops list on an existing value, no full rewrite
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const statePatch = require('./native/state-patch.js');
    registry.register('state_patch', statePatch.default || statePatch);
    console.log('[NativeRegistry] Registered built-in tool: state_patch');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register state_patch:', msg);
  }

  try {
    // State Atomic — race-free setIfAbsent / heartbeat / release /
    // compareAndSet / increment on one key (locks, claims, counters, caps)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const stateAtomic = require('./native/state-atomic.js');
    registry.register('state_atomic', stateAtomic.default || stateAtomic);
    console.log('[NativeRegistry] Registered built-in tool: state_atomic');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register state_atomic:', msg);
  }

  try {
    // Delete Global State — delete a single namespace key
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteGlobalState = require('./native/delete-global-state.js');
    registry.register('delete_global_state', deleteGlobalState.default || deleteGlobalState);
    console.log('[NativeRegistry] Registered built-in tool: delete_global_state');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_global_state:', msg);
  }

  try {
    // List Global State — return all key/value pairs in a namespace
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listGlobalState = require('./native/list-global-state.js');
    registry.register('list_global_state', listGlobalState.default || listGlobalState);
    console.log('[NativeRegistry] Registered built-in tool: list_global_state');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_global_state:', msg);
  }

  try {
    // List Namespaces — list every namespace the caller can access
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listNamespaces = require('./native/list-namespaces.js');
    registry.register('list_namespaces', listNamespaces.default || listNamespaces);
    console.log('[NativeRegistry] Registered built-in tool: list_namespaces');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_namespaces:', msg);
  }

  try {
    // Delete Namespace — delete an entire namespace and all keys (owner-only)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteNamespace = require('./native/delete-namespace.js');
    registry.register('delete_namespace', deleteNamespace.default || deleteNamespace);
    console.log('[NativeRegistry] Registered built-in tool: delete_namespace');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_namespace:', msg);
  }

  // ─── State Records pack ───────────────────────────────────────────────────
  // The append-and-query half of Global State: one doc per record, individually
  // searchable, no shared size ceiling. Additive — the key-value tools above are
  // unchanged, and a namespace can use both. See webapp docs/state-records.md.
  for (const [name, file] of [
    ['create_state_record', './native/create-state-record.js'],
    ['get_state_record', './native/get-state-record.js'],
    ['query_state_records', './native/query-state-records.js'],
    ['update_state_record', './native/update-state-record.js'],
    ['delete_state_record', './native/delete-state-record.js'],
  ] as const) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(file);
      registry.register(name, mod.default || mod);
      console.log(`[NativeRegistry] Registered built-in tool: ${name}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[NativeRegistry] Failed to register ${name}:`, msg);
    }
  }

  // ─── Conversation pack (TOOL-HANDOFF.md §4.3) ─────────────────────────────
  try {
    // Create Conversation — POST /api/v1/conversations
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createConversation = require('./native/create-conversation.js');
    registry.register('create_conversation', createConversation.default || createConversation);
    console.log('[NativeRegistry] Registered built-in tool: create_conversation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_conversation:', msg);
  }

  try {
    // List Conversations — GET /api/v1/conversations
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listConversations = require('./native/list-conversations.js');
    registry.register('list_conversations', listConversations.default || listConversations);
    console.log('[NativeRegistry] Registered built-in tool: list_conversations');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_conversations:', msg);
  }

  try {
    // Get Conversation — GET /api/v1/conversations/:id
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getConversation = require('./native/get-conversation.js');
    registry.register('get_conversation', getConversation.default || getConversation);
    console.log('[NativeRegistry] Registered built-in tool: get_conversation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_conversation:', msg);
  }

  try {
    // Get Messages — GET /api/v1/conversations/:id/messages (replaces MCP get_messages)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getMessages = require('./native/get-messages.js');
    registry.register('get_messages', getMessages.default || getMessages);
    console.log('[NativeRegistry] Registered built-in tool: get_messages');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_messages:', msg);
  }

  try {
    // Get Conversation Metadata — projection from GET /api/v1/conversations/:id
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getConversationMetadata = require('./native/get-conversation-metadata.js');
    registry.register(
      'get_conversation_metadata',
      getConversationMetadata.default || getConversationMetadata,
    );
    console.log('[NativeRegistry] Registered built-in tool: get_conversation_metadata');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_conversation_metadata:', msg);
  }

  try {
    // Get Conversation Summary — GET /api/v1/conversations/:id/summary
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getConversationSummary = require('./native/get-conversation-summary.js');
    registry.register(
      'get_conversation_summary',
      getConversationSummary.default || getConversationSummary,
    );
    console.log('[NativeRegistry] Registered built-in tool: get_conversation_summary');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_conversation_summary:', msg);
  }

  try {
    // Set Conversation Title — PATCH /api/v1/conversations/:id { title }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const setConversationTitle = require('./native/set-conversation-title.js');
    registry.register(
      'set_conversation_title',
      setConversationTitle.default || setConversationTitle,
    );
    console.log('[NativeRegistry] Registered built-in tool: set_conversation_title');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register set_conversation_title:', msg);
  }

  try {
    // Delete Conversation — PATCH (archive) or DELETE (hard) /api/v1/conversations/:id
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteConversation = require('./native/delete-conversation.js');
    registry.register('delete_conversation', deleteConversation.default || deleteConversation);
    console.log('[NativeRegistry] Registered built-in tool: delete_conversation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_conversation:', msg);
  }

  try {
    // List Threads — GET /api/v1/conversations/:id/threads
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listThreads = require('./native/list-threads.js');
    registry.register('list_threads', listThreads.default || listThreads);
    console.log('[NativeRegistry] Registered built-in tool: list_threads');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_threads:', msg);
  }

  try {
    // Create Thread — POST /api/v1/conversations/:id/threads (+ optional first message)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createThread = require('./native/create-thread.js');
    registry.register('create_thread', createThread.default || createThread);
    console.log('[NativeRegistry] Registered built-in tool: create_thread');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_thread:', msg);
  }

  try {
    // List Participants — GET /api/v1/conversations/:id/participants
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listParticipants = require('./native/list-participants.js');
    registry.register('list_participants', listParticipants.default || listParticipants);
    console.log('[NativeRegistry] Registered built-in tool: list_participants');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_participants:', msg);
  }

  try {
    // Add Participant — POST /api/v1/conversations/:id/participants by userId
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const addParticipant = require('./native/add-participant.js');
    registry.register('add_participant', addParticipant.default || addParticipant);
    console.log('[NativeRegistry] Registered built-in tool: add_participant');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register add_participant:', msg);
  }

  // ─── Library pack (TOOL-HANDOFF.md §4.4) ──────────────────────────────────
  // `add_document` and `search_documents` are already registered above (the
  // existing rag-sse ports). The pack adds 12 net-new tools and consolidates
  // `library_write` into `add_document` (which now accepts content + fileBase64).
  try {
    // Search All Libraries — fan-out semantic search across every accessible library
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const searchAllLibraries = require('./native/search-all-libraries.js');
    registry.register(
      'search_all_libraries',
      searchAllLibraries.default || searchAllLibraries,
    );
    console.log('[NativeRegistry] Registered built-in tool: search_all_libraries');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register search_all_libraries:', msg);
  }

  try {
    // List Libraries — GET /api/v1/libraries
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listLibraries = require('./native/list-libraries.js');
    registry.register('list_libraries', listLibraries.default || listLibraries);
    console.log('[NativeRegistry] Registered built-in tool: list_libraries');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_libraries:', msg);
  }

  try {
    // Create Library — POST /api/v1/libraries
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createLibrary = require('./native/create-library.js');
    registry.register('create_library', createLibrary.default || createLibrary);
    console.log('[NativeRegistry] Registered built-in tool: create_library');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_library:', msg);
  }

  try {
    // Update Library — PATCH /api/v1/libraries/:libraryId
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateLibrary = require('./native/update-library.js');
    registry.register('update_library', updateLibrary.default || updateLibrary);
    console.log('[NativeRegistry] Registered built-in tool: update_library');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register update_library:', msg);
  }

  try {
    // Delete Library — archive by default; permanent=true purges
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteLibrary = require('./native/delete-library.js');
    registry.register('delete_library', deleteLibrary.default || deleteLibrary);
    console.log('[NativeRegistry] Registered built-in tool: delete_library');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_library:', msg);
  }

  try {
    // Restore Library — POST /api/v1/libraries/:libraryId/restore
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const restoreLibrary = require('./native/restore-library.js');
    registry.register('restore_library', restoreLibrary.default || restoreLibrary);
    console.log('[NativeRegistry] Registered built-in tool: restore_library');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register restore_library:', msg);
  }

  try {
    // Restore Document — POST /api/v1/libraries/:id/documents/:docId/restore
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const restoreDocument = require('./native/restore-document.js');
    registry.register('restore_document', restoreDocument.default || restoreDocument);
    console.log('[NativeRegistry] Registered built-in tool: restore_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register restore_document:', msg);
  }

  try {
    // List Documents — GET /api/v1/libraries/:libraryId (paginated documents)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listDocuments = require('./native/list-documents.js');
    registry.register('list_documents', listDocuments.default || listDocuments);
    console.log('[NativeRegistry] Registered built-in tool: list_documents');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_documents:', msg);
  }

  try {
    // Get Document — GET /api/v1/libraries/:libraryId/documents/:documentId[/full|/chunks]
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getDocument = require('./native/get-document.js');
    registry.register('get_document', getDocument.default || getDocument);
    console.log('[NativeRegistry] Registered built-in tool: get_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_document:', msg);
  }

  try {
    // Delete Document — DELETE /api/v1/libraries/:libraryId/documents/:documentId
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteDocument = require('./native/delete-document.js');
    registry.register('delete_document', deleteDocument.default || deleteDocument);
    console.log('[NativeRegistry] Registered built-in tool: delete_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_document:', msg);
  }

  try {
    // Update Document — PATCH /api/v1/libraries/:libraryId/documents/:documentId
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateDocument = require('./native/update-document.js');
    registry.register('update_document', updateDocument.default || updateDocument);
    console.log('[NativeRegistry] Registered built-in tool: update_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register update_document:', msg);
  }

  try {
    // Reprocess Document — POST /api/v1/libraries/:libraryId/documents/:documentId/process
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const reprocessDocument = require('./native/reprocess-document.js');
    registry.register(
      'reprocess_document',
      reprocessDocument.default || reprocessDocument,
    );
    console.log('[NativeRegistry] Registered built-in tool: reprocess_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register reprocess_document:', msg);
  }

  try {
    // Upload To Library — POST /api/v1/libraries/:libraryId/upload (multipart, base64 input)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const uploadToLibrary = require('./native/upload-to-library.js');
    registry.register('upload_to_library', uploadToLibrary.default || uploadToLibrary);
    console.log('[NativeRegistry] Registered built-in tool: upload_to_library');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register upload_to_library:', msg);
  }

  try {
    // Save File To Library — read a workspace file from the pinned environment and upload it
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const saveFileToLibrary = require('./native/save-file-to-library.js');
    registry.register('save_file_to_library', saveFileToLibrary.default || saveFileToLibrary);
    console.log('[NativeRegistry] Registered built-in tool: save_file_to_library');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register save_file_to_library:', msg);
  }

  // ─── Pattern pack (TOOL-HANDOFF.md §4.6) ──────────────────────────────────
  // Pure utility tools. No API calls, no side effects — they only manipulate
  // strings, regexes, JSON, or token counts.
  try {
    // Regex Match — apply a regex to text; returns match(es) with groups + index
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const regexMatch = require('./native/regex-match.js');
    registry.register('regex_match', regexMatch.default || regexMatch);
    console.log('[NativeRegistry] Registered built-in tool: regex_match');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register regex_match:', msg);
  }

  try {
    // JSON Query — JSONPath-style accessor against an arbitrary JSON value
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const jsonQuery = require('./native/json-query.js');
    registry.register('json_query', jsonQuery.default || jsonQuery);
    console.log('[NativeRegistry] Registered built-in tool: json_query');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register json_query:', msg);
  }

  try {
    // Extract Thinking — strip <think>...</think> tags; returns thinking + content
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const extractThinking = require('./native/extract-thinking.js');
    registry.register('extract_thinking', extractThinking.default || extractThinking);
    console.log('[NativeRegistry] Registered built-in tool: extract_thinking');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register extract_thinking:', msg);
  }

  try {
    // Strip Formatting — remove Markdown or HTML formatting from text
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const stripFormatting = require('./native/strip-formatting.js');
    registry.register('strip_formatting', stripFormatting.default || stripFormatting);
    console.log('[NativeRegistry] Registered built-in tool: strip_formatting');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register strip_formatting:', msg);
  }

  try {
    // Count Tokens — tiktoken-backed token count for a given model (default gpt-4)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const countTokens = require('./native/count-tokens.js');
    registry.register('count_tokens', countTokens.default || countTokens);
    console.log('[NativeRegistry] Registered built-in tool: count_tokens');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register count_tokens:', msg);
  }

  // ─── Graph pack (TOOL-HANDOFF.md §4.9) ────────────────────────────────────
  // Three tools that let an LLM-driven agent dynamically introspect and
  // invoke other graphs. invoke_graph is the showstopper: full access
  // checking, recursion depth limit (5), parent linkage via input metadata.
  try {
    // List Graphs — GET /api/v1/graphs (system + public + owned + shared)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listGraphs = require('./native/list-graphs.js');
    registry.register('list_graphs', listGraphs.default || listGraphs);
    console.log('[NativeRegistry] Registered built-in tool: list_graphs');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_graphs:', msg);
  }

  try {
    // Get Graph — GET /api/v1/graphs/:graphId (full definition + inputSchema)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getGraph = require('./native/get-graph.js');
    registry.register('get_graph', getGraph.default || getGraph);
    console.log('[NativeRegistry] Registered built-in tool: get_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_graph:', msg);
  }

  try {
    // Invoke Graph — dynamically invoke another graph as a tool. Access check
    // mirrors verifyGraphAccess; recursion limit 5; parent linkage via
    // input.parentRunId and input._invokeGraphDepth.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const invokeGraph = require('./native/invoke-graph.js');
    registry.register('invoke_graph', invokeGraph.default || invokeGraph);
    console.log('[NativeRegistry] Registered built-in tool: invoke_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register invoke_graph:', msg);
  }

  // ─── Stream pack (TOOL-HANDOFF.md §4.10) ──────────────────────────────────
  // Four tools that let an agent dynamically start, end, inspect, and list
  // live stream sessions (chat, voice, websocket, etc.). The session-listing
  // and per-session GET routes are scoped under :streamId in the webapp; the
  // tools that take only a sessionId fall back to a bounded discovery walk
  // across the caller's accessible streams.
  try {
    // Start Stream Session — POST /api/v1/streams/:streamId/sessions; metadata
    // is forwarded as triggerData on the new session doc.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const startStreamSession = require('./native/start-stream-session.js');
    registry.register(
      'start_stream_session',
      startStreamSession.default || startStreamSession,
    );
    console.log('[NativeRegistry] Registered built-in tool: start_stream_session');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register start_stream_session:', msg);
  }

  try {
    // End Stream Session — POST /api/v1/streams/sessions/:sessionId/end;
    // returns the persisted lifecycle status (typically `'draining'`).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const endStreamSession = require('./native/end-stream-session.js');
    registry.register(
      'end_stream_session',
      endStreamSession.default || endStreamSession,
    );
    console.log('[NativeRegistry] Registered built-in tool: end_stream_session');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register end_stream_session:', msg);
  }

  try {
    // Get Stream Session — GET /api/v1/streams/:streamId/sessions/:sessionId;
    // when streamId is omitted, walks the caller's accessible streams to find
    // the session.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getStreamSession = require('./native/get-stream-session.js');
    registry.register(
      'get_stream_session',
      getStreamSession.default || getStreamSession,
    );
    console.log('[NativeRegistry] Registered built-in tool: get_stream_session');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_stream_session:', msg);
  }

  try {
    // List Stream Sessions — GET /api/v1/streams/:streamId/sessions; when
    // streamId is omitted, fans out across the caller's accessible streams
    // and merges + re-sorts the results.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listStreamSessions = require('./native/list-stream-sessions.js');
    registry.register(
      'list_stream_sessions',
      listStreamSessions.default || listStreamSessions,
    );
    console.log('[NativeRegistry] Registered built-in tool: list_stream_sessions');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_stream_sessions:', msg);
  }

  // ─── Automation pack (TOOL-HANDOFF.md §4.8) ───────────────────────────────
  // Five tools that let an agent dynamically discover, inspect, and control
  // automations. trigger_automation supports optional polling for terminal
  // status via wait:true; enable/disable_automation are owner-only.
  try {
    // Trigger Automation — POST /api/v1/automations/:id/trigger; optional
    // polling via wait:true returns terminal status.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const triggerAutomation = require('./native/trigger-automation.js');
    registry.register(
      'trigger_automation',
      triggerAutomation.default || triggerAutomation,
    );
    console.log('[NativeRegistry] Registered built-in tool: trigger_automation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register trigger_automation:', msg);
  }

  try {
    // List Automations — GET /api/v1/automations (owned + participated)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listAutomations = require('./native/list-automations.js');
    registry.register('list_automations', listAutomations.default || listAutomations);
    console.log('[NativeRegistry] Registered built-in tool: list_automations');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_automations:', msg);
  }

  try {
    // Get Automation — GET /api/v1/automations/:id
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getAutomation = require('./native/get-automation.js');
    registry.register('get_automation', getAutomation.default || getAutomation);
    console.log('[NativeRegistry] Registered built-in tool: get_automation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_automation:', msg);
  }

  try {
    // Enable Automation — POST /api/v1/automations/:id/enable (owner-only)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const enableAutomation = require('./native/enable-automation.js');
    registry.register(
      'enable_automation',
      enableAutomation.default || enableAutomation,
    );
    console.log('[NativeRegistry] Registered built-in tool: enable_automation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register enable_automation:', msg);
  }

  try {
    // Disable Automation — POST /api/v1/automations/:id/disable (owner-only)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const disableAutomation = require('./native/disable-automation.js');
    registry.register(
      'disable_automation',
      disableAutomation.default || disableAutomation,
    );
    console.log('[NativeRegistry] Registered built-in tool: disable_automation');

    // Update Automation — surgically patch config
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateAutomation = require('./native/update-automation.js');
    registry.register(
      'update_automation',
      updateAutomation.default || updateAutomation,
    );
    console.log('[NativeRegistry] Registered built-in tool: update_automation');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register disable_automation:', msg);
  }

  // ─── Runs pack (TOOL-HANDOFF.md §4.11) ────────────────────────────────────
  // Three tools that complement the existing `get_recent_runs` (archive
  // reader). These work against live Redis state via the webapp routes:
  //   - get_run         → GET /api/v1/runs/:runId (live RunState)
  //   - get_run_logs    → GET /api/v1/runs/:runId/logs (redlog entries)
  //   - cancel_run      → POST /api/v1/runs/:runId/interrupt (handshake +
  //                       force-kill fallback)
  // Together they let an agent poll, audit, and abort runs it has triggered
  // via trigger_automation / invoke_graph (with wait:false).
  try {
    // Get Run — live RunState lookup; 404 once Redis TTL expires (~1 hour).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getRun = require('./native/get-run.js');
    registry.register('get_run', getRun.default || getRun);
    console.log('[NativeRegistry] Registered built-in tool: get_run');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_run:', msg);
  }

  try {
    // Get Run Logs — redlog entries for a run, with client-side level + limit.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getRunLogs = require('./native/get-run-logs.js');
    registry.register('get_run_logs', getRunLogs.default || getRunLogs);
    console.log('[NativeRegistry] Registered built-in tool: get_run_logs');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_run_logs:', msg);
  }

  try {
    // Cancel Run — request/ACK interrupt with force-kill fallback.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cancelRun = require('./native/cancel-run.js');
    registry.register('cancel_run', cancelRun.default || cancelRun);
    console.log('[NativeRegistry] Registered built-in tool: cancel_run');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register cancel_run:', msg);
  }

  // ─── Chat-components pack (chat-interactive-widgets phases 5 + 10) ───────
  // Emits inline-renderable component specs onto the active run stream so the
  // chat UI can show buttons / info panels / forms attached to the agent
  // message. Spec ref: chat-epic-4-interactive-signoff.md.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const emitComponent = require('./native/emit-component.js');
    registry.register('emit_component', emitComponent.default || emitComponent);
    console.log('[NativeRegistry] Registered built-in tool: emit_component');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register emit_component:', msg);
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const readComponentEvents = require('./native/read-component-events.js');
    registry.register('read_component_events', readComponentEvents.default || readComponentEvents);
    console.log('[NativeRegistry] Registered built-in tool: read_component_events');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register read_component_events:', msg);
  }

  // ─── Utility pack (TOOL-HANDOFF.md §4.15) ─────────────────────────────────
  // Three pure utility tools — current time, abort-aware sleep, and ID
  // minting. No API calls; the only external surface is `wait`'s integration
  // with the run-level AbortSignal via RunControlRegistry (same pattern as
  // the `delay` step) so cancellations propagate immediately.
  try {
    // Now — current time in a chosen timezone + format (iso/unix/human)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const now = require('./native/now.js');
    registry.register('now', now.default || now);
    console.log('[NativeRegistry] Registered built-in tool: now');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register now:', msg);
  }

  // ─── Managed workspaces (spawned per run; see lib/workspaces) ─────────────
  for (const toolName of ['workspace_for_repo', 'workspace_by_name', 'workspace_ship', 'workspace_merge', 'workspace_get', 'workspace_task', 'get_workspace_task']) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(`./native/${toolName.replace(/_/g, '-')}.js`);
      registry.register(toolName, mod.default || mod);
      console.log(`[NativeRegistry] Registered built-in tool: ${toolName}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[NativeRegistry] Failed to register ${toolName}:`, msg);
    }
  }

  try {
    // Wait — sleep ms (1..300000), respects run-level AbortSignal
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wait = require('./native/wait.js');
    registry.register('wait', wait.default || wait);
    console.log('[NativeRegistry] Registered built-in tool: wait');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register wait:', msg);
  }

  try {
    // Generate ID — uuid (default) / short (nanoid-8) / numeric (12 digits),
    // with optional verbatim prefix
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const generateId = require('./native/generate-id.js');
    registry.register('generate_id', generateId.default || generateId);
    console.log('[NativeRegistry] Registered built-in tool: generate_id');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register generate_id:', msg);
  }

  // ─── Files pack (TOOL-HANDOFF.md §4.14) ───────────────────────────────────
  // Two tools that complement the existing `upload_attachment`:
  //   - download_file   → fetch a remote URL as base64 + MIME type + size
  //   - parse_document  → decode base64 bytes and extract readable text via
  //                       the shared DocumentParser (PDF / DOCX / XLSX / etc.)
  // Together they let an agent pull a file off the network, hand it to the
  // parser, and feed the resulting text into prompts or RAG without ever
  // touching disk.
  try {
    // Download File — bounded HTTP/HTTPS download → base64 + mimeType + size.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const downloadFile = require('./native/download-file.js');
    registry.register('download_file', downloadFile.default || downloadFile);
    console.log('[NativeRegistry] Registered built-in tool: download_file');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register download_file:', msg);
  }

  try {
    // Parse Document — base64 + mimeType → extracted text via DocumentParser.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const parseDocument = require('./native/parse-document.js');
    registry.register('parse_document', parseDocument.default || parseDocument);
    console.log('[NativeRegistry] Registered built-in tool: parse_document');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register parse_document:', msg);
  }

  // ─── Notifications pack (TOOL-HANDOFF.md §4.13) ───────────────────────────
  // Two tools that complement the existing `push_message` (in-app conversation
  // push). These extend notification reach beyond the app:
  //   - send_email     → outbound SMTP via the same Gmail relay used by the
  //                      magic-link auth flow. Markdown-by-default body with
  //                      HTML + plain-text delivery; attachments supported.
  //   - send_webhook   → outbound HTTP to an arbitrary URL (Slack, Discord,
  //                      Zapier, custom backends). Defaults to POST + JSON;
  //                      returns { status, response } with parsed JSON body
  //                      when possible. Honours the run-level abort signal.
  try {
    // Send Email — SMTP via nodemailer, env: EMAIL_HOST/PORT/USER/PASS/FROM.
    // Default From address is agent@redbtn.io.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sendEmail = require('./native/send-email.js');
    registry.register('send_email', sendEmail.default || sendEmail);
    console.log('[NativeRegistry] Registered built-in tool: send_email');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register send_email:', msg);
  }

  try {
    // Send Webhook — outbound HTTP with JSON-by-default body serialisation.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sendWebhook = require('./native/send-webhook.js');
    registry.register('send_webhook', sendWebhook.default || sendWebhook);
    console.log('[NativeRegistry] Registered built-in tool: send_webhook');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register send_webhook:', msg);
  }

  // ─── Logs pack (TOOL-HANDOFF.md §4.12) ────────────────────────────────────
  // Two tools that let an agent participate in the structured-logging fabric
  // already used by RunPublisher and the conversation/run log viewers:
  //   - write_log   → write a scoped redlog entry (auto runId + conversationId)
  //   - query_logs  → read entries by runId or conversationId, with optional
  //                   level/category/limit filters
  // Both go direct to @redbtn/redlog (no HTTP hop) since the engine + worker
  // already share the Redis + Mongo connection strings, and the scope is
  // already bound by the time the tool sees it.
  try {
    // Write Log — scoped write into the shared redlog store
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const writeLog = require('./native/write-log.js');
    registry.register('write_log', writeLog.default || writeLog);
    console.log('[NativeRegistry] Registered built-in tool: write_log');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register write_log:', msg);
  }

  try {
    // Query Logs — bounded LogReader.query (runId or conversationId required)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const queryLogs = require('./native/query-logs.js');
    registry.register('query_logs', queryLogs.default || queryLogs);
    console.log('[NativeRegistry] Registered built-in tool: query_logs');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register query_logs:', msg);
  }

  // ─── task pack (ENVIRONMENT-HANDOFF.md §4.3) ──────────────────────────────
  // Five tools that give agents first-class TODO tracking. Backed by Global
  // State (existing infrastructure — no new storage):
  //   - task_create   → mint a `task_<8-char>` ID, append to the list, return ID
  //   - task_list     → status / parentTaskId / limit filters, FIFO sort
  //   - task_update   → mutate status / subject / description (bumps updatedAt)
  //   - task_complete → status='completed' + completedAt + optional result
  //   - task_get      → full task doc by ID, or `task: null`
  //
  // Storage layout:
  //   - namespace = `agent-tasks:${runId}` (scope='run', default)
  //               | `agent-tasks:${conversationId}` (scope='conversation')
  //   - key       = 'tasks'
  //   - value     = { tasks: AgentTask[] }
  //
  // Each tool resolves the scope → namespace via context.runId or
  // context.state.conversationId; missing → VALIDATION error. The
  // read-mutate-write pattern is acceptable for v1 since each agent
  // typically owns its own task list per run/conversation.
  try {
    // Task Create — mint taskId, append to list, return { taskId }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const taskCreate = require('./native/task-create.js');
    registry.register('task_create', taskCreate.default || taskCreate);
    console.log('[NativeRegistry] Registered built-in tool: task_create');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register task_create:', msg);
  }

  try {
    // Task List — status/parentTaskId/limit filters, FIFO by createdAt
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const taskList = require('./native/task-list.js');
    registry.register('task_list', taskList.default || taskList);
    console.log('[NativeRegistry] Registered built-in tool: task_list');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register task_list:', msg);
  }

  try {
    // Task Update — mutate status/subject/description, bump updatedAt
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const taskUpdate = require('./native/task-update.js');
    registry.register('task_update', taskUpdate.default || taskUpdate);
    console.log('[NativeRegistry] Registered built-in tool: task_update');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register task_update:', msg);
  }

  try {
    // Task Complete — convenience: status='completed' + completedAt + result
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const taskComplete = require('./native/task-complete.js');
    registry.register('task_complete', taskComplete.default || taskComplete);
    console.log('[NativeRegistry] Registered built-in tool: task_complete');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register task_complete:', msg);
  }

  try {
    // Task Get — full task doc by ID, or { task: null } when not found
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const taskGet = require('./native/task-get.js');
    registry.register('task_get', taskGet.default || taskGet);
    console.log('[NativeRegistry] Registered built-in tool: task_get');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register task_get:', msg);
  }

  // ─── process pack (ENVIRONMENT-HANDOFF.md §4.2) ──────────────────────────
  // Four tools that let an agent manage long-running shell processes on a
  // managed Environment. All require `environmentId` and route through the
  // EnvironmentSession's pooled SSH channel. Job state lives in:
  //   - per-environment Redis hash `env:<envId>:jobs` (24h TTL) — index
  //   - remote /tmp/<jobId>_out  (stdout tail)
  //   - remote /tmp/<jobId>_err  (stderr tail)
  //   - remote /tmp/<jobId>_exit (exit code, written by wrapper after exit)
  //
  // The four tools form a coherent fire-and-forget lifecycle:
  //   - ssh_run_async → start, return jobId immediately
  //   - ssh_tail      → poll: stdout/stderr tail + isRunning + exitCode?
  //   - ssh_kill      → send signal (default TERM), update status='killed'
  //   - ssh_jobs      → enumerate (Redis-side only, no SSH)
  //
  // Cleanup of remote /tmp files is out of scope for v1 (24h hash TTL keeps
  // the index honest; orphaned /tmp files are tiny and tmp-cleanup will
  // sweep them eventually). A periodic worker job to delete /tmp/<jobId>_*
  // older than 24h is a sensible follow-up.
  try {
    // SSH Run Async — kick off a backgrounded command, return jobId + PID
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sshRunAsync = require('./native/ssh-run-async.js');
    registry.register('ssh_run_async', sshRunAsync.default || sshRunAsync);
    console.log('[NativeRegistry] Registered built-in tool: ssh_run_async');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register ssh_run_async:', msg);
  }

  try {
    // SSH Tail — read stdout/stderr tail + run/exit status of an async job
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sshTail = require('./native/ssh-tail.js');
    registry.register('ssh_tail', sshTail.default || sshTail);
    console.log('[NativeRegistry] Registered built-in tool: ssh_tail');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register ssh_tail:', msg);
  }

  try {
    // SSH Kill — send signal to an async job; idempotent; updates status
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sshKill = require('./native/ssh-kill.js');
    registry.register('ssh_kill', sshKill.default || sshKill);
    console.log('[NativeRegistry] Registered built-in tool: ssh_kill');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register ssh_kill:', msg);
  }

  try {
    // SSH Jobs — enumerate jobs known to a managed Environment (Redis only)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sshJobs = require('./native/ssh-jobs.js');
    registry.register('ssh_jobs', sshJobs.default || sshJobs);
    console.log('[NativeRegistry] Registered built-in tool: ssh_jobs');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register ssh_jobs:', msg);
  }

  // ─── fs pack (TOOL-HANDOFF.md follow-up via ENVIRONMENT-HANDOFF.md §4.1) ──
  // Six coding-agent file-ops tools, all REQUIRE environmentId and route
  // through the EnvironmentSession's pooled SFTP/exec channels:
  //   - read_file    → SFTP read; line-numbered Claude-Code-style output
  //   - write_file   → atomic SFTP write (temp + rename via session helper)
  //   - edit_file    → unique-match-or-reject find/replace; replaceAll opt-in
  //   - glob         → bash globstar+dotglob+nullglob over SSH exec
  //   - grep_files   → ripgrep when available, grep -rn fallback
  //   - list_dir     → SFTP readdir (single-level) or BFS walk (recursive)
  //                    with default skip set (.git/node_modules/.next/dist)
  try {
    // Read File — SFTP read with offset/limit and line-numbered output
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const readFile = require('./native/read-file.js');
    registry.register('read_file', readFile.default || readFile);
    console.log('[NativeRegistry] Registered built-in tool: read_file');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register read_file:', msg);
  }

  try {
    // View Image — returns an MCP image block so the model SEES the picture
    // (read_file returns bytes as text). path in the env, or a url fetched
    // inside the env. Same exec:execute gate as read_file.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const viewImage = require('./native/view-image.js');
    registry.register('view_image', viewImage.default || viewImage);
    console.log('[NativeRegistry] Registered built-in tool: view_image');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register view_image:', msg);
  }

  try {
    // Write File — atomic SFTP write with optional file mode
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const writeFile = require('./native/write-file.js');
    registry.register('write_file', writeFile.default || writeFile);
    console.log('[NativeRegistry] Registered built-in tool: write_file');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register write_file:', msg);
  }

  try {
    // Edit File — Claude-Code-style unique-match-or-reject find/replace
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const editFile = require('./native/edit-file.js');
    registry.register('edit_file', editFile.default || editFile);
    console.log('[NativeRegistry] Registered built-in tool: edit_file');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register edit_file:', msg);
  }

  try {
    // Glob — bash globstar+dotglob+nullglob over SSH exec
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const glob = require('./native/glob.js');
    registry.register('glob', glob.default || glob);
    console.log('[NativeRegistry] Registered built-in tool: glob');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register glob:', msg);
  }

  try {
    // Grep Files — ripgrep when available, grep -rn fallback; structured matches
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const grepFiles = require('./native/grep-files.js');
    registry.register('grep_files', grepFiles.default || grepFiles);
    console.log('[NativeRegistry] Registered built-in tool: grep_files');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register grep_files:', msg);
  }

  try {
    // List Dir — SFTP readdir (flat) or BFS walk (recursive); ignore patterns
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listDir = require('./native/list-dir.js');
    registry.register('list_dir', listDir.default || listDir);
    console.log('[NativeRegistry] Registered built-in tool: list_dir');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_dir:', msg);
  }

  // ─── run_command — env-aware shell execution (hides SSH from LLM) ───────────
  try {
    // Run Command — execute a shell command on the configured environment.
    // Reads environmentId from context.state.data.environmentId so the LLM
    // never has to pass SSH credentials or connection details.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const runCommand = require('./native/run-command.js');
    registry.register('run_command', runCommand.default || runCommand);
    console.log('[NativeRegistry] Registered built-in tool: run_command');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register run_command:', msg);
  }

  // ─── Platform pack — Phase A (PLATFORM-PACK-HANDOFF.md §2 Phase A) ────────
  // Agents-build-agents meta-tools. Native CRUD over the platform's own
  // primitives — graphs, nodes, neurons, streams. Combined with the
  // redbtn-platform-docs Knowledge Library (Phase B) and the validation
  // tooling (Phase C), this lets an LLM-driven agent discover, draft,
  // validate, persist, and iterate on a graph end-to-end — the same loop a
  // human uses in Studio.
  //
  // Safety contract:
  //   - All delete_* tools fetch the asset first and REFUSE if isSystem is
  //     true (SYSTEM_ASSET_PROTECTED). Agents must fork_* first.
  //   - All fork_* tools delegate to the existing webapp fork routes, which
  //     already enforce viewer+ access and create user-owned copies.
  //   - All create_* / update_* tools forward to the existing API, which
  //     enforces per-user quotas, tier-gating, and ownership.
  //
  // The 7-graph + 4-node + 4-neuron + 3-stream layout mirrors the inventory
  // in PLATFORM-PACK-HANDOFF.md §3.

  // Platform pack — graph tools (7)
  try {
    // Create Graph — POST /api/v1/graphs
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createGraph = require('./native/create-graph.js');
    registry.register('create_graph', createGraph.default || createGraph);
    console.log('[NativeRegistry] Registered built-in tool: create_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_graph:', msg);
  }

  try {
    // Update Graph — PATCH /api/v1/graphs/:graphId (auto-forks system graphs)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateGraph = require('./native/update-graph.js');
    registry.register('update_graph', updateGraph.default || updateGraph);
    console.log('[NativeRegistry] Registered built-in tool: update_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register update_graph:', msg);
  }

  try {
    // Graph Patch — JSON-patch ops list on a graph config, validates after
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const graphPatch = require('./native/graph-patch.js');
    registry.register('graph_patch', graphPatch.default || graphPatch);
    console.log('[NativeRegistry] Registered built-in tool: graph_patch');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register graph_patch:', msg);
  }

  try {
    // Delete Graph — DELETE /api/v1/graphs/:graphId; refuses isSystem
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteGraph = require('./native/delete-graph.js');
    registry.register('delete_graph', deleteGraph.default || deleteGraph);
    console.log('[NativeRegistry] Registered built-in tool: delete_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_graph:', msg);
  }

  try {
    // Fork Graph — POST /api/v1/graphs/:graphId/fork
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const forkGraph = require('./native/fork-graph.js');
    registry.register('fork_graph', forkGraph.default || forkGraph);
    console.log('[NativeRegistry] Registered built-in tool: fork_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register fork_graph:', msg);
  }

  try {
    // Publish Graph — POST /api/v1/graphs/:graphId/publish
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const publishGraph = require('./native/publish-graph.js');
    registry.register('publish_graph', publishGraph.default || publishGraph);
    console.log('[NativeRegistry] Registered built-in tool: publish_graph');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register publish_graph:', msg);
  }

  try {
    // Validate Graph Config — STUB in Phase A; Phase C SUPERSEDES with a real
    // engine-side dry-run validator.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const validateGraphConfig = require('./native/validate-graph-config.js');
    registry.register(
      'validate_graph_config',
      validateGraphConfig.default || validateGraphConfig,
    );
    console.log('[NativeRegistry] Registered built-in tool: validate_graph_config');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register validate_graph_config:', msg);
  }

  try {
    // Get Graph Compile Log — STUB in Phase A; Phase C SUPERSEDES with a real
    // proxy to GET /api/v1/graphs/:graphId/compile-log.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getGraphCompileLog = require('./native/get-graph-compile-log.js');
    registry.register(
      'get_graph_compile_log',
      getGraphCompileLog.default || getGraphCompileLog,
    );
    console.log('[NativeRegistry] Registered built-in tool: get_graph_compile_log');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_graph_compile_log:', msg);
  }

  // Platform pack — node tools (6)
  try {
    // List Nodes — GET /api/nodes (system + public + owned + shared)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listNodes = require('./native/list-nodes.js');
    registry.register('list_nodes', listNodes.default || listNodes);
    console.log('[NativeRegistry] Registered built-in tool: list_nodes');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_nodes:', msg);
  }

  try {
    // Get Node — GET /api/nodes/:nodeId (full step config + parameters)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getNode = require('./native/get-node.js');
    registry.register('get_node', getNode.default || getNode);
    console.log('[NativeRegistry] Registered built-in tool: get_node');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_node:', msg);
  }

  try {
    // Create Node — POST /api/v1/nodes
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createNode = require('./native/create-node.js');
    registry.register('create_node', createNode.default || createNode);
    console.log('[NativeRegistry] Registered built-in tool: create_node');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_node:', msg);
  }

  try {
    // Update Node — PATCH /api/v1/nodes/:nodeId (auto-forks system nodes)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateNode = require('./native/update-node.js');
    registry.register('update_node', updateNode.default || updateNode);
    console.log('[NativeRegistry] Registered built-in tool: update_node');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register update_node:', msg);
  }

  try {
    // Node Patch — JSON-patch ops list on a node config, validates step shapes after
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodePatch = require('./native/node-patch.js');
    registry.register('node_patch', nodePatch.default || nodePatch);
    console.log('[NativeRegistry] Registered built-in tool: node_patch');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register node_patch:', msg);
  }

  try {
    // Delete Node — DELETE /api/v1/nodes/:nodeId; refuses isSystem
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteNode = require('./native/delete-node.js');
    registry.register('delete_node', deleteNode.default || deleteNode);
    console.log('[NativeRegistry] Registered built-in tool: delete_node');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_node:', msg);
  }

  try {
    // Fork Node — POST /api/v1/nodes/:nodeId/fork
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const forkNode = require('./native/fork-node.js');
    registry.register('fork_node', forkNode.default || forkNode);
    console.log('[NativeRegistry] Registered built-in tool: fork_node');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register fork_node:', msg);
  }

  // Platform pack — neuron tools (4)
  try {
    // Create Neuron — POST /api/v1/neurons
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createNeuron = require('./native/create-neuron.js');
    registry.register('create_neuron', createNeuron.default || createNeuron);
    console.log('[NativeRegistry] Registered built-in tool: create_neuron');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_neuron:', msg);
  }

  try {
    // Update Neuron — PATCH /api/v1/neurons/:neuronId
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateNeuron = require('./native/update-neuron.js');
    registry.register('update_neuron', updateNeuron.default || updateNeuron);
    console.log('[NativeRegistry] Registered built-in tool: update_neuron');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register update_neuron:', msg);
  }

  try {
    // Delete Neuron — DELETE /api/v1/neurons/:neuronId; refuses isSystem
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteNeuron = require('./native/delete-neuron.js');
    registry.register('delete_neuron', deleteNeuron.default || deleteNeuron);
    console.log('[NativeRegistry] Registered built-in tool: delete_neuron');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_neuron:', msg);
  }

  try {
    // Fork Neuron — POST /api/v1/neurons/:neuronId/fork
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const forkNeuron = require('./native/fork-neuron.js');
    registry.register('fork_neuron', forkNeuron.default || forkNeuron);
    console.log('[NativeRegistry] Registered built-in tool: fork_neuron');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register fork_neuron:', msg);
  }

  // Platform pack — stream tools (3)
  try {
    // Create Stream — POST /api/v1/streams
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const createStream = require('./native/create-stream.js');
    registry.register('create_stream', createStream.default || createStream);
    console.log('[NativeRegistry] Registered built-in tool: create_stream');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register create_stream:', msg);
  }

  try {
    // Update Stream — PATCH /api/v1/streams/:streamId
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const updateStream = require('./native/update-stream.js');
    registry.register('update_stream', updateStream.default || updateStream);
    console.log('[NativeRegistry] Registered built-in tool: update_stream');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register update_stream:', msg);
  }

  try {
    // Delete Stream — DELETE /api/v1/streams/:streamId; refuses isSystem
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const deleteStream = require('./native/delete-stream.js');
    registry.register('delete_stream', deleteStream.default || deleteStream);
    console.log('[NativeRegistry] Registered built-in tool: delete_stream');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register delete_stream:', msg);
  }

  // ─── meta pack ("tool tools") (META-PACK-HANDOFF.md) ──────────────────────
  // Three thin tools that wrap NativeToolRegistry so an agent can dynamically
  // discover and dispatch any other native tool at runtime. Solves the
  // "I want this stream to have full tool access without manually wiring 80
  // entries into toolGraphs" problem.
  //   - list_available_tools → catalogue (filter / source supported)
  //   - get_tool_schema      → introspect a single tool's inputSchema
  //   - invoke_tool          → dispatch by name with caller-supplied args
  //
  // Safety:
  //   - invoke_tool refuses to dispatch to itself or the other two meta tools
  //     (META_RECURSION_BLOCKED).
  //   - All three honour state.toolToolsConfig.{allow, deny} with glob-style
  //     matching (`fs_*`, `delete_*`). Deny wins over allow. If neither set,
  //     all tools allowed.
  //   - The meta tools themselves are stripped from list_available_tools so
  //     the agent doesn't even know they exist (they're already wired).
  //   - Every invoke_tool call writes a `[meta-pack] invoking <name>` audit
  //     line to console for post-hoc review.
  try {
    // List Available Tools — catalogue native tools w/ optional filter
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const listAvailableTools = require('./native/list-available-tools.js');
    registry.register(
      'list_available_tools',
      listAvailableTools.default || listAvailableTools,
    );
    console.log('[NativeRegistry] Registered built-in tool: list_available_tools');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register list_available_tools:', msg);
  }

  try {
    // Get Tool Schema — return inputSchema for one tool
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const getToolSchema = require('./native/get-tool-schema.js');
    registry.register('get_tool_schema', getToolSchema.default || getToolSchema);
    console.log('[NativeRegistry] Registered built-in tool: get_tool_schema');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register get_tool_schema:', msg);
  }

  try {
    // Invoke Tool — dynamic dispatch to any native tool by name
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const invokeTool = require('./native/invoke-tool.js');
    registry.register('invoke_tool', invokeTool.default || invokeTool);
    console.log('[NativeRegistry] Registered built-in tool: invoke_tool');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register invoke_tool:', msg);
  }

  // ─── RedRun integration tools ─────────────────────────────────────────────
  // Four tools for managing RedRun workspaces from agents.
  // Require env vars: REDRUN_API_URL, REDRUN_API_KEY (+ optional REDRUN_USER_ID).

  try {
    // redrun_get_env — GET workspace env map
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const redrunGetEnv = require('./native/redrun-get-env.js');
    registry.register('redrun_get_env', redrunGetEnv.default || redrunGetEnv);
    console.log('[NativeRegistry] Registered built-in tool: redrun_get_env');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register redrun_get_env:', msg);
  }

  try {
    // redrun_set_env — PATCH workspace to add/update env keys
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const redrunSetEnv = require('./native/redrun-set-env.js');
    registry.register('redrun_set_env', redrunSetEnv.default || redrunSetEnv);
    console.log('[NativeRegistry] Registered built-in tool: redrun_set_env');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register redrun_set_env:', msg);
  }

  try {
    // redrun_delete_env — PATCH workspace to remove env keys
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const redrunDeleteEnv = require('./native/redrun-delete-env.js');
    registry.register('redrun_delete_env', redrunDeleteEnv.default || redrunDeleteEnv);
    console.log('[NativeRegistry] Registered built-in tool: redrun_delete_env');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register redrun_delete_env:', msg);
  }

  try {
    // redrun_deploy — git-sync + build + redeploy + poll
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const redrunDeploy = require('./native/redrun-deploy.js');
    registry.register('redrun_deploy', redrunDeploy.default || redrunDeploy);
    console.log('[NativeRegistry] Registered built-in tool: redrun_deploy');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[NativeRegistry] Failed to register redrun_deploy:', msg);
  }
}
