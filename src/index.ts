/**
 * @file src/red.ts
 * @description The core library for the Red AI agent.
 */

// Load environment variables from .env early for library modules
import 'dotenv/config';
import { channelKey } from './lib/channel';

import { ChatOllama } from "@langchain/ollama";
import { ChatOpenAI } from "@langchain/openai";
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';

import { MemoryManager } from "./lib/memory/memory";
import { createGeminiModel, createOpenAIModel } from "./lib/models";
import * as background from "./functions/background";
import { McpRegistry, type McpToolScope } from "./lib/mcp/registry";
import { GraphRegistry } from "./lib/graphs/GraphRegistry";
import { NeuronRegistry } from "./lib/neurons/NeuronRegistry";
import { createLogger } from "./lib/utils/logger";
import { RedLog } from "@redbtn/redlog";
import { OrphanReaper, type ReaperDb } from "./lib/run/orphan-reaper";
import { runControlRegistry } from "./lib/run/RunControlRegistry";

// MCP static rosters: workers pass cached tool definitions (name, description,
// inputSchema) to `mcpRegistry.registerStaticServer`. Exported so a worker can
// feature-detect an engine that keeps those schemas.
export { normalizeStaticRoster } from "./lib/mcp/registry";
export type { StaticToolSpec } from "./lib/mcp/registry";

// Export database utilities for external use
export {
  getDatabase,
  resetDatabase,
  DatabaseManager,
  StoredMessage,
  Conversation,
  BaseDocument,
} from "./lib/memory/database";

// Export thinking utilities for DeepSeek-R1 and similar models
export { extractThinking, logThinking, extractAndLogThinking } from "./lib/utils/thinking";

// Export RAG (Retrieval-Augmented Generation) components
export {
  VectorStoreManager,
  DEFAULT_SIMILARITY_THRESHOLD,
  DocumentChunk,
  SearchResult,
  ChunkingConfig,
  SearchConfig,
  CollectionStats,
  SyncDocumentResult,
  EmbeddingProgressCallback
} from "./lib/memory/vectors";

// Export document parser (PDF / DOCX / XLSX / CSV / JSON / text / markdown)
export { DocumentParser } from "./lib/memory/documentParser";
export type { ParsedDocument } from "./lib/memory/documentParser";

// Export MCP (Model Context Protocol) components
// SystemServerSSE/RagServerSSE/ContextServerSSE removed in Phase A of native-tools
// restructure (TOOL-HANDOFF.md §2). WebServerSSE removed in Phase B-1 (web pack).
// All bundled MCP servers are gone — their tools live as native (in-process) tools.
export {
  McpClient,
  McpRegistry,
  McpServer,
  Tool,
  CallToolResult,
  ServerRegistration,
  McpToolScope,
} from "./lib/mcp";

// Export registries
export { universalNodeRegistry, getUniversalNode, getUniversalNodeRaw } from "./lib/registry/UniversalNodeRegistry";

// Export universal node types (step configs, step type union)
export type {
  StepType,
  NeuronStepConfig,
  ToolStepConfig,
  TransformStepConfig,
  ConditionalStepConfig,
  LoopStepConfig,
  ConnectionStepConfig,
  GraphStepConfig,
  UniversalStep,
  NodeConfig,
} from "./lib/nodes/universal/types";

// Export ParserExecutor for external use (e.g. SessionManager)
export { ParserExecutor } from "./lib/nodes/universal/executors/parserExecutor";
export type { ParserToolExecutor } from "./lib/nodes/universal/executors/parserExecutor";

// Export graph execution
export { run, isStreamingResult } from "./functions/run";

/** For the `mongoose.connect()` of a process that executes runs: starting one then outlasts a 45 s restart. */
export const runMongoOptions = { serverSelectionTimeoutMS: 60_000 };
export type { RunOptions, RunResult, StreamingRunResult, ConnectionFetcher } from "./functions/run";

export { setGatewaySigner, type GatewaySigner } from "./lib/tools/all/gateway";

