import { requireRunIdentity } from '../run/identity';
/**
 * Tool Resolver
 *
 * Given a list of `ToolRef`s attached to a neuron step, resolve each into a
 * fully-formed `ResolvedTool` ready to bind to the LLM via
 * `model.bindTools(...)`.
 *
 * Resolution order (per ref):
 *   1. `mcp:server.toolName` or `source: 'mcp'`   -> McpRegistry lookup
 *   2. `graph:graphId` or `source: 'graph'`       -> GraphRegistry (graph-as-tool)
 *   3. otherwise                                  -> NativeToolRegistry
 *
 * Each ResolvedTool carries an `invoke(args, ctx)` callback that the engine
 * calls when the LLM emits a tool_call. The callback dispatches to the
 * underlying registry/executor and returns the tool result in a shape the
 * engine can append back to the message history as a `tool` role message.
 *
 * @module lib/tools/tool-resolver
 */

import { inputData } from '../run/input-data';
import type { ToolRef } from '../nodes/universal/types';
import { environmentLoans } from '../permissions/environment-loans';
import { getNativeRegistry } from './native-registry';
import { markStateModelDriven } from './caller-trust';
import { getMcpClient, getGraphRegistry } from '../run/contextLookup';

// =============================================================================
// Public types
// =============================================================================

/**
 * A tool resolved and ready to be bound to an LLM call.
 */
export interface ResolvedTool {
  /** Tool name as the LLM will see it (must be unique within the binding) */
  name: string;
  /** Description shown to the LLM */
  description: string;
  /** JSON Schema describing the tool's input parameters */
  inputSchema: Record<string, unknown>;
  /** Source registry — diagnostic, also used for tool_start `toolType` events */
  source: 'native' | 'mcp' | 'graph';
  /**
   * Dispatcher. Called by the engine when the LLM emits a tool_call.
   * Returns the raw tool result (already JSON-serialised when possible).
   */
  invoke: (args: Record<string, unknown>, ctx: ToolInvocationContext) => Promise<unknown>;
}

/**
 * Context handed to `ResolvedTool.invoke()`. Mirrors the universal node's
 * native tool context but trimmed to the fields a tool-from-LLM cares about.
 */
export interface ToolInvocationContext {
  /** Current graph state — same object the universal node passes to step executors */
  state: Record<string, unknown>;
  /** Run identifier (when running inside a run) */
  runId: string | null;
  /** Opaque agent invocation, assigned by the executor outside graph state. */
  privateDesktopAgentId?: string;
  /** Tool execution id — generated per-call by the executor */
  toolId: string;
  callId?: string;
  nodeId?: string;
  /** AbortSignal from RunControlRegistry */
  abortSignal: AbortSignal | null;
  /** Optional resolved credentials (when the neuron step references a connection) */
  credentials?: unknown;
  /** True even if the configured Authorization template did not resolve. */
  requireToolAuthorization?: boolean;
}

// =============================================================================
// Internal helpers
// =============================================================================

interface NormalisedToolRef {
  /** Canonical name — for native tools the registry key, for MCP `server.tool`, for graph `graphId` */
  name: string;
  /** Optional description override */
  descriptionOverride?: string;
  /** Forced source path */
  source: 'native' | 'mcp' | 'graph' | 'hosted';
}

/** Normalise a ToolRef into a struct with explicit source. */
function normalise(ref: ToolRef): NormalisedToolRef {
  if (typeof ref === 'string') {
    if (ref.startsWith('mcp:')) {
      return { name: ref.slice(4), source: 'mcp' };
    }
    if (ref.startsWith('graph:')) {
      return { name: ref.slice(6), source: 'graph' };
    }
    if (ref.startsWith('hosted:')) {
      return { name: ref.slice(7), source: 'hosted' };
    }
    return { name: ref, source: 'native' };
  }
  // Object form. If `source` is explicit use it; otherwise sniff prefixes
  // like the string form.
  if (ref.source) {
    return { name: ref.name, descriptionOverride: ref.description, source: ref.source };
  }
  if (ref.name.startsWith('mcp:')) {
    return { name: ref.name.slice(4), descriptionOverride: ref.description, source: 'mcp' };
  }
  if (ref.name.startsWith('graph:')) {
    return { name: ref.name.slice(6), descriptionOverride: ref.description, source: 'graph' };
  }
  if (ref.name.startsWith('hosted:')) {
    return { name: ref.name.slice(7), descriptionOverride: ref.description, source: 'hosted' };
  }
  return { name: ref.name, descriptionOverride: ref.description, source: 'native' };
}

