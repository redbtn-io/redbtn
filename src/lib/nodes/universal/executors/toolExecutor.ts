/**
 * Tool Step Executor
 *
 * Executes MCP tool calls with parameter rendering and retry logic.
 * Supports any registered MCP tool (web_search, scrape_url, run_command, etc.)
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { toolLogInput, toolLogName } from '../../../tools/elements-access';
import { renderParameters, renderTemplate } from '../templateRenderer';
import { executeWithErrorHandlingDetailed, recordStepError, clearStepError, buildContinueValue, mayHaveRun } from './errorHandler';
import { getParserRegistry } from './parserRegistry';
import { ParserExecutor } from './parserExecutor';
import { getToolResultErrorMarks, getToolResultErrorMessage } from './toolResultError';
import { runControlRegistry } from '../../../run/RunControlRegistry';
import { conversationOfCall } from '../../../run/pin-identity';
import { awaitWithCancelGrace } from '../../../run/tool-cancel';
import { getRunPublisher, getMcpClient, getConnectionManager, getGraphRegistry, getMeteringClient } from '../../../run/contextLookup';
import { laneFor } from '../../../run/lane';
import { ToolHangError, withToolIdleWatchdog, type ToolIdleWatchdogHandle } from '../../../tools/tool-idle-watchdog';
import { getNativeRegistry } from '../../../tools/native-registry';
import { resolveToolStepTrust } from '../../../tools/caller-trust';
import { getDataToolRule } from '../../../permissions/tool-map';
import { isUsableConversationId } from '../../../conversation/conversation-id';
import type { ToolStepConfig } from '../types';

function getNativeRegistryLazy(): any {
    return getNativeRegistry();
}

/**
 * Resolve the subgraph visibility tag from graph state.
 *
 * `graphExecutor` writes `state.data._subgraph = { depth, graphId, name }`
 * into the subgraph's initial state. Tools fired anywhere inside that subgraph
 * read it here and forward it to RunPublisher.toolStart so the resulting
 * `state.tools` entry (and the persisted message tools + tool logs) carry a
 * `subgraph` marker. Top-level (non-subgraph) tools return `undefined` and are
 * therefore NOT tagged — preserving today's behavior exactly.
 */
function resolveSubgraphTag(
    state: any,
): { depth: number; graphId: string; name: string } | undefined {
    const tag = state?.data?._subgraph;
    if (
        tag &&
        typeof tag === 'object' &&
        typeof tag.depth === 'number' &&
        typeof tag.graphId === 'string'
    ) {
        return {
            depth: tag.depth,
            graphId: tag.graphId,
            name: typeof tag.name === 'string' ? tag.name : tag.graphId,
        };
    }
    return undefined;
}

/**
 * Resolve the run-level AbortSignal — see universalNode.ts for the full
 * rationale. Reads from the per-process RunControlRegistry (survives
 * checkpoint round-trips), with `state._abortController` as a fallback for
 * direct/test callers.
 */
function getRunSignal(state: any): AbortSignal | undefined {
    const runId = state?.runId || state?.data?.runId;
    const ctx = runControlRegistry.get(runId);
    if (ctx) return ctx.controller.signal;
    return state?._abortController?.signal;
}

/** Resolved credentials shape passed to tools via meta/context */
interface ResolvedToolCredentials {
    type: string;
    headers: Record<string, string>;
    providerId: string;
    connectionId: string;
    accountInfo?: { email?: string; name?: string; externalId?: string };
}

// Debug logging - set to true to enable verbose logs
const DEBUG = false;
const DEFAULT_NATIVE_TOOL_IDLE_TIMEOUT_MS = Number(process.env.NATIVE_TOOL_IDLE_TIMEOUT_MS || 30 * 60 * 1000);
const DEFAULT_MCP_TOOL_IDLE_TIMEOUT_MS = Number(
    process.env.MCP_TOOL_IDLE_TIMEOUT_MS
    || process.env.NATIVE_TOOL_IDLE_TIMEOUT_MS
    || 30 * 60 * 1000
);

/**
 * Normalize tool step config by converting legacy inputMapping format to parameters format
 *
 * Legacy format (UI): { toolName, inputMapping: { field1: value1, ... }, outputField }
 * New format (execution): { toolName, parameters: { field1: value1, ... }, outputField }
 *
 * @param config - Tool step configuration that may use legacy format
 * @returns Normalized config with parameters field
 */
function normalizeToolStepConfig(config: ToolStepConfig & { inputMapping?: any }): ToolStepConfig {
    const normalized: any = { ...config };
    // Convert legacy inputMapping to parameters
    if (config.inputMapping && !config.parameters) {
        if (typeof config.inputMapping === 'object' && config.inputMapping !== null) {
            normalized.parameters = config.inputMapping;
        } else if (typeof config.inputMapping === 'string' && (config.inputMapping as string).trim()) {
            // Legacy single string format - try to parse as object
            try {
                normalized.parameters = JSON.parse(config.inputMapping);
            } catch {
                // Treat as single parameter value
                normalized.parameters = { value: config.inputMapping };
            }
        } else {
            normalized.parameters = {};
        }
    }
    // Ensure parameters is always an object
    if (!normalized.parameters || typeof normalized.parameters !== 'object') {
        normalized.parameters = {};
    }
    return normalized as ToolStepConfig;
}

/**
 * Execute a tool step (with error handling wrapper)
 *
 * @param config - Tool step configuration
 * @param state - Current graph state
 * @returns Partial state with output field set to tool result
 */