// Export run utilities (used by SSE stream endpoints)
export { RunKeys } from "./lib/run/types";
export type { AudioChunkEvent, AttachmentEvent, AttachmentKind } from "./lib/run/types";

// Export chat-components (frozen v1 ChatComponentSpec schema + validator).
// See ~/assistant/chat-epic-4-interactive-signoff.md for the sign-off doc.
export {
  CHAT_COMPONENT_SPEC_SCHEMA_VERSION,
  CHAT_COMPONENT_TYPES,
  CHAT_COMPONENT_CHANNELS,
  CHAT_COMPONENT_SURFACES,
  CHAT_COMPONENT_SPEC_JSON_SCHEMA,
  FOLLOWUP_TEXT_MAX_LENGTH,
  validateChatComponentSpec,
  assertChatComponentSpec,
  ChatComponentSpecValidationError,
} from './lib/chat-components';
export type {
  ChatComponentSpec,
  ChatComponentType,
  ChatComponentChannel,
  ChatComponentSurface,
  ChatComponentInteraction,
  WidgetBinding,
  ValidateResult,
} from './lib/chat-components';
export {
  classifyRunProgressStaleness,
  normalizeLastProgressAt,
} from "./lib/run";
export type {
  AutomationRunProgressRecord,
  GenerationProgressRecord,
  RedisRunProgressRecord,
  RunProgressHeartbeat,
  RunProgressReadableRecord,
  RunProgressStalenessOptions,
  RunProgressStalenessResult,
} from "./lib/run";
export {
  getRunState,
  getActiveRunForConversation,
  publishRunError,
  publishRunInterrupt,
  publishRunComponentEvent,
  drainRunComponentEvents,
  ARCHIVE_QUEUE_NAMES,
} from "./lib/run/run-publisher";
export type { ComponentInteractionEvent } from "./lib/run/run-publisher";

// Export unified run trigger types and enrichment pipeline (Phase 1)
export type {
  TriggerType,
  TriggerSource,
  TriggerMetadata,
  Trigger,
  TriggeredRun,
  EnrichedInput,
  EnrichmentResult,
  AutomationTriggeredBy,
  EnrichInputOptions,
  AttachmentRef,
} from "./lib/run";
export { LEGACY_TRIGGER_MAP, toTriggerType, enrichInput, SecretsDelegationError, SecretsOrgError } from "./lib/run";

// Cross-process orphan DETECTION surface — consumed by @redbtn/worker's
// requeue-on-boot recovery so it reuses the reaper's exact orphan definition.
export {
  findOrphanedRuns,
  hasRecoveryClaim,
  reapOrphanedRuns,
  ORPHAN_REAPED_COLLECTIONS,
} from "./lib/run";
export type {
  ReaperDb,
  ReaperRedis,
  ReaperDbProvider,
  OrphanRunInfo,
  TerminalRunInfo,
  FindOrphanedRunsResult,
  ReapOrphanedRunsOptions,
  ReapOrphanedRunsResult,
} from "./lib/run";

// For the usage:events consumer (@redbtn/worker), in place of redToken's
// MeteringPipeline, which drops the cache and reasoning counts.
export { NeuronMetadataPipeline } from "./lib/run";

// Automation concurrency limiter (atomic, zombie-aware cap enforcement).
export {
  AutomationConcurrencyLimiter,
  AUTOMATION_CONCURRENCY_MODES,
  DEFAULT_TRIGGER_ID,
  normalizeAutomationConcurrency,
  resolveEffectiveConcurrency,
  effectiveCap,
  tryAcquireAutomationSlot,
  heartbeatAutomationSlot,
  releaseAutomationSlot,
} from "./lib/run";
export type {
  AutomationConcurrencyMode,
  AutomationConcurrencyConfig,
  AutomationTriggerConcurrency,
  RawAutomationConcurrency,
  ResolvedConcurrency,
  AutomationConcurrencySlot,
  AdmissionDecision,
  TryAcquireOptions,
} from "./lib/run";