/** Sources a `{ name, source }` ToolRef may name explicitly. */
const TOOL_REF_SOURCES: ReadonlySet<string> = new Set(['native', 'mcp', 'graph', 'hosted']);

/**
 * Whether `value` has a shape the resolver can accept as a ToolRef: a
 * non-empty string, or an object with a non-empty string `name`, an optional
 * string `description` and an optional `source` from the known set. Says
 * nothing about whether the tool EXISTS — that stays the resolver's job.
 */
export function isToolRefShape(value: unknown): value is ToolRef {
  if (typeof value === 'string') return value.length > 0;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as { name?: unknown; source?: unknown; description?: unknown };
  if (typeof ref.name !== 'string' || ref.name.length === 0) return false;
  if (ref.source !== undefined && (typeof ref.source !== 'string' || !TOOL_REF_SOURCES.has(ref.source))) {
    return false;
  }
  if (ref.description !== undefined && typeof ref.description !== 'string') return false;
  return true;
}

/**
 * Canonical identity of a ToolRef: `${source}:${name}` after the same
 * normalisation the resolver applies, so two refs with the same key resolve
 * to the same tool. Used to de-duplicate merged tool lists (`toolsFrom`):
 * `'now'`, `{ name: 'now' }` and `{ name: 'now', source: 'native' }` all key
 * `native:now`; `'mcp:a.b'` and `{ name: 'a.b', source: 'mcp' }` both key
 * `mcp:a.b`. A description override does not change identity.
 */
export function toolRefKey(ref: ToolRef): string {
  const norm = normalise(ref);
  return `${norm.source}:${norm.name}`;
}

/**
 * Strip well-known wrapper objects to get a plain JSON schema.
 * Some native tools store zod-like or wrapped schemas — we only need the
 * outer JSON Schema for LLM tool binding.
 */
function ensureJsonSchema(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === 'object') {
    return schema as Record<string, unknown>;
  }
  // Fallback: empty object schema accepts no parameters
  return { type: 'object', properties: {}, additionalProperties: true };
}

/**
 * True when an MCP-shaped tool result carries at least one image block with
 * data. The neuron tool loop must hand such a result to
 * `formatToolResultForModel` unchanged: unwrapping it to its first text block
 * (what text-only results get) throws the image away, so the model only ever
 * saw "mind-light.png (image/png, 233885 bytes)" from redboard_attachment_view.
 */
export function hasImageBlock(result: unknown): boolean {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  return (
    Array.isArray(content) &&
    content.some(
      (c) =>
        !!c &&
        typeof c === 'object' &&
        (c as { type?: unknown }).type === 'image' &&
        typeof (c as { data?: unknown }).data === 'string' &&
        ((c as { data: string }).data.length > 0),
    )
  );
}

// =============================================================================
// Native resolver
// =============================================================================

function resolveNative(
  name: string,
  descriptionOverride: string | undefined,
  listedTools: readonly string[],
): ResolvedTool {
  const registry = getNativeRegistry();
  const def = registry.get(name);
  if (!def) {
    throw new Error(`tool-resolver: native tool '${name}' not found`);
  }

  return {
    name,
    description: descriptionOverride ?? def.description,
    inputSchema: ensureJsonSchema(def.inputSchema),
    source: 'native',
    invoke: async (args, ctx) => {
      const result = await registry.callTool(name, args, {
        publisher: null,
        state: ctx.state,
        runId: ctx.runId,
        privateDesktopAgentId: ctx.privateDesktopAgentId,
        nodeId: ctx.nodeId ?? null,
        callId: ctx.callId,
        listedTools,
        toolId: ctx.toolId,
        abortSignal: ctx.abortSignal,
        // SECURITY: this is the neuron tool-use loop — the LLM emitted the
        // tool_call, so every argument (a `fetch_url` URL included) is
        // model-chosen. Marking the context untrusted stops `fetch_url` from
        // attaching the run's Authorization / X-User-Id / X-Internal-Key to an
        // allowlisted internal host, which a prompt-injected model could
        // otherwise use to call any internal API as the run's user with the
        // platform service key.
        //
        // A graph `tool` step does NOT set this unconditionally — it decides
        // per step, in `resolveToolStepTrust`. Do not read that as "a graph
        // author fixed the arguments": `toolExecutor` renders every parameter
        // with `renderParameters(config.parameters, state)`, so a step
        // configured `{ url:'{{data.answer}}' }` carries a model-chosen URL,
        // and a step whose template renders to an OBJECT can hide one. Such a
        // step is untrusted too; only a literal destination stays trusted. See
        // NativeToolContext.untrustedCaller and lib/tools/caller-trust.
        untrustedCaller: true,
        // The neuron-driven path doesn't currently honour onChunk parsing —
        // the LLM consumes the result wholesale.
        onChunk: undefined,
        credentials: ctx.credentials as any,
        requireToolAuthorization: ctx.requireToolAuthorization,
      });

      // Unwrap MCP-shaped result for the LLM's benefit — but never when it
      // carries an image: neuronExecutor.formatToolResultForModel turns the
      // raw {content:[{type:'image'}]} shape into a vision message, and the
      // text-only unwrap would drop the pixels.
      if (def.server === 'elements' && result.isError && result.content[0]?.type === 'text') {
        return result.content[0].text;
      }
      if (result && !result.isError && Array.isArray(result.content)) {
        if (hasImageBlock(result)) return result;
        const text = result.content.find((c) => c?.type === 'text');
        if (text?.text) {
          try {
            return JSON.parse(text.text);
          } catch {
            return text.text;
          }
        }
      }
      return result;
    },
  };
}