export async function executeTool(config: ToolStepConfig, state: any): Promise<Partial<any>> {
    console.log('[ToolExecutor] ====== STARTING TOOL EXECUTION ======');
    console.log('[ToolExecutor] ToolName:', config.toolName);
    console.log('[ToolExecutor] OutputField:', config.outputField);
    console.log('[ToolExecutor] Parameters:', JSON.stringify(toolLogInput(config.toolName, config.parameters)));
    const callId = randomUUID();
    // Normalize legacy config format
    const normalizedConfig = normalizeToolStepConfig(config);
    // If error handling configured (new way), use it
    if (normalizedConfig.errorHandling) {
        const { value, recovered } = await executeWithErrorHandlingDetailed(
            () => executeToolInternal(normalizedConfig, state, callId),
            normalizedConfig.errorHandling,
            { type: 'tool', field: normalizedConfig.outputField }
        );
        if (recovered) {
            const subject = { stepType: 'tool' as const, toolName: normalizedConfig.toolName };
            // 'continue': the outputField holds an error marker and the node
            // carries on. 'fallback'/'skip': `value` is the fallbackValue (or
            // undefined), merged into the step's update exactly as before.
            const partial = recovered.strategy === 'continue'
                ? {
                    [normalizedConfig.outputField]: buildContinueValue(
                        recovered,
                        subject,
                        normalizedConfig.errorHandling.fallbackValue,
                    ),
                }
                : value;
            return recordStepError(state, normalizedConfig.outputField, recovered, subject, partial);
        }
        return clearStepError(state, normalizedConfig.outputField, value);
    }
    // Otherwise use legacy retry logic (backward compatibility)
    return clearStepError(state, normalizedConfig.outputField, await executeToolInternal(normalizedConfig, state, callId));
}

/**
 * Internal tool execution (actual MCP tool call logic)
 *
 * Flow:
 * 1. Get tool from MCP registry
 * 2. Render parameter templates with current state
 * 3. Call tool with rendered parameters
 * 4. Retry on failure if configured (legacy retryOnError)
 * 5. Return result in specified output field
 *
 * @param config - Tool step configuration
 * @param state - Current graph state (includes accumulated updates from previous steps + infrastructure)
 * @returns Partial state with output field set to tool result
 */