// Export TTS / Voice utilities
export { TtsChunker, findBreakPoint, synthesize, isTtsAvailable, AudioStreamPipeline } from './lib/tts';
export { transcribe, isSttAvailable, VoiceClient } from './lib/tts';
export type { SynthesizeOptions, AudioStreamPipelineOptions, TranscribeOptions, TranscribeResult, VoiceClientOptions } from './lib/tts';

// Export conversation streaming
export { ConversationPublisher, createConversationPublisher, ConversationKeys } from './lib/conversation';
export type { ConversationEvent, ConversationAttachmentEvent } from './lib/conversation';
export { resolveResponseKind, storedMessageKind, errorTurnNote, RESPONSE_KIND_FIELD } from './lib/conversation/response-kind';
export type { MessageTimes } from './lib/conversation/message-times';
export type { ResponseKind } from './lib/conversation/response-kind';

// Export stream session pub/sub
export {
  StreamEventPublisher,
  createStreamEventPublisher,
  sanitizeStreamEvent,
  MAX_STREAM_EVENT_TEXT_CHARS,
  MAX_REPLAY_EVENTS_PER_SESSION,
  StreamSessionKeys,
  StreamSessionConfig,
} from './lib/streams';
export { redactSensitive } from './lib/utils/redact-sensitive';
export type {
  StreamEvent,
  StreamEventType,
  StreamEventPublisherOptions,
  StreamSessionState,
  StreamSessionStartEvent,
  StreamSessionReadyEvent,
  StreamSessionEndEvent,
  StreamSessionErrorEvent,
  StreamAudioInEvent,
  StreamAudioOutEvent,
  StreamTextInEvent,
  StreamTextOutEvent,
  StreamToolCallEvent,
  StreamToolResultEvent,
  StreamSubgraphResultEvent,
} from './lib/streams';

// Export Environments runtime (Phase A — long-running SSH/SFTP sessions)
export {
  EnvironmentManager,
  environmentManager,
  EnvironmentSession,
  EXEC_MAX_OUTPUT_BYTES,
  BUFFER_MAX_COMMANDS,
  BUFFER_MAX_BYTES,
  ENV_DEFAULTS,
  EnvironmentClosedError,
  EnvironmentTimeoutError,
  EnvironmentBufferOverflowError,
  // Phase B helpers — schema lookup + access check + secret resolution
  loadAndResolveEnvironment,
  EnvironmentNotFoundError,
  EnvironmentAccessDeniedError,
  EnvironmentSecretMissingError,
  EnvironmentSharedSecretMissingError,
} from './lib/environments';

// Release-channel Redis namespacing (REDBTN_CHANNEL; prod = unprefixed keys)
export {
  channelKey,
  redbtnChannel,
  isDefaultRedbtnChannel,
  bullmqPrefix,
  DEFAULT_REDBTN_CHANNEL,
} from './lib/channel';
export type {
  // Manager / session config
  EnvironmentManagerOptions,
  EnvironmentSessionOptions,
  SshClientFactory,
  OnExecCompleteHandler,
  // Doc shapes
  IEnvironment,
  IEnvironmentLog,
  EnvironmentReconnectPolicy,
  // Lifecycle
  EnvironmentLifecycleState,
  EnvironmentLifecycleEvent,
  EnvironmentExecCompletedEvent,
  EnvironmentStatus,
  // Exec / SFTP
  ExecOptions,
  ExecResult,
  SftpStatResult,
  SftpDirEntry,
  SftpReadOptions,
  SftpWriteOptions,
  // Pending buffer
  PendingCommand,
  // Phase B
  LoadEnvironmentDeps,
} from './lib/environments';

// Workspaces subsystem (containerized execution substrates + CAS checkouts)
export * from './lib/workspaces/index.js';

