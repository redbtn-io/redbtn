/**
 * Graph System Type Definitions
 *
 * Defines the structure for storing and compiling graph configurations.
 * All nodes are universal nodes — the graph compiler routes every node
 * through the same universalNode function, which loads its config from
 * the `nodes` collection in MongoDB by `config.nodeId`.
 */

/**
 * System default graph IDs (Phase 2: Dynamic Graph System)
 * Default graphs are stored with userId: 'system' and isDefault: true in MongoDB
 * These constants provide convenient access to system default graph IDs
 */
export const SYSTEM_TEMPLATES = {
  SIMPLE: 'red-chat',
  DEFAULT: 'red-assistant',
  // Future system graphs:
  // RESEARCH: 'research-assistant',
  // AUTOMATION: 'automation-agent',
  // ENTERPRISE: 'enterprise-workflow'
} as const;

export type SystemTemplateId = typeof SYSTEM_TEMPLATES[keyof typeof SYSTEM_TEMPLATES];

/**
 * Node definition in graph configuration
 */
export interface GraphNodeConfig {
  /** Unique node identifier within the graph (e.g., "context", "router") */
  id: string;
  /** Optional neuron override for this specific node (null = use user default) */
  neuronId?: string | null;
  /**
   * Node configuration — must include nodeId to look up the node config from MongoDB.
   *
   * - nodeId: string - The node to load from the `nodes` collection
   * - parameters?: Record<string, any> - Parameter overrides for this node instance
   *
   * Example:
   * {
   *   nodeId: "router",
   *   parameters: {
   *     temperature: 0.3,
   *     fallbackDecision: "respond"
   *   }
   * }
   */
  config?: {
    nodeId?: string;
    parameters?: Record<string, any>;
    [key: string]: any;
  };
}

/**
 * Edge definition in graph configuration
 * Can be either simple (direct connection), conditional (branching logic),
 * parallel (fan-out to multiple nodes), or join (fan-in barrier).
 */
export interface GraphEdgeConfig {
  /** Source node ID or "__start__". Not required for join edges (use `join` instead). */
  from: string;
  /** Target node ID or "__end__" (for simple edges and join edges) */
  to?: string;
  /** Optional condition expression for conditional edges */
  condition?: string;
  /** For conditional edges: map of condition results to target node IDs */
  targets?: Record<string, string>;
  /** Default target if condition evaluates false or undefined */
  fallback?: string;
  /** Fan-out: fire all listed nodes in parallel */
  parallel?: string[];
  /** Fan-in: wait for all listed sources before firing `to` */
  join?: string[];
}

/**
 * Graph-level configuration options
 */
export interface GraphGlobalConfig {
  /** Managed agent checkout. Only actual inactivity can time out the run. */
  lane?: boolean;
  /** Maximum number of planner replans allowed (default: 3) */
  maxReplans?: number;
  /** Maximum search loop iterations (default: 5) */
  maxSearchIterations?: number;
  /** Maximum execution time in seconds (default: 300) */
  timeout?: number;
  /** Enable precheck node for pattern matching (default: true) */
  enableFastpath?: boolean;
  /** Default neuron role for nodes without specific assignment */
  defaultNeuronRole?: 'chat' | 'worker' | 'specialist';
  /** Maximum recursion limit / step cycles before termination (default: 10000, max: 100000) */
  recursionLimit?: number;
}

/**
 * Node position for Studio visual layout
 */
export interface NodePosition {
  x: number;
  y: number;
}

/**
 * Share permission for collaborative editing
 */
export interface SharePermission {
  userId: string;
  permission: 'view' | 'edit';
  sharedAt?: Date;
}

/**
 * Complete graph configuration (stored in MongoDB)
 * This is the authoritative source for graph structure and behavior
 */