async function executeToolInternal(config: ToolStepConfig, state: any, callId: string): Promise<Partial<any>> {
    // Validate required fields
    if (!config.toolName) {
        throw new Error('Tool step missing required field: toolName');
    }
    if (!config.outputField) {
        throw new Error('Tool step missing required field: outputField');
    }
    if (!config.parameters || typeof config.parameters !== 'object') {
        throw new Error(`Tool step "${config.toolName}" missing or invalid parameters object`);
    }

    // Get RunPublisher for tool events (only available in run path)
    const runPublisher = getRunPublisher(state);

    // Subgraph visibility tag — undefined for top-level tools. When present,
    // it's forwarded to RunPublisher.toolStart so this tool is marked as
    // subgraph-originated in state.tools / message tools / logs.
    const subgraphTag = resolveSubgraphTag(state);

    // Generate unique tool execution ID
    const toolId = `tool_${config.toolName}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let toolErrorEmitted = false;

    async function emitToolError(errorMessage: string): Promise<void> {
        if (!runPublisher || toolErrorEmitted) return;
        toolErrorEmitted = true;
        await runPublisher.toolError(toolId, errorMessage);
    }

    // redToken usage metering — one event per successful tool call. The
    // consumer maps the tool to a cost class (scrape / web-search / storage-op /
    // native-cheap / transform) via its catalog, so scrape/search/tts/stt/native/
    // MCP tools all carry a token value. Fire-and-forget, never throws into a run.
    const emitToolUsage = (source: 'native' | 'mcp'): void => {
      try {
        const tool = getMeteringClient(state)?.tool;
        if (!tool) return;
        tool.recordToolCall({
          runId: state?.runId || state?.data?.runId || 'unknown',
          accountId: state?.userId || state?.data?.userId || 'anonymous',
          toolName: config.toolName,
          source,
          nodeId: state?.nodeConfig?.graphNodeId || state?.nodeConfig?.nodeId || state?.nodeId || state?.data?.currentNodeId,
          // Per-node-execution token disambiguates graph edge-cycles (see universalNode).
          stepId: typeof state?._nodeExecToken === 'number' ? `${config.outputField}:x${state._nodeExecToken}` : config.outputField,
          loopIteration: typeof state?.loopIteration === 'number' ? state.loopIteration : undefined,
          conversationId: state?.data?.conversationId || state?.conversationId,
          graphId: state?.graphId || state?.data?.graphId || state?.data?.options?.graphId,
        });
      } catch (e) {
        console.warn('[metering] tool emit failed (non-fatal):', e instanceof Error ? e.message : e);
      }
    };

    // --- streamToConversation support ---
    // When runPublisher exists, parsed chunks route through it (which forwards
    // to conversation stream with runId). This makes tool+parser graphs produce
    // identical events to neuron-based graphs. Standalone ConversationPublisher
    // is only used when there's no RunPublisher (non-run context).
    let convPublisher: any = null;
    let streamMessageId: string | null = null;
    let streamRedis: any = null;
    const streamTarget = (config as any).streamToConversation;
    const streamFilter: string = (config as any).streamFilter || 'stdout'; // 'stdout' | 'stderr' | 'all'
    const useRunPublisherForConv = !!(runPublisher && streamTarget);

    if (streamTarget && !useRunPublisherForConv) {
        // Standalone path: no RunPublisher, create our own ConversationPublisher
        try {
            const Redis = require('ioredis');
            const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
            streamRedis = new Redis(redisUrl);
            // Determine target conversationId
            const targetConvId = streamTarget === true
                ? (state.data?.conversationId || state.conversationId || state.options?.conversationId)
                : String(streamTarget);
            if (isUsableConversationId(targetConvId)) {
                const { createConversationPublisher } = require('../../../conversation/index.js');
                convPublisher = createConversationPublisher({
                    redis: streamRedis,
                    conversationId: targetConvId,
                });
                streamMessageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                await convPublisher.startMessage(streamMessageId, 'assistant');
                console.log(`[ToolExecutor] streamToConversation (standalone) enabled for ${config.toolName} -> conversation ${targetConvId}`);
            }
        } catch (err: any) {
            console.warn('[ToolExecutor] Failed to set up streamToConversation:', err.message);
            convPublisher = null;
            streamMessageId = null;
        }
    } else if (useRunPublisherForConv) {
        console.log(`[ToolExecutor] streamToConversation via RunPublisher for ${config.toolName}`);
    }

    // --- Stream parser setup ---
    // Load parser when streamToConversation is set, regardless of publisher type
    let parserExecutor: ParserExecutor | null = null;
    if ((config as any).streamParser && streamTarget) {
        try {
            const registry = getParserRegistry();
            const parserDef = await registry.getParser((config as any).streamParser);
            if (parserDef) {
                // Build tool executor callback for parser tool steps (e.g. send-discord)
                const nativeReg = getNativeRegistryLazy();
                const parserToolExecutor = async (toolName: string, params: Record<string, any>) => {
                    if (nativeReg.has(toolName)) {
                        // SECURITY: go through `callTool`, never `tool.handler`.
                        //
                        // Two things ride on this. (a) `callTool` is the single
                        // chokepoint where `enforceToolCapability` and
                        // `runExecGuard` (exec kill switch, EXEC_RATE_MAX,
                        // fail-closed audit) run; calling the handler direct
                        // skipped both, so a parser-dispatched `run_command`
                        // executed ungated. (b) The context must carry the real
                        // run state — `{}` gave the tool an empty context whose
                        // `untrustedCaller` was falsy, so `fetch_url` attached
                        // the platform's `X-Internal-Key` from `process.env`.
                        //
                        // These params are parsed out of the tool's own streamed
                        // stdout — an agent/CLI tool whose output an attacker can
                        // influence — so they are model-controlled by definition:
                        // `untrustedCaller` is unconditional here.
                        return nativeReg.callTool(toolName, params, {
                            publisher: null,
                            state,
                            runId: state?.data?.runId || state?.runId || null,
                            nodeId: null,
                            toolId: null,
                            abortSignal: getRunSignal(state) || null,
                            untrustedCaller: true,
                        });
                    }
                    // Fall back to MCP — pass abort signal so parser-driven tool
                    // calls also honor mid-step interrupt. Signal comes from the
                    // RunControlRegistry (survives checkpoint round-trips).
                    const mcpClient = getMcpClient(state);
                    if (mcpClient) {
                        return callMcpToolWithIdleWatchdog(
                            mcpClient,
                            toolName,
                            params,
                            {},
                            getRunSignal(state),
                            runPublisher || null,
                            toolId,
                            laneFor(state.runId || state.data?.runId) ? 0 : resolveMcpToolIdleTimeoutMs(config),
                        );
                    }
                    throw new Error(`Tool "${toolName}" not available in parser context`);
                };
                parserExecutor = new ParserExecutor(parserDef.config, parserDef.parserConfig, parserToolExecutor);
                // Inject context from graph state so parser steps can reference channelId, platform, etc.
                const inputData = state.data?.input || state.input || {};
                const triggerSource = (inputData as any)._trigger?.source;
                parserExecutor.setContext({
                    channelId: inputData.channelId,
                    // platform: canonical free-form string ('discord', 'telegram', 'email', etc.)
                    // Falls back to legacy inputData.type for backward compat with old webhook payloads.
                    platform: triggerSource?.platform || state.data?.platform || (inputData as any).type,
                    // Keep triggerType for backward compat — deprecated, use platform instead.
                    triggerType: state.data?.triggerType || (inputData as any).type,
                    messageId: inputData.messageId,
                    replyToMessageId: state.data?.replyToMessageId || inputData.messageId,
                    // Voice channel routing: when true, text goes to send-voice and tools go to
                    // voiceChannelId text chat instead of Discord text channel + thread.
                    voiceChannel: (inputData as any).voiceChannel || false,
                    voiceChannelId: (inputData as any).voiceChannelId || null,
                    guildId: (inputData as any).guildId || null,
                    botWorkspaceId: (inputData as any).botWorkspaceId || null,
                    // RunPublisher for conversation output type
                    runPublisher: runPublisher || null,
                    // GraphRegistry for subgraph output type
                    _graphRegistry: getGraphRegistry(state) || null,
                    // Run-resolved secrets, so parser outputs and parser tool
                    // steps can reference a credential by name instead of
                    // carrying its value in the node document.
                    _secrets: (inputData as any)._secrets || null,
                });
                console.log(`[ToolExecutor] Stream parser "${(config as any).streamParser}" loaded for ${config.toolName} (tool steps enabled)`);
            } else {
                console.warn(`[ToolExecutor] Stream parser "${(config as any).streamParser}" not found, using passthrough`);
            }
        } catch (err: any) {
            console.warn('[ToolExecutor] Failed to load stream parser:', err.message);
        }
    }

    // Helper: extract stdout/stderr from tool result for conversation streaming
    function extractStreamContent(serializedResult: any): string {
        if (!serializedResult) return '';
        if (typeof serializedResult === 'string') return serializedResult;
        // For structured results (e.g. ssh_shell), extract stdout/stderr based on filter
        const stdout = serializedResult.stdout || serializedResult.output || '';
        const stderr = serializedResult.stderr || '';
        if (streamFilter === 'all') return [stdout, stderr].filter(Boolean).join('\n');
        if (streamFilter === 'stderr') return stderr;
        return stdout; // default: 'stdout'
    }

    // Helper: forward tool result to conversation stream and clean up
    async function forwardToConversation(serializedResult: any): Promise<void> {
        if (useRunPublisherForConv) {
            // RunPublisher path: just flush parser remaining buffer
            // RunPublisher.complete() handles conversation stream completion
            if (parserExecutor) {
                try {
                    const flushOutput = await parserExecutor.flush();
                    if (flushOutput) {
                        if (typeof flushOutput === 'string') {
                            await runPublisher.chunk(flushOutput);
                        } else if (flushOutput && typeof flushOutput === 'object' && flushOutput.content) {
                            if (flushOutput.thinking) {
                                await runPublisher.thinkingChunk(flushOutput.content);
                            } else {
                                await runPublisher.chunk(flushOutput.content);
                            }
                        }
                    }
                } catch (flushErr: any) {
                    console.warn('[ToolExecutor] Parser flush error:', flushErr.message);
                }
            }
            return; // RunPublisher handles conversation completion via run_complete
        }
        if (!convPublisher || !streamMessageId) return;
        try {
            if (parserExecutor) {
                // Parser handled per-chunk streaming -- just flush remaining buffer and complete
                try {
                    const flushOutput = await parserExecutor.flush();
                    if (flushOutput) {
                        await convPublisher.streamChunk(streamMessageId, flushOutput);
                    }
                } catch (flushErr: any) {
                    console.warn('[ToolExecutor] Parser flush error:', flushErr.message);
                }
                await convPublisher.completeMessage(streamMessageId);
            } else {
                const content = extractStreamContent(serializedResult);
                if (content) {
                    await convPublisher.streamChunk(streamMessageId, content);
                }
                await convPublisher.completeMessage(streamMessageId);
            }
        } catch (err: any) {
            console.warn('[ToolExecutor] streamToConversation forward failed:', err.message);
        } finally {
            try { if (streamRedis) await streamRedis.quit(); } catch { /* ignore */ }
        }
    }

    // Helper: clean up conversation stream resources on error
    async function cleanupConversationStream(): Promise<void> {
        if (!convPublisher || !streamMessageId) return;
        try {
            await convPublisher.completeMessage(streamMessageId, '[tool execution failed]');
        } catch { /* ignore */ }
        finally {
            try { if (streamRedis) await streamRedis.quit(); } catch { /* ignore */ }
        }
    }

    try {
        // Render parameter templates with current state (needed for both native and MCP paths)
        const renderedParams = renderParameters(config.parameters, state);

        // -------------------------------------------------------------------------
        // Connection credential resolution — when connectionId or providerId is set,
        // resolve user credentials from ConnectionManager and pass to tools
        // -------------------------------------------------------------------------
        let resolvedCredentials: ResolvedToolCredentials | null = null;
        if (config.connectionId || config.providerId) {
            const connectionManager = getConnectionManager(state);
            if (connectionManager) {
                try {
                    const connId = config.connectionId
                        ? renderTemplate(config.connectionId, state)
                        : undefined;
                    const provId = config.providerId
                        ? renderTemplate(config.providerId, state)
                        : undefined;

                    let context: any = null;
                    if (connId) {
                        context = await connectionManager.getConnection(connId);
                    } else if (provId) {
                        context = await connectionManager.getDefaultConnection(provId);
                    }

                    if (context) {
                        if (context.connection.status !== 'active') {
                            console.warn(`[ToolExecutor] Connection ${context.connection.connectionId} is not active (status: ${context.connection.status})`);
                        } else {
                            resolvedCredentials = {
                                type: context.credentials.type,
                                headers: context.credentials.headers,
                                providerId: context.provider.providerId,
                                connectionId: context.connection.connectionId,
                                accountInfo: context.connection.accountInfo ? {
                                    email: context.connection.accountInfo.email,
                                    name: context.connection.accountInfo.name,
                                    externalId: context.connection.accountInfo.externalId,
                                } : undefined,
                            };
                            console.log(`[ToolExecutor] Resolved credentials for ${config.toolName} from ${resolvedCredentials.providerId} (${resolvedCredentials.connectionId})`);
                        }
                    } else {
                        console.warn(`[ToolExecutor] No connection found for tool ${config.toolName} (connectionId=${connId}, providerId=${provId})`);
                    }
                } catch (credErr: any) {
                    console.warn(`[ToolExecutor] Failed to resolve credentials for ${config.toolName}:`, credErr.message);
                }
            } else {
                console.warn(`[ToolExecutor] ConnectionManager not available in state, cannot resolve credentials for ${config.toolName}`);
            }
        }

        // -------------------------------------------------------------------------
        // Native tool fast path — check BEFORE MCP to avoid JSON-RPC overhead
        // -------------------------------------------------------------------------
        const nativeRegistry = getNativeRegistryLazy();
        if (nativeRegistry.has(config.toolName)) {
            const displayName = toolLogName(config.toolName, renderedParams);
            console.log(`[ToolExecutor] Routing to native tool: ${displayName}`);
            if (runPublisher) {
                await runPublisher.toolStart(toolId, displayName, 'native', {
                    input: toolLogInput(config.toolName, renderedParams),
                    ...(subgraphTag ? { subgraph: subgraphTag } : {}),
                });
            }

            // Build onChunk callback for real-time stream parsing
            const parserOnChunk = (parserExecutor && (useRunPublisherForConv || (convPublisher && streamMessageId)))
                ? (chunk: any, streamType: string) => {
                    const sf: string = (config as any).streamFilter || 'stdout';
                    if (sf !== 'all' && sf !== streamType) return;
                    try {
                        parserExecutor.processChunk(chunk, streamType).then((outputs: any[]) => {
                            if (outputs && outputs.length > 0) {
                                for (const output of outputs) {
                                    if (useRunPublisherForConv) {
                                        // Route through RunPublisher → both run stream + conversation stream.
                                        // A parser item may carry `toolEvent` (start/result) — these become
                                        // proper run tool events so the chat UI shows tool bubbles for the
                                        // remote agent's inner tool calls (Discord uses its own thread path).
                                        const emitRP = (item: any) => {
                                            if (item == null) return;
                                            if (typeof item === 'string') {
                                                runPublisher.chunk(item).catch((err: any) => {
                                                    console.warn('[ToolExecutor] onChunk RunPublisher.chunk error:', err.message);
                                                });
                                                return;
                                            }
                                            if (typeof item !== 'object') return;
                                            if (item.toolEvent === 'start' && item.toolId) {
                                                runPublisher.toolStart(String(item.toolId), String(item.toolName || 'tool'), 'remote', { input: item.toolInput }).catch((err: any) => {
                                                    console.warn('[ToolExecutor] onChunk RunPublisher.toolStart error:', err.message);
                                                });
                                            } else if (item.toolEvent === 'result' && item.toolId) {
                                                if (item.isError) {
                                                    runPublisher.toolError(String(item.toolId), typeof item.toolResult === 'string' ? item.toolResult : JSON.stringify(item.toolResult ?? '')).catch((err: any) => {
                                                        console.warn('[ToolExecutor] onChunk RunPublisher.toolError error:', err.message);
                                                    });
                                                } else {
                                                    runPublisher.toolComplete(String(item.toolId), item.toolResult).catch((err: any) => {
                                                        console.warn('[ToolExecutor] onChunk RunPublisher.toolComplete error:', err.message);
                                                    });
                                                }
                                            } else if (item.content) {
                                                if (item.thinking) {
                                                    runPublisher.thinkingChunk(item.content).catch((err: any) => {
                                                        console.warn('[ToolExecutor] onChunk RunPublisher.thinkingChunk error:', err.message);
                                                    });
                                                } else {
                                                    runPublisher.chunk(item.content).catch((err: any) => {
                                                        console.warn('[ToolExecutor] onChunk RunPublisher.chunk error:', err.message);
                                                    });
                                                }
                                            }
                                        };
                                        if (Array.isArray(output)) {
                                            for (const item of output) emitRP(item);
                                        } else {
                                            emitRP(output);
                                        }
                                    } else {
                                        // Standalone ConversationPublisher path
                                        if (typeof output === 'string') {
                                            convPublisher.streamChunk(streamMessageId, output, false).catch((err: any) => {
                                                console.warn('[ToolExecutor] onChunk streamChunk error:', err.message);
                                            });
                                        } else if (Array.isArray(output)) {
                                            for (const item of output) {
                                                if (item && item.content) {
                                                    convPublisher.streamChunk(streamMessageId, item.content, !!item.thinking).catch((err: any) => {
                                                        console.warn('[ToolExecutor] onChunk streamChunk error:', err.message);
                                                    });
                                                }
                                            }
                                        } else if (output && typeof output === 'object' && output.content) {
                                            convPublisher.streamChunk(streamMessageId, output.content, !!output.thinking).catch((err: any) => {
                                                console.warn('[ToolExecutor] onChunk streamChunk error:', err.message);
                                            });
                                        }
                                    }
                                }
                            }
                        }).catch((err: any) => {
                            console.warn('[ToolExecutor] onChunk processChunk error:', err.message);
                        });
                    } catch (err: any) {
                        console.warn('[ToolExecutor] onChunk error:', err.message);
                    }
                }
                : undefined;
            // An SSH or desktop session is shared and calls back from the run that opened it.
            const onChunk = AsyncLocalStorage.bind((chunk: any, streamType: string) => {
                if (parserOnChunk) return parserOnChunk(chunk, streamType);
            });

            // SECURITY: a graph `tool` step is only a trusted caller while the
            // destination is the literal one its author typed. `renderedParams`
            // above is `renderParameters(config.parameters, state)`, so a step
            // configured `{ url: '{{data.answer}}' }` carries a model-chosen URL;
            // and a sub-graph a neuron invoked as a tool re-enters here with a
            // fresh state. Both cases lose internal auth. See lib/tools/caller-trust.
            const trust = resolveToolStepTrust({
                toolName: config.toolName,
                configParams: config.parameters,
                renderedParams,
                state,
            });
            if (trust.untrustedCaller) {
                console.log(
                    `[ToolExecutor] ${config.toolName}: treating caller as UNTRUSTED (${trust.reason}) — internal auth suppressed`,
                );
            }

            // Build context for the native tool handler
            // Signal resolved from RunControlRegistry — survives checkpoints.
            const nativeContext = {
                publisher: runPublisher || null,
                state,
                runId: state.data?.runId || state.runId || null,
                nodeId: state.nodeConfig?.graphNodeId || state.nodeConfig?.nodeId || null,
                toolId: toolId,
                listedTools: [config.toolName],
                callId,
                abortSignal: getRunSignal(state) || null,
                untrustedCaller: trust.untrustedCaller,
                onChunk,
                credentials: resolvedCredentials,
            };

            // Retry logic — mirrors the MCP path
            const maxNativeRetries = config.retryOnError ? (config.maxRetries ?? 3) : 0;
            let lastNativeError: Error | undefined;
            for (let attempt = 0; attempt <= maxNativeRetries; attempt++) {
                try {
                    if (attempt > 0) {
                        console.log(`[ToolExecutor] Native tool retry ${attempt}/${maxNativeRetries}: ${config.toolName}`);
                        if (runPublisher) {
                            await runPublisher.toolProgress(toolId, `retry_${attempt}`, {
                                progress: attempt / (maxNativeRetries + 1),
                                data: { attempt, maxRetries: maxNativeRetries }
                            });
                        }
                        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
                    }
                    // Bounded post-abort grace (steer/interrupt): the run's abort
                    // is already forwarded to the tool via nativeContext. If
                    // the tool settles inside the grace its output is kept
                    // (clean handoff); if it hangs, this throws
                    // ToolInterruptedError so the run finalizes and frees the
                    // run lock instead of wedging behind a dead tool. The
                    // tool's own onCancel hooks (registered via
                    // runControlRegistry) fire before the abort and own the
                    // actual kill — this bound only stops the wait.
                    const nativeResult = await awaitWithCancelGrace(
                        callNativeToolWithIdleWatchdog(
                            nativeRegistry,
                            config.toolName,
                            renderedParams,
                            nativeContext,
                            laneFor(state.runId || state.data?.runId) ? 0 : resolveNativeToolIdleTimeoutMs(config),
                        ),
                        getRunSignal(state),
                        { toolName: displayName },
                    );
                    const nativeError = getToolResultErrorMessage(nativeResult, displayName, 'Native');
                    if (nativeError) {
                        throw toolResultError(nativeError, nativeResult, config);
                    }
                    // Extract result content using the same logic as the MCP path.
                    // NOTE (2026-10-13): unlike the neuron tool loop (tool-resolver
                    // keeps image results raw for vision), a graph tool step writes
                    // its result into run state, so it is NOT changed to keep image
                    // blocks deliberately. As before: a text-first result is
                    // unwrapped to its text block (images dropped); an image-first
                    // result (desktop_screenshot, redboard_attachment_view) is
                    // stored raw, base64 included, which existing graphs rely on.
                    let extractedNativeResult: any = nativeResult;
                    if (nativeResult && !nativeResult.isError && nativeResult.content && Array.isArray(nativeResult.content)) {
                        const firstContent = nativeResult.content[0];
                        if (firstContent?.type === 'text' && firstContent.text) {
                            try {
                                extractedNativeResult = JSON.parse(firstContent.text);
                            } catch {
                                extractedNativeResult = firstContent.text;
                            }
                        }
                    }
                    let serializedNativeResult: any;
                    try {
                        serializedNativeResult = JSON.parse(JSON.stringify(extractedNativeResult));
                    } catch {
                        serializedNativeResult = String(extractedNativeResult);
                    }
                    if (runPublisher) {
                        const resultLength = typeof serializedNativeResult === 'string'
                            ? serializedNativeResult.length
                            : JSON.stringify(serializedNativeResult).length;
                        await runPublisher.toolComplete(toolId, serializedNativeResult, {
                            outputField: config.outputField,
                            attempts: attempt + 1,
                            resultLength,
                        });
                    }
                    // Forward native tool result to conversation stream
                    await forwardToConversation(serializedNativeResult);
                    emitToolUsage('native');
                    return { [config.outputField]: serializedNativeResult };
                } catch (nativeErr: any) {
                    lastNativeError = nativeErr instanceof Error ? nativeErr : new Error(String(nativeErr));
                    // Stopped for being silent, a command has run in part at least.
                    if (nativeErr instanceof ToolHangError && !config.safeToRepeat
                        && getDataToolRule(config.toolName)?.resource === 'exec'
                        && !nativeRegistry.get(config.toolName)?.annotations?.idempotentHint) {
                        Object.assign(nativeErr, { mayHaveRun: true });
                    }
                    if (attempt >= maxNativeRetries || mayHaveRun(lastNativeError)) break;
                }
            }
            // All retries exhausted
            const nativeErrMsg = lastNativeError?.message || 'Native tool call failed';
            await emitToolError(nativeErrMsg);
            await cleanupConversationStream();
            throw lastNativeError || new Error(nativeErrMsg);
        }

        // -------------------------------------------------------------------------
        // MCP path (original logic)
        // -------------------------------------------------------------------------
        // Get MCP client from run-context registry (with state fallback for tests)
        const mcpClient = getMcpClient(state);
        if (!mcpClient) {
            throw new Error('MCP client not available in run context');
        }
        if (DEBUG)
            console.log('[ToolExecutor] Executing tool step', {
                toolName: config.toolName,
                outputField: config.outputField
            });

        // Emit tool_start event
        if (runPublisher) {
            await runPublisher.toolStart(toolId, config.toolName, 'mcp', {
                input: renderedParams,
                ...(subgraphTag ? { subgraph: subgraphTag } : {}),
            });
        }

        // Get metadata for tool execution
        // Note: messageId in meta is set by legacy respond() callers only.
        // In the run() path, state.messageId is undefined and MCP registry event
        // publishing is skipped. Tool events are published via RunPublisher instead.
        const meta: Record<string, any> = {
            conversationId: conversationOfCall(state.options?.conversationId || state.data?.options?.conversationId),
            generationId: state.options?.generationId || state.data?.options?.generationId,
            messageId: state.messageId || state.data?.messageId,
            credentials: resolvedCredentials,
        };
        if (DEBUG)
            console.log('[ToolExecutor] Tool meta for event publishing:', {
                conversationId: meta.conversationId,
                messageId: meta.messageId
            });

        // Execute with retry logic
        const maxRetries = config.retryOnError ? (config.maxRetries ?? 3) : 0;
        let lastError: Error | undefined;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                // Emit retry progress if not first attempt
                if (attempt > 0 && runPublisher) {
                    await runPublisher.toolProgress(toolId, `retry_${attempt}`, {
                        progress: attempt / (maxRetries + 1),
                        data: { attempt, maxRetries }
                    });
                }
                // Call tool via registry (handles server lookup and execution)
                // Pass abort signal so external interrupt cancels the in-flight
                // tool call immediately (PR #2 — mid-step interrupt completion).
                // Signal sourced from RunControlRegistry so it survives any
                // LangGraph checkpoint round-trip (state-stashed controllers
                // are stripped between nodes — see RunControlRegistry.ts).
                if (DEBUG)
                    console.log(`[ToolExecutor] Calling mcpClient.callTool: ${config.toolName}`);
                // Same bounded post-abort grace as the native path above:
                // settle in time ⇒ result kept; hang ⇒ ToolInterruptedError
                // so the run finalizes and the steered turn can take the lock.
                const result = await awaitWithCancelGrace(
                    callMcpToolWithIdleWatchdog(
                        mcpClient,
                        config.toolName,
                        renderedParams,
                        meta,
                        getRunSignal(state),
                        runPublisher || null,
                        toolId,
                        laneFor(state.runId || state.data?.runId) ? 0 : resolveMcpToolIdleTimeoutMs(config),
                    ),
                    getRunSignal(state),
                    { toolName: config.toolName },
                );
                const mcpError = getToolResultErrorMessage(result, config.toolName, 'MCP');
                if (mcpError) {
                    throw toolResultError(mcpError, result, config);
                }
                if (DEBUG)
                    console.log(`[ToolExecutor] mcpClient.callTool returned for ${config.toolName}`);
                if (DEBUG)
                    console.log('[ToolExecutor] Tool call succeeded', {
                        toolName: config.toolName,
                        outputField: config.outputField,
                        attempt: attempt + 1
                    });

                // Check if result is serializable BEFORE processing
                try {
                    JSON.stringify(result);
                } catch {
                    console.error('[ToolExecutor] Tool result contains circular references from MCP!', {
                        toolName: config.toolName,
                        resultKeys: Object.keys(result || {})
                    });
                }

                // Extract result content (MCP tools return {content: [...], isError: false})
                let extractedResult: any = result;
                if (result && !result.isError && result.content && Array.isArray(result.content)) {
                    // Try to parse JSON content if it's text
                    const firstContent = result.content[0];
                    // Same unwrap rule as the native path above (see its NOTE): tool
                    // steps do not special-case image blocks; neurons do (tool-resolver).
                    if (firstContent?.type === 'text' && firstContent.text) {
                        try {
                            extractedResult = JSON.parse(firstContent.text);
                        } catch {
                            // Not JSON, use raw text
                            extractedResult = firstContent.text;
                        }
                    }
                }

                // Ensure result is JSON-serializable (remove circular references, MongoDB objects, etc.)
                let serializedResult: any;
                try {
                    serializedResult = JSON.parse(JSON.stringify(extractedResult));
                } catch {
                    console.warn('[ToolExecutor] Result contains circular references, extracting primitive data');
                    // If serialization fails, try to extract only primitive data
                    if (typeof extractedResult === 'string') {
                        serializedResult = extractedResult;
                    } else if (extractedResult && typeof extractedResult === 'object') {
                        // Extract only serializable properties
                        serializedResult = {} as Record<string, any>;
                        for (const key in extractedResult) {
                            try {
                                const value = extractedResult[key];
                                // Only include primitives, arrays, and plain objects
                                if (value === null || typeof value !== 'object' || Array.isArray(value)) {
                                    JSON.stringify(value); // Test if serializable
                                    serializedResult[key] = value;
                                }
                            } catch {
                                // Skip non-serializable properties
                            }
                        }
                    } else {
                        serializedResult = String(extractedResult);
                    }
                }

                // Emit tool_complete event
                if (runPublisher) {
                    const resultLength = typeof serializedResult === 'string'
                        ? serializedResult.length
                        : JSON.stringify(serializedResult).length;
                    await runPublisher.toolComplete(toolId, serializedResult, {
                        outputField: config.outputField,
                        attempts: attempt + 1,
                        resultLength,
                    });
                }

                // Forward MCP tool result to conversation stream
                await forwardToConversation(serializedResult);

                emitToolUsage('mcp');
                // Return output field
                return {
                    [config.outputField]: serializedResult
                };
            } catch (error: any) {
                lastError = error instanceof Error ? error : new Error(String(error));
                if (mayHaveRun(lastError)) break;
                if (attempt < maxRetries) {
                    // Calculate exponential backoff: 1s, 2s, 3s
                    const delayMs = (attempt + 1) * 1000;
                    console.warn('[ToolExecutor] Tool call failed, retrying', {
                        toolName: config.toolName,
                        attempt: attempt + 1,
                        maxRetries,
                        delayMs,
                        error: lastError.message
                    });
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                }
            }
        }

        // All retries exhausted - emit tool_error
        const errorMessage = lastError?.message || 'Tool call failed';
        await emitToolError(errorMessage);
        await cleanupConversationStream();
        console.error('[ToolExecutor] Tool step failed after retries', {
            toolName: config.toolName,
            outputField: config.outputField,
            attempts: maxRetries + 1,
            error: errorMessage
        });
        throw lastError || new Error('Tool call failed');

    } catch (error: any) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        // Emit tool_error if not already emitted (for non-retry errors)
        await emitToolError(errorMessage);
        await cleanupConversationStream();
        console.error('[ToolExecutor] Tool step failed', {
            toolName: config.toolName,
            outputField: config.outputField,
            error: errorMessage
        });
        if (error instanceof ToolHangError) {
            throw error;
        }
        // The original stays on `cause`: its code, and whether it may have run.
        throw Object.assign(new Error(`Tool step failed: ${errorMessage}`), { cause: error });
    }
}

/** The error of a failed tool result. A step that says it is safe to repeat is taken at its word. */
function toolResultError(message: string, result: unknown, config: ToolStepConfig): Error {
    const marks = getToolResultErrorMarks(result);
    return Object.assign(new Error(message), marks, config.safeToRepeat ? { mayHaveRun: false } : {});
}

function resolveNativeToolIdleTimeoutMs(config: ToolStepConfig): number {
    const raw = (config as any).idleTimeoutMs ?? (config as any).toolIdleTimeoutMs;
    const resolved = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(resolved) && resolved >= 0) return resolved;
    return DEFAULT_NATIVE_TOOL_IDLE_TIMEOUT_MS;
}

function resolveMcpToolIdleTimeoutMs(config: ToolStepConfig): number {
    const raw = (config as any).idleTimeoutMs ?? (config as any).toolIdleTimeoutMs;
    const resolved = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(resolved) && resolved >= 0) return resolved;
    return DEFAULT_MCP_TOOL_IDLE_TIMEOUT_MS;
}

async function callNativeToolWithIdleWatchdog(
    nativeRegistry: any,
    toolName: string,
    renderedParams: Record<string, any>,
    nativeContext: any,
    idleTimeoutMs: number,
): Promise<any> {
    const runSignal = nativeContext.abortSignal as AbortSignal | null;
    const localAbortController = new AbortController();
    let removeRunAbortListener: (() => void) | null = null;

    if (runSignal?.aborted) {
        localAbortController.abort(runSignal.reason);
    } else if (runSignal) {
        const onRunAbort = () => {
            if (!localAbortController.signal.aborted) {
                localAbortController.abort(runSignal.reason);
            }
        };
        runSignal.addEventListener('abort', onRunAbort, { once: true });
        removeRunAbortListener = () => runSignal.removeEventListener('abort', onRunAbort);
    }

    try {
        return await withToolIdleWatchdog(
            (watchdog) => nativeRegistry.callTool(
                toolName,
                renderedParams,
                createProgressAwareNativeContext(nativeContext, watchdog, localAbortController.signal),
            ),
            {
                idleTimeoutMs,
                toolName: toolLogName(toolName, renderedParams),
                abortController: localAbortController,
            },
        );
    } finally {
        removeRunAbortListener?.();
    }
}

function createProgressAwareNativeContext(
    nativeContext: any,
    watchdog: ToolIdleWatchdogHandle,
    abortSignal: AbortSignal,
): any {
    return {
        ...nativeContext,
        abortSignal,
        publisher: wrapPublisherForProgress(nativeContext.publisher, watchdog),
        onChunk: nativeContext.onChunk
            ? (chunk: string, stream: 'stdout' | 'stderr') => {
                watchdog.markProgress();
                return nativeContext.onChunk(chunk, stream);
            }
            : undefined,
    };
}

async function callMcpToolWithIdleWatchdog(
    mcpClient: any,
    toolName: string,
    renderedParams: Record<string, any>,
    meta: Record<string, any>,
    runSignal: AbortSignal | undefined,
    runPublisher: any,
    toolId: string,
    idleTimeoutMs: number,
): Promise<any> {
    const localAbortController = new AbortController();
    let removeRunAbortListener: (() => void) | null = null;

    if (runSignal?.aborted) {
        localAbortController.abort(runSignal.reason);
    } else if (runSignal) {
        const onRunAbort = () => {
            if (!localAbortController.signal.aborted) {
                localAbortController.abort(runSignal.reason);
            }
        };
        runSignal.addEventListener('abort', onRunAbort, { once: true });
        removeRunAbortListener = () => runSignal.removeEventListener('abort', onRunAbort);
    }

    try {
        return await withToolIdleWatchdog(
            (watchdog) => mcpClient.callTool(
                toolName,
                renderedParams,
                createProgressAwareMcpMeta(meta, watchdog, runPublisher, toolId),
                localAbortController.signal,
            ),
            {
                idleTimeoutMs,
                toolName,
                abortController: localAbortController,
            },
        );
    } finally {
        removeRunAbortListener?.();
    }
}

function createProgressAwareMcpMeta(
    meta: Record<string, any>,
    watchdog: ToolIdleWatchdogHandle,
    runPublisher: any,
    toolId: string,
): Record<string, any> {
    const progressAwareMeta = { ...meta };

    // These hooks are intentionally non-enumerable. In-process MCP adapters and
    // tests can use them to report progress, while JSON-RPC transports will not
    // serialize function/proxy values into the remote _meta payload.
    Object.defineProperties(progressAwareMeta, {
        publisher: {
            enumerable: false,
            value: wrapPublisherForProgress(runPublisher, watchdog),
        },
        toolId: {
            enumerable: false,
            value: toolId,
        },
        markProgress: {
            enumerable: false,
            value: watchdog.markProgress,
        },
    });

    return progressAwareMeta;
}

function wrapPublisherForProgress(publisher: any, watchdog: ToolIdleWatchdogHandle): any {
    if (!publisher || typeof publisher !== 'object') return publisher;
    const progressMethods = new Set([
        'toolProgress',
        'chunk',
        'thinkingChunk',
        'attachment',
        'publishAudioChunk',
    ]);
    return new Proxy(publisher, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof prop === 'string' && progressMethods.has(prop) && typeof value === 'function') {
                return (...args: any[]) => {
                    watchdog.markProgress();
                    return value.apply(target, args);
                };
            }
            return value;
        },
    });
}