// Shared worker CLI memory budget and occupancy inspection
export {
  CLI_PROVIDERS,
  CLAUDE_CODE_WEIGHT_MB,
  AGY_CLI_WEIGHT_MB,
  CODEX_CLI_WEIGHT_MB,
  OPENCODE_WEIGHT_MB,
  COPILOT_SDK_WEIGHT_MB,
  DEFAULT_CLI_WEIGHTS_MB,
  DEFAULT_WORKER_MEMORY_RESERVE_MB,
  CLI_WEIGHT_ENV_VARS,
  CLI_MAX_CONCURRENT_ENV_VARS,
  isCliProvider,
  parseCgroupMemoryLimitBytes,
  readContainerMemoryLimit,
  resolveCliWeightMb,
  resolveProviderMaxConcurrent,
  resolveCliMemoryBudget,
  getCliBudgetSnapshot,
  canFitCliProvider,
  onCliBudgetChange,
} from './lib/nodes/universal/executors/cli-slot';
export type {
  CliProvider,
  CliBudgetLimitSource,
  ContainerMemoryLimit,
  CliMemoryBudgetInfo,
  CliBudgetSnapshot,
} from './lib/nodes/universal/executors/cli-slot';

// --- Type Definitions ---

/**
 * Defines the configuration required to initialize the Red instance.
 */
export interface RedConfig {
  redisUrl: string; // URL for connecting to the Redis instance, global state store
  vectorDbUrl: string; // URL for connecting to the vector database, short to medium term memory
  databaseUrl: string; // URL for connecting to the traditional database, long term memory
  llmEndpoints?: { [agentName: string]: string }; // Map of named agents to specific LLM endpoint URLs
  /** @deprecated LLM endpoints are now configured via neuron configs in MongoDB. Use neuronRegistry instead. */
  chatLlmUrl?: string;
  /** @deprecated LLM endpoints are now configured via neuron configs in MongoDB. Use neuronRegistry instead. */
  workLlmUrl?: string;
}

/**
 * Defines optional parameters for on-demand invocations,
 * providing context about the request's origin.
 */
export interface InvokeOptions {
  source?: {
    device?: 'phone' | 'speaker' | 'web';
    application?: 'redHome' | 'redChat' | 'redAssistant';
  };
  stream?: boolean; // Flag to enable streaming responses
  conversationId?: string; // Optional conversation ID - will be auto-generated if not provided
  generationId?: string; // Optional generation ID - will be auto-generated if not provided
  messageId?: string; // Optional message ID for Redis pub/sub streaming
  userMessageId?: string; // Optional user message ID from client request (stored in memory)
}

// --- The Red Library Class ---

/**
 * Resolve the Mongo db handle the orphan reaper marks runs terminal against.
 * Uses the engine's bundled mongoose connection (the worker connects it before
 * `Red.load()`), mirroring how `functions/run.ts` obtains its heartbeat-mirror
 * collections. Returns null when Mongo is not connected — the reaper then
 * skips the sweep rather than throwing.
 */
async function getReaperDb(): Promise<ReaperDb | null> {
  try {
    const mongoose = await import('mongoose');
    const db = mongoose.default.connection?.db;
    return (db ?? null) as unknown as ReaperDb | null;
  } catch (err) {
    console.warn('[Red] Orphan reaper could not resolve Mongo db:', err);
    return null;
  }
}

/**
 * The primary class for the Red AI engine. It encapsulates the agent's
 * core logic, state management, and interaction models.
 */
export class Red {
  private readonly config: RedConfig;
  private isLoaded: boolean = false;
  private isThinking: boolean = false;
  private baseState: object = {};
  private nodeId?: string;
  private heartbeatInterval?: NodeJS.Timeout;
  /** Cross-process orphan reaper (startup reconciliation + periodic sweep). */
  private orphanReaper?: OrphanReaper;