// =============================================================================
// MCP resolver
// =============================================================================

function resolveMcp(
  name: string,
  descriptionOverride: string | undefined,
  state: Record<string, unknown>,
): ResolvedTool {
  // `name` may be `serverName.toolName` or just `toolName`. The registry
  // looks up by tool name across all servers, so we strip the server prefix
  // for invocation but keep the full name for the LLM-facing handle so
  // there's no collision when two servers expose the same tool name.
  const dotIdx = name.indexOf('.');
  const toolName = dotIdx >= 0 ? name.slice(dotIdx + 1) : name;
  const serverName = dotIdx >= 0 ? name.slice(0, dotIdx) : undefined;
  const llmFacingName = dotIdx >= 0 ? name.replace('.', '__') : name;

  // Pull the registry from the run-context registry (with state fallback for
  // tests). The McpRegistry instance is what gets registered there — same
  // object as `state.mcpClient` was historically, just no longer routed
  // through LangGraph state to avoid checkpoint-serialization corruption.
  const mcpClient: any = getMcpClient(state);

  const found = mcpClient?.findTool ? mcpClient.findTool(toolName, serverName) : undefined;
  // Best-effort schema discovery — if the tool is registered we have a
  // schema; otherwise we fall back to a permissive object schema and let
  // the runtime tool-call validate.
  const schema = found?.tool?.inputSchema || { type: 'object', properties: {}, additionalProperties: true };
  const description = descriptionOverride
    || found?.tool?.description
    || `MCP tool: ${name}`;

  return {
    name: llmFacingName,
    description,
    inputSchema: ensureJsonSchema(schema),
    source: 'mcp',
    invoke: async (args, ctx) => {
      const client: any = getMcpClient(ctx.state);
      if (!client) {
        throw new Error(`tool-resolver: McpRegistry not available in run context for tool '${name}'`);
      }
      const result = await client.callTool(toolName, args, {
        // meta — best-effort; webapp passes proper conversation/message ids
        // when the surrounding flow is a chat run.
        conversationId: requireRunIdentity(ctx).conversationId,
        credentials: ctx.credentials,
      }, ctx.abortSignal ?? undefined, serverName);
      // Unwrap MCP shape (same as native path)
      if (result && !result.isError && Array.isArray(result.content)) {
        // Image results stay raw so the model actually sees them (see hasImageBlock).
        if (hasImageBlock(result)) return result;
        const text = result.content.find((c: any) => c?.type === 'text');
        if (text?.text) {
          try {
            return JSON.parse(text.text);
          } catch {
            return text.text;
          }
        }
      }
      return result;
    },
  };
}

// =============================================================================
// Graph-as-tool resolver
// =============================================================================

interface GraphConfigForTool {
  graphId: string;
  publishAsTool?: boolean;
  inputSchema?: Record<string, unknown>;
  toolDescription?: string;
  name?: string;
}

/**
 * Look up a graph and verify it's published as a tool. Returns null on
 * failure rather than throwing so the caller can build a deferred error
 * tool that throws on invoke (this lets resolution succeed for non-graph
 * refs even when one graph is broken).
 */
async function loadGraphConfigForTool(
  graphRegistry: any,
  graphId: string,
  userId: string,
): Promise<GraphConfigForTool | null> {
  if (!graphRegistry?.getConfig) return null;
  try {
    const cfg = await graphRegistry.getConfig(graphId, userId);
    return cfg as GraphConfigForTool;
  } catch {
    return null;
  }
}