export interface GraphConfig {
  /** Unique graph identifier (e.g., "red-graph-default", "user_123_custom") */
  graphId: string;
  /** Owner user ID: "system" for defaults, user ID for custom graphs */
  userId: string;
  /**
   * Input schema (JSON Schema describing the graph's expected input state).
   *
   * Used at runtime to validate incoming inputs and — when
   * `publishAsTool` is true — also to generate the LLM-facing tool schema
   * for graph-as-tool dispatch from a neuron step's attached tools.
   */
  inputSchema?: Record<string, any>;
  /**
   * If true, this graph can be referenced as a tool from a neuron step
   * (e.g. `tools: ['graph:my-research']`).
   *
   * The engine generates the LLM-facing tool schema from `inputSchema` and
   * the description from `toolDescription`. When the LLM invokes the tool,
   * the engine dispatches through the existing graph-step executor and
   * returns the subgraph's terminal state to the calling LLM as the
   * tool_result.
   *
   * Default: false (graph is callable as a subgraph but not as an LLM tool).
   */
  publishAsTool?: boolean;
  /**
   * Description shown to the LLM when this graph is bound as a tool.
   *
   * Required when `publishAsTool` is true. If omitted, the resolver falls
   * back to `name` and finally to `Subgraph: ${graphId}`.
   */
  toolDescription?: string;
  /** Default input values (for scheduled/automated workflows) */
  defaultInput?: Record<string, any>;
  /** Graph-level parameter defaults layered under every node's parameters (available as {{parameters.xxx}}) */
  parameters?: Record<string, any>;
  /** Output configuration for the graph */
  outputConfig?: {
    streaming?: boolean;
    persistResult?: boolean;
    webhookUrl?: string | null;
    notifyEmail?: string | null;
  };
  /** Input capabilities — how clients can interact with this graph.
   *  Note: 'automation' is not listed — every graph/stream can be driven
   *  by automations, so the tag carries no signal. */
  interfaces?: ('chat' | 'audio' | 'live' | 'images' | 'attachments')[];
  /** Output modalities — what the graph can produce */
  outputModalities?: ('text' | 'audio')[];
  /**
   * Capabilities this graph offers to OTHER agents in the same conversation.
   * Distinct from `interfaces` (which is "how clients interact with me"):
   * `provides` is "what services I expose to my peers in a multi-agent room."
   *
   * - `stt`: graph emits transcribed user audio as user:text events that
   *   other agents in the conversation can consume. The conversation's
   *   `audio.sttEngineId` may elect this graph as the room's STT engine.
   * - `tts`: graph synthesizes assistant audio for messages from other
   *   agents (future — wired but not yet routed to in v1).
   */
  provides?: {
    stt?: boolean;
    tts?: boolean;
  };
  /** True for system-provided template graphs */
  isDefault: boolean;
  /** True for protected system graphs */
  isSystem?: boolean;
  /** True if graph cannot be edited directly (must be forked) */
  isImmutable?: boolean;
  /** Parent graph ID if this is a fork/clone */
  parentGraphId?: string;
  /** Display name for UI presentation */
  name: string;
  /** User-facing description of graph purpose */
  description?: string;
  /** Minimum account tier required (AccountLevel enum value) */
  tier: number;
  /** Semantic version for graph updates (default: "1.0.0") */
  version?: string;
  /** All nodes in the graph */
  nodes: GraphNodeConfig[];
  /** All edges (simple and conditional) */
  edges: GraphEdgeConfig[];
  /** Per-node neuron assignments (nodeId → neuronId) */
  neuronAssignments?: Record<string, string>;
  /** Graph-level configuration options */
  config?: GraphGlobalConfig;
  /** Top-level recursion limit override (default: 10000, max: 100000) */
  recursionLimit?: number;
  /**
   * Capability profile for this graph (the permissions layer).
   *
   * Attaching a profile changes behavior in TWO opposite directions, and both
   * matter when authoring one:
   *
   *   - DATA resources (`state` / `knowledge`) are fail-OPEN. A graph with NO
   *     `capabilities` field is UNPROFILED → unrestricted (today's behavior,
   *     fully backward-compatible). Attaching ANY profile flips them to
   *     enforced, so a profile that grants only `exec` also REVOKES the data
   *     access the graph previously had implicitly.
   *   - HIGH-RISK resources (`exec` / `computer` / `environment`) are
   *     fail-CLOSED: denied unless a profile explicitly grants them. An
   *     unprofiled graph therefore cannot run `ssh_shell` / `run_command` at
   *     all (only `PERMISSIONS_SHADOW=true` downgrades that denial to a log).
   *
   * Shape: `{ name, description?, capabilities: [{ resource, actions[], selector }] }`.
   * The unions below MIRROR `lib/permissions/types.ts` (`CapabilityResource` /
   * `CapabilityAction`) structurally rather than importing them, to keep the
   * graph types free of a hard dependency on the permissions module; the engine
   * normalizes this value via `resolveCapabilityProfile()` at run start.
   * A declaration grants nothing by itself: the account's grants are a ceiling
   * over it (docs/account-grants.md).
   * `lib/permissions/redops-profile.ts` carries a compile-time guard that fails
   * the build if the two definitions drift apart.
   */
  capabilities?: {
    name?: string;
    description?: string;
    capabilities: Array<{
      // Must list EVERY CapabilityResource. It stopped at 'environment' when
      // #425 gated conversation/graph/run/web/task/..., so no type-checked
      // profile could grant conversation:read and profiles silently lacked it.
      resource:
        | 'state'
        | 'knowledge'
        | 'elements'
        | 'exec'
        | 'workspace'
        | 'computer'
        | 'environment'
        | 'graph'
        | 'node'
        | 'tool'
        | 'automation'
        | 'run'
        | 'conversation'
        | 'stream'
        | 'communication'
        | 'web'
        | 'task'
        | 'browser'
        | 'device';
      actions: Array<'read' | 'write' | 'create' | 'delete' | 'execute' | 'control'>;
      selector: string;
    }>;
  };
  /** Node positions for visual editor (nodeId → {x, y}) */
  layout?: Record<string, NodePosition>;
  /** Base64-encoded thumbnail image for library view */
  thumbnail?: string;
  /** Whether graph is visible in public library */
  isPublic?: boolean;
  /** Original graph ID if this was forked */
  forkedFrom?: string;
  /** Tags for categorization and search */
  tags?: string[];
  /** Users with shared access */
  sharedWith?: SharePermission[];
  /** Creation timestamp */
  createdAt?: Date;
  /** Last update timestamp */
  updatedAt?: Date;
  /** Number of times this graph has been executed */
  usageCount?: number;
}

/**
 * Compiled graph result (runtime representation)
 * Returned by GraphRegistry after JIT compilation
 */
export interface CompiledGraph {
  /** Graph identifier */
  graphId: string;
  /** Original configuration */
  config: GraphConfig;
  /** Compiled LangGraph StateGraph instance */
  graph: any;
  /** Timestamp when graph was compiled */
  compiledAt: Date;
}

/**
 * Type guard to check if a string is a valid system template ID
 */
export function isSystemTemplate(value: string): value is SystemTemplateId {
  return Object.values(SYSTEM_TEMPLATES).includes(value as SystemTemplateId);
}