  // Properties to hold the configured model instances
  /**
   * @deprecated Use neuronRegistry.getModel() instead.
   * LLM endpoints are now configured via neuron configs in MongoDB.
   * This property is no longer initialized -- accessing it will throw at runtime.
   */
  public chatModel!: ChatOllama;
  /**
   * @deprecated Use neuronRegistry.getModel() instead.
   * LLM endpoints are now configured via neuron configs in MongoDB.
   * This property is no longer initialized -- accessing it will throw at runtime.
   */
  public workerModel!: ChatOllama;
  public openAIModel?: ChatOpenAI;
  public geminiModel?: ChatGoogleGenerativeAI;
  public memory!: MemoryManager;
  public redlog!: RedLog;
  public mcpRegistry!: McpRegistry;
  public graphRegistry!: GraphRegistry;
  public neuronRegistry!: NeuronRegistry;
  public log: any;
  public redis!: any; // Redis client for heartbeat and run execution

  /**
   * Constructs a new instance of the Red AI engine.
   * @param config The configuration object required for initialization.
   */
  constructor(config: RedConfig) {
    this.config = config;

    // Initialize optional model instances (OpenAI, Gemini)
    // Note: chatModel and workerModel are deprecated. The neuron system in MongoDB
    // is now the source of truth for LLM endpoints. Use neuronRegistry.getModel() instead.
    // These properties are intentionally left uninitialized.
    this.openAIModel = createOpenAIModel();
    this.geminiModel = createGeminiModel();

    // Initialize memory manager
    this.memory = new MemoryManager(config.redisUrl);

    // Initialize Redis connection
    const redis = new (require('ioredis'))(config.redisUrl);
    this.redis = redis;

    // Initialize RedLog for structured logging via @redbtn/redlog (used by RunPublisher)
    this.redlog = RedLog.create({
      redisUrl: config.redisUrl,
      mongoUri: config.databaseUrl,
      prefix: channelKey('redlog'),
      namespace: 'run',
      console: false,
    });

    // Initialize MCP registry for tool servers
    this.mcpRegistry = new McpRegistry();

    // Initialize graph and neuron registries for run() execution
    this.graphRegistry = new GraphRegistry({ databaseUrl: config.databaseUrl });
    this.neuronRegistry = new NeuronRegistry({ databaseUrl: config.databaseUrl });
    this.log = createLogger('Red');
  }

  // --- Private Internal Methods ---

  /**
   * The internal engine that executes a specified graph with the given state and options.
   * All graph-running logic is centralized here.
   * @private
   */
  private async _invoke(
    graphName: string,
    localState: object,
    options?: InvokeOptions
  ): Promise<any> {
    if (!this.isLoaded) {
      throw new Error("Red instance is not loaded. Please call load() before invoking a graph.");
    }

    // TODO: Implement the actual LangGraph execution logic.
    // This function will select a graph from a library based on `graphName`,
    // merge the `baseState` and `localState`, and execute the graph.

    const result = {
      output: `Output from ${graphName}`,
      timestamp: new Date().toISOString()
    };

    return result;
  }

  // --- Public API ---