async function resolveGraph(
  graphId: string,
  descriptionOverride: string | undefined,
  state: Record<string, unknown>,
): Promise<ResolvedTool> {
  const graphRegistry: any = getGraphRegistry(state);
  const userId = requireRunIdentity().userId;

  if (!graphRegistry) {
    throw new Error(`tool-resolver: GraphRegistry not available in run context for graph-as-tool '${graphId}'`);
  }

  const cfg = await loadGraphConfigForTool(graphRegistry, graphId, userId);
  if (!cfg) {
    throw new Error(`tool-resolver: graph '${graphId}' not found or not accessible`);
  }
  if (!cfg.publishAsTool) {
    throw new Error(`tool-resolver: graph '${graphId}' is not published as a tool (publishAsTool !== true)`);
  }

  const description =
    descriptionOverride
    ?? cfg.toolDescription
    ?? cfg.name
    ?? `Subgraph: ${graphId}`;

  return {
    name: graphId,
    description,
    inputSchema: ensureJsonSchema(cfg.inputSchema || { type: 'object', properties: {}, additionalProperties: true }),
    source: 'graph',
    invoke: async (args, ctx) => {
      // Lazy import to avoid a circular dep at module load time —
      // graphExecutor imports stuff that ultimately reads from tool-resolver
      // through neuronExecutor.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const graphExec = await import('../nodes/universal/executors/graphExecutor');
      const executeGraph = graphExec.executeGraph || (graphExec as any).default;
      // We use the existing graph-step executor, treating the LLM's args as
      // the subgraph's data.input. The subgraph's terminal state is returned
      // to the LLM as the tool result.
      const result = await executeGraph(
        {
          graphId,
          outputField: '_subgraphResult',
        } as any,
        // Synthesize a state that has the args injected into data so the
        // subgraph picks them up via data.input or its own inputMapping.
        //
        // SECURITY: `markStateModelDriven` stamps the taint marker read by
        // `toolExecutor`. `untrustedCaller` is a per-call context flag and does
        // NOT cross this boundary on its own — the sub-graph runs its own tool
        // steps with their own contexts — so without the marker a neuron could
        // re-escalate to the platform service key through any published
        // sub-graph that fetches a templated URL. See lib/tools/caller-trust.
        markStateModelDriven({
          ...ctx.state,
          data: {
            ...((ctx.state as any).data || {}),
            input: {
              ...(((ctx.state as any).data?.input as Record<string, unknown>) || {}),
              ...inputData(args),
            },
          },
        }),
        // Runtime override: also inject args into the subgraph's data.input
        { input: args },
      );
      // executeGraph returns { [outputField]: subgraphData }
      return (result as Record<string, unknown>)?._subgraphResult ?? result;
    },
  };
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Resolve a list of tool refs. Resolution is async because graph-as-tool
 * lookups hit the database. Native + MCP refs resolve synchronously.
 *
 * @param refs   - Tool refs from the neuron step config
 * @param state  - Current graph state (used to read mcpClient + _graphRegistry)
 *
 * @throws if any ref fails to resolve. Callers should wrap in try/catch and
 *         convert to a step-level error if they want to soft-fail.
 */
export async function resolveTools(
  refs: ToolRef[],
  state: Record<string, unknown>,
): Promise<ResolvedTool[]> {
  const out: ResolvedTool[] = [];
  const loans = environmentLoans(state);
  const normalized = refs.map(normalise);
  const listedTools = normalized.filter(t => t.source === 'native').map(t => t.name);
  for (const norm of normalized) {
    switch (norm.source) {
      case 'native': {
        const tool = resolveNative(norm.name, norm.descriptionOverride, listedTools);
        if (loans) {
          tool.inputSchema = loans.schema(tool.name, tool.inputSchema, (state.data as any)?.environmentId);
          if (tool.name === 'device_describe') tool.description = 'Show the selected device and permitted commands without querying firmware.';
          if (tool.name === 'device_run') tool.description = 'Send one permitted keyboard or mouse command to the connected host.';
        }
        out.push(tool);
        break;
      }
      case 'mcp':
        out.push(resolveMcp(norm.name, norm.descriptionOverride, state));
        break;
      case 'graph':
        out.push(await resolveGraph(norm.name, norm.descriptionOverride, state));
        break;
      case 'hosted':
        // Provider-executed — has no name/description/schema/executor on our
        // side and must NOT be flattened into a function declaration. Callers
        // partition these out first (partitionToolRefs); skipping here keeps
        // a stray hosted ref from crashing resolution.
        break;
    }
  }
  return out;
}

/**
 * Split tool refs into the two execution categories:
 *
 *   - `clientRefs`          — redbtn executes these (native / MCP / graph).
 *                             They resolve through {@link resolveTools} and
 *                             run the tool-use loop exactly as before.
 *   - `hostedCapabilities`  — the PROVIDER executes these. Normalised
 *                             capability names (`web_search`, …) to be mapped
 *                             to wire specs via the hosted capability matrix
 *                             and appended raw to the `bindTools()` array.
 *
 * The two coexist: a neuron can have hosted search AND its own MCP tools in
 * one call.
 */
export function partitionToolRefs(refs: ToolRef[]): {
  clientRefs: ToolRef[];
  hostedCapabilities: string[];
} {
  const clientRefs: ToolRef[] = [];
  const hostedCapabilities: string[] = [];
  for (const ref of refs) {
    const norm = normalise(ref);
    if (norm.source === 'hosted') {
      if (!hostedCapabilities.includes(norm.name)) hostedCapabilities.push(norm.name);
    } else {
      clientRefs.push(ref);
    }
  }
  return { clientRefs, hostedCapabilities };
}

/**
 * Convert a list of resolved tools into the LangChain-binding shape.
 * `model.bindTools()` accepts an array of objects with `name`,
 * `description`, and `schema` (JSON Schema). Some providers may additionally
 * accept `function` shapes; the LangChain core normalises both.
 */
/**
 * Recursively sanitize JSON schema for LLM provider function declaration compatibility.
 * Gemini's function-declaration `Schema` (OpenAPI subset, protobuf-parsed) rejects
 * the WHOLE request on a keyword it does not know, so:
 *   - union type arrays (`type: ['string', 'null']`) collapse to the single type;
 *   - `exclusiveMinimum` / `exclusiveMaximum` (400 "Unknown name
 *     exclusiveMinimum", seen with the Elite Entries MCP tools on
 *     gemini-2.5-flash and gemini-3.8-flash) become an inclusive `minimum` /
 *     `maximum` when none is set — the tool still validates its own input;
 *   - `const` becomes a one-value `enum` for strings and is dropped otherwise;
 *   - a fixed-position list (`items: [a, b]`) becomes a list of either kind with the same length;
 *   - `propertyNames` is dropped.
 * Keywords are only rewritten when their value has the keyword's shape, so a
 * PROPERTY that happens to be named `const` or `exclusiveMinimum` (an object
 * value) is left alone. Other providers accept the narrowed schema unchanged.
 */
export function sanitizeSchemaForProvider(schema: any): any {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) {
    return schema.map(sanitizeSchemaForProvider);
  }
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      // The keys in here are names the tool chose, never keywords.
      clean.properties = Object.fromEntries(Object.entries(value).map(([name, s]) => [name, sanitizeSchemaForProvider(s)]));
    } else if (key === 'propertyNames') {
      continue;
    } else if (key === 'items' && Array.isArray(value)) {
      const kinds = [...new Map(value.map((s) => [JSON.stringify(s), sanitizeSchemaForProvider(s)])).values()];
      clean.items = kinds.length === 1 ? kinds[0] : { anyOf: kinds };
      clean.minItems ??= value.length;
      clean.maxItems ??= value.length;
    } else if (key === 'additionalItems') {
      continue;
    } else if (key === 'type' && Array.isArray(value)) {
      const nonNullTypes = value.filter((t) => t !== 'null');
      if (nonNullTypes.length === 1 && typeof nonNullTypes[0] === 'string') {
        clean.type = nonNullTypes[0];
      }
    } else if ((key === 'exclusiveMinimum' || key === 'exclusiveMaximum') && (typeof value === 'number' || typeof value === 'boolean')) {
      const bound = key === 'exclusiveMinimum' ? 'minimum' : 'maximum';
      if (typeof value === 'number' && (schema as Record<string, unknown>)[bound] === undefined) clean[bound] = value;
    } else if (key === 'const' && (value === null || typeof value !== 'object')) {
      if (typeof value === 'string' && (schema as Record<string, unknown>).enum === undefined) clean.enum = [value];
    } else if (value && typeof value === 'object') {
      clean[key] = sanitizeSchemaForProvider(value);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export function toBindToolsPayload(tools: ResolvedTool[]): Array<{
  name: string;
  description: string;
  schema: Record<string, unknown>;
}> {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    schema: sanitizeSchemaForProvider(t.inputSchema || {}),
  }));
}