  /**
   * Initializes the Red instance by connecting to data sources and loading the base state.
   * This method must be called before any other operations.
   * @param nodeId An optional identifier for this specific instance, used for distributed systems.
   */
  public async load(nodeId?: string): Promise<void> {
    if (this.isLoaded) {
      return;
    }

    if (nodeId) {
      this.nodeId = nodeId;
    } else {
      // Generate a default nodeId if not provided
      this.nodeId = `node_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    }

    process.stdout.write(`\rLoading node: ${this.nodeId}...`);

    // TODO: Implement the actual state fetching logic from Redis using `this.config.redisUrl`.
    // The `nodeId` can be used to fetch a specific state for recovery or distributed operation.

    this.baseState = { loadedAt: new Date(), nodeId: this.nodeId };
    this.isLoaded = true;

    // Bundled MCP servers (system/rag/context/web) all deleted as part of the
    // native-tools restructure (TOOL-HANDOFF.md §2). Their tools live as native
    // (in-process) tools in src/lib/tools/native/ and are registered by
    // NativeToolRegistry. mcpRegistry remains live for *user-supplied* MCP
    // connections registered at runtime (see worker/MCP connection management).
    process.stdout.write(`\r✓ Red AI initialized\n`);

    // Start heartbeat to register node as active
    this.heartbeatInterval = background.startHeartbeat(this.nodeId, this.redis);

    // Cross-process orphan reaper. Runs in EVERY engine process (independent of
    // the scheduler, which is disabled on worker-only replicas), so a run left
    // `status:'running'` by a crashed/recycled engine self-heals: reconciled
    // once on boot, then swept periodically. Fully guarded — a reaper failure
    // must never break engine startup.
    try {
      this.orphanReaper = new OrphanReaper({
        redis: this.redis,
        getDb: getReaperDb,
        reapLanes: async db => {
          const { recoverLanes } = await import('./lib/workspaces/rescue');
          return recoverLanes(db as unknown as import('mongodb').Db);
        },
        nodeId: this.nodeId,
      });
      await this.orphanReaper.startupReconcile();
      this.orphanReaper.start();
    } catch (error) {
      console.warn('[Red] Orphan reaper failed to start (non-fatal):', error);
    }
  }

  /**
   * Gets a list of all currently active nodes.
   * @returns Array of active node IDs
   */
  public async getActiveNodes(): Promise<string[]> {
    return background.getActiveNodes(this.redis);
  }

  /**
   * Starts the autonomous, continuous "thinking" loop. The loop runs internally
   * until `stopThinking()` is called.
   */
  public async think(): Promise<void> {
    if (!this.isLoaded) {
      throw new Error("Red instance is not loaded. Please call load() before thinking.");
    }
    if (this.isThinking) {
      return;
    }

    this.isThinking = true;

    do {
      await this._invoke('cognitionGraph', { cycleType: 'autonomous' });

      // Delay between cycles to prevent runaway processes and manage resource usage.
      await new Promise(resolve => setTimeout(resolve, 2000)); // 2-second delay

    } while (this.isThinking);
  }

  /**
   * Signals the internal `think()` loop to stop gracefully after completing its current cycle.
   */
  public stopThinking(): void {
    if (!this.isThinking) {
      return;
    }
    this.isThinking = false;
  }

  /**
   * Gracefully shuts down the Red instance, stopping heartbeat and cleaning up resources.
   */
  public async shutdown(options?: { markInFlightInterrupted?: boolean }): Promise<void> {
    console.log(`[Red] Shutting down node: ${this.nodeId}...`);

    // Stop thinking if active
    this.stopThinking();

    // Stop heartbeat. Awaited further down: with Redis gone it must not keep the
    // runs below from being marked in MongoDB.
    const heartbeatStopped = background.stopHeartbeat(this.nodeId, this.redis, this.heartbeatInterval);
    this.heartbeatInterval = undefined;

    // SIGTERM graceful marking: stop the periodic sweep and best-effort mark
    // THIS process's own in-flight runs interrupted before exit (a graceful
    // redrun restart should not create orphans in the first place). Runs BEFORE
    // redis.quit() since it needs Redis. Fully guarded.
    // `markInFlightInterrupted` (default true) is the #276 graceful marking:
    // best-effort mark THIS process's own in-flight runs interrupted so a clean
    // restart never creates orphans. A caller that has ALREADY drained on SIGTERM
    // and wants runs that outlived the drain grace to be re-dispatched by the
    // NEXT engine (requeue-on-boot) passes `false` — those runs are then LEFT
    // `running` for detection on the next boot instead of being marked terminal
    // here.
    const markInFlightInterrupted = options?.markInFlightInterrupted ?? true;
    if (this.orphanReaper) {
      try {
        this.orphanReaper.stop();
        if (markInFlightInterrupted) {
          const reason = 'engine-restart orphan — engine shutdown (SIGTERM) before run completion';
          // Twice: at once, and again when Redis has answered, for the runs that
          // were still starting and had not registered yet.
          for (const ready of [undefined, heartbeatStopped]) {
            await ready;
            const entries = runControlRegistry.runIds().map((runId) => {
              const ctx = runControlRegistry.get(runId);
              // The run releases its lock. Once, and never over a person's cancel: that
              // ends the background jobs, a restart leaves them to the run that goes on.
              if (!ctx?.controller.signal.aborted) runControlRegistry.cancel(runId, reason, { keepJobs: true });
              return {
                runId,
                publisher: ctx?.runPublisher as { interrupt(reason?: string): Promise<void> } | undefined,
              };
            });
            if (entries.length > 0) {
              const marked = await this.orphanReaper.markShutdownInFlight(entries, reason);
              console.log(`[Red] Orphan reaper marked ${marked}/${entries.length} in-flight run(s) interrupted on shutdown`);
            }
          }
        } else {
          console.log('[Red] Shutdown drain elapsed — leaving in-flight run(s) running for requeue-on-boot recovery');
        }
      } catch (error) {
        console.warn('[Red] Orphan reaper shutdown marking failed (non-fatal):', error);
      }
      this.orphanReaper = undefined;
    }

    // Disconnect from MCP servers
    try {
      await this.mcpRegistry.disconnectAll();
      console.log('[Red] MCP clients disconnected');
    } catch (error) {
      console.warn('[Red] Error disconnecting MCP clients:', error);
    }

    // Close Redis connection
    await heartbeatStopped;
    if (this.redis) {
      await this.redis.quit().catch((error: unknown) => console.warn('[Red] Redis did not confirm the close:', error));
      this.redis.disconnect(); // or it reconnects for ever
    }
    this.memory?.close().catch(() => {}); // has its own; nothing depends on it now

    this.isLoaded = false;
    console.log('[Red] Shutdown complete');
  }

  /**
   * @deprecated Red.respond() was removed in v0.0.51-alpha.
   * Migrate to run() from '@redbtn/redbtn'.
   * See src/functions/respond.ts for the full migration guide.
   */
  public respond(_query?: unknown, _options?: unknown): never {
    throw new Error(
      '[redbtn] Red.respond() was removed in v0.0.51-alpha. ' +
      'Migrate to run() — see src/functions/respond.ts for migration guide.'
    );
  }

  /**
   * Set a custom title for a conversation (set by user)
   * This prevents automatic title generation from overwriting it
   * @param conversationId The conversation ID
   * @param title The custom title to set
   */
  public async setConversationTitle(conversationId: string, title: string): Promise<void> {
    return background.setConversationTitle(conversationId, title, this);
  }

  /**
   * Get the title for a conversation
   * @param conversationId The conversation ID
   * @returns The title or null if not set
   */
  public async getConversationTitle(conversationId: string): Promise<string | null> {
    return background.getConversationTitle(conversationId, this);
  }

  /**
   * Call an MCP tool by name with comprehensive logging
   * Automatically routes to the correct MCP server
   * @param toolName The name of the tool to call
   * @param args The arguments to pass to the tool
   * @param context Optional logging context (conversationId, generationId, messageId)
   * @param signal Optional AbortSignal for mid-step interrupt
   * @param scope The account the call is made as. Only that account's MCP
   *   connections (plus platform-level servers) are searched.
   * @returns The tool execution result
   */
  public async callMcpTool(
    toolName: string,
    args: Record<string, unknown>,
    context?: { conversationId?: string; generationId?: string; messageId?: string; credentials?: any },
    signal?: AbortSignal,
    scope?: McpToolScope,
    serverName?: string
  ): Promise<any> {
    // Tool start/complete/error events flow through RunPublisher.toolStart/toolComplete/toolError
    // which already persist to redlogs. No additional logging needed here.
    // signal (when provided) is forwarded to the McpRegistry → client so mid-step
    // interrupt cancels the in-flight tool call immediately.
    return await this.mcpRegistry.callTool(toolName, args, {
      conversationId: context?.conversationId,
      generationId: context?.generationId,
      messageId: context?.messageId,
      credentials: context?.credentials,
    }, signal, scope, serverName);
  }

  /**
   * Get all available MCP tools
   * @returns Array of available tools with their server info
   */
  public getMcpTools(scope?: McpToolScope): Array<{ server: string; tool: any }> {
    return this.mcpRegistry.getAllTools(scope);
  }

}
