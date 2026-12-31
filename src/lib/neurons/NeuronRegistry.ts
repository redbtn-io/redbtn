/**
 * NeuronRegistry
 *
 * Manages dynamic loading and configuration of AI models (neurons).
 * Provides LRU-cached config loading, tier-based access control, and provider factory.
 *
 * Key Features:
 * - Per-user model instantiation (no shared state)
 * - LRU cache for configs (5min TTL)
 * - No model instance pooling (create fresh per call)
 * - Tier-based access validation
 * - Multiple provider support (Ollama, OpenAI, Anthropic, Google, custom)
 */
import { loadAccountLevel, LOWEST_ACCOUNT_LEVEL } from '../accounts/account-doc';
import { loadModelConfig } from '../config/model-config';
import { ChatOllama } from '@langchain/ollama';
import { ChatOpenAI } from '@langchain/openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { resolveVisionCapability } from './vision-matrix';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage } from '@langchain/core/messages';
import { LRUCache } from 'lru-cache';
import { getDatabase } from '../memory/database';
import Neuron from '../models/Neuron';
import { createLogger } from '../utils/logger';
import { NeuronConfig } from '../types/neuron';
import { runControlRegistry, NeuronCall } from '../run/RunControlRegistry';
import type { RedConfig } from '../../index';
import { SYSTEM_USER_ID } from '../system-resource';

type PartialRedConfig = Pick<RedConfig, 'databaseUrl'> & Partial<Omit<RedConfig, 'databaseUrl'>>;

/**
 * Mongo `$or` branches that match a system-owned neuron. System neurons were
 * migrated from `userId: 'system'` to canonical `SYSTEM_USER_ID` + an
 * `isSystem: true` flag (all 14 system neurons; zero still use the legacy
 * The registry matches the isSystem flag or the canonical owner id (the
 * legacy 'system' sentinel was fully migrated away 2026-08-05). Mirrors
 * GraphRegistry's SYSTEM_OWNER_BRANCHES.
 */
const SYSTEM_OWNER_BRANCHES: Array<Record<string, unknown>> = [
  { isSystem: true },
  { userId: SYSTEM_USER_ID },
];

/** True if a neuron doc is system-owned in any migrated form. */
function isSystemNeuron(doc: { userId?: string; isSystem?: boolean }): boolean {
  return (
    doc.isSystem === true ||
    doc.userId === SYSTEM_USER_ID
  );
}

/**
 * Turn an optional Mongoose subdocument into a plain object.
 *
 * `capabilities` and `parameters` end up in an LRU-cached `NeuronConfig` that
 * executors read, and one of those executors puts `parameters.effort` on a
 * child process's command line. A live subdocument would drag the whole
 * Mongoose document surface into that cache; a plain snapshot cannot.
 */
function plainSubdoc<T extends object>(value: T | undefined | null): T | undefined {
  if (!value) return undefined;
  const asDoc = value as { toObject?: () => T };
  return { ...(typeof asDoc.toObject === 'function' ? asDoc.toObject() : value) };
}

export { NeuronConfig, NeuronDocument } from '../types/neuron';

const log = createLogger('NeuronRegistry');

/**
 * Largest max_tokens the Anthropic SDK will send without streaming: it refuses
 * a request whose max_tokens implies more than 10 minutes at 128K tokens/hour.
 */
export const ANTHROPIC_NON_STREAMING_MAX_TOKENS = 21_333;

/**
 * Create a fetch wrapper with timeout for Ollama requests
 * Default timeout: 300 seconds (5 minutes)
 */
function createOllamaFetch(timeoutMs = 300000) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(input, { ...init, signal: controller.signal });
      return response;
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          throw new Error(`Ollama request timed out after ${timeoutMs}ms`);
        }
        throw new Error(`Ollama fetch failed: ${error.message} (endpoint: ${input})`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  };
}

export class NeuronNotFoundError extends Error {
  constructor(message: string) { super(message); this.name = 'NeuronNotFoundError'; }
}
export class NeuronAccessDeniedError extends Error {
  constructor(message: string) { super(message); this.name = 'NeuronAccessDeniedError'; }
}
export class NeuronProviderError extends Error {
  constructor(message: string) { super(message); this.name = 'NeuronProviderError'; }
}

export interface ModelOverrides {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
}

/**
 * Options accepted by `NeuronRegistry.callNeuron()`.
 *
 * @see callNeuron — top-level wrapper around `model.invoke()` / `model.stream()`
 *      that gives the run-control registry direct visibility into in-flight
 *      LLM calls so external interrupt can cancel them sub-second instead of
 *      waiting for the next chunk-loop boundary.
 */
export interface CallNeuronOptions {
  /** External AbortSignal — typically from `runControlRegistry.get(runId).controller.signal`. */
  signal?: AbortSignal;
  /**
   * Run identifier — when provided, the call is registered with the
   * RunControlRegistry so an external interrupt can cancel it directly.
   * Without this, only the explicit `signal` (if any) is honored.
   */
  runId?: string;
  /** When true, returns an async iterable of chunks instead of awaiting full response. */
  stream?: boolean;
  /** Per-call model parameter overrides (passed through to `getModel`). */
  overrides?: ModelOverrides;
  /**
   * Provider-specific invocation options (e.g. `{ format: schema }` for
   * Ollama structured output). Forwarded verbatim into `model.invoke()` /
   * `model.stream()` along with the AbortSignal. The signal in this object
   * (if any) is ignored — the wrapper merges its own signal.
   */
  invokeOptions?: Record<string, unknown>;
  /**
   * Override of the model instance to use. When set, the wrapper skips
   * `getModel()` and uses this directly. Useful for callers that need to
   * apply `withStructuredOutput()` or other transforms before invoking —
   * they can build their own model and still get registry integration.
   */
  modelOverride?: BaseChatModel | { invoke: Function; stream: Function };
}

/** A provider can ignore the signal while opening a stream or waiting for
 * its next chunk. Keep only one cancellation listener per pending operation. */
async function untilCancelled<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(Object.assign(new Error('The model call was cancelled'), { name: 'AbortError' }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Wrap an async iterable so a `cleanup()` callback fires once the consumer
 * is done with the iterator (whether by exhaustion, throw, or `return`).
 *
 * Used by `NeuronRegistry.callNeuron(stream: true)` to remove the call from
 * the run-control registry after streaming finishes — if we just removed
 * pre-iteration, the registry would lose visibility before the call really
 * completed and the interrupt couldn't reach it.
 */
function wrapStreamWithCleanup(
  inner: AsyncIterable<unknown>,
  signal: AbortSignal,
  cleanup: () => void,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      const innerIter = inner[Symbol.asyncIterator]();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { cleanup(); } catch { /* ignore */ }
      };
      return {
        async next(...args: [] | [undefined]) {
          try {
            const r = await untilCancelled(innerIter.next(...(args as [])), signal);
            if (r.done) finish();
            return r;
          } catch (err) {
            finish();
            throw err;
          }
        },
        async return(value?: unknown) {
          finish();
          if (innerIter.return) {
            try { return await innerIter.return(value as any); } catch { /* ignore */ }
          }
          return { value: value as any, done: true };
        },
        async throw(err?: unknown) {
          finish();
          if (innerIter.throw) {
            try { return await innerIter.throw(err); } catch (e) { throw e; }
          }
          throw err;
        },
      };
    },
  };
}

const NO_KEY = 'not-needed';

/**
 * The key a model is called with. Without one of its own, `undefined` lets the
 * SDK take the platform's key from the environment, and that key only ever goes
 * to the provider itself: a neuron's `endpoint` is any address its owner typed,
 * so anywhere else gets a placeholder. The same when the owner's secret could
 * not be read.
 */
function keyFor(config: NeuronConfig, providerHost: string): string | undefined {
  if (config.apiKey) return config.apiKey;
  if (!config.endpoint) return undefined;
  try {
    const url = new URL(config.endpoint);
    if (url.protocol === 'https:' && url.host === providerHost) return undefined;
  } catch {
    /* not an address: nothing of ours goes there */
  }
  return NO_KEY;
}

/**
 * The SDK decides from a list of model name prefixes whether a model takes
 * images and rejects them for every name it does not know. The neuron's own
 * capability decides here; the SDK's list only adds to it.
 */
class GoogleChatModel extends ChatGoogleGenerativeAI {
  constructor(
    fields: ConstructorParameters<typeof ChatGoogleGenerativeAI>[0],
    private readonly vision: boolean,
  ) {
    super(fields);
  }

  override get _isMultimodalModel(): boolean {
    return this.vision || super._isMultimodalModel;
  }
}

export class NeuronRegistry {
  private configCache: LRUCache<string, NeuronConfig>;
  private db: ReturnType<typeof getDatabase>;
  private config: PartialRedConfig;

  constructor(config: PartialRedConfig) {
    this.config = config;
    this.db = getDatabase(config.databaseUrl);
    this.configCache = new LRUCache<string, NeuronConfig>({
      max: 100,
      ttl: 5 * 60 * 1000,
    });
  }

  async initialize(): Promise<void> {
    await this.db.connect();
    log.info('Initialized successfully');
  }

  async getModel(neuronId: string, userId: string, overrides?: ModelOverrides): Promise<BaseChatModel> {
    const config = await this.getConfig(neuronId, userId);
    const effectiveConfig: NeuronConfig = overrides
      ? {
          ...config,
          temperature: overrides.temperature ?? config.temperature,
          maxTokens: overrides.maxTokens ?? config.maxTokens,
          topP: overrides.topP ?? config.topP,
        }
      : config;
    await this.validateAccess(config, userId);
    try {
      return this.createModel(effectiveConfig);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new NeuronProviderError(
        `Failed to create model for neuron '${neuronId}' (provider: ${config.provider}): ${errorMessage}`
      );
    }
  }

  /**
   * Top-level wrapper around `model.invoke()` / `model.stream()` that
   * registers the in-flight call with the RunControlRegistry so an external
   * interrupt can cancel it directly.
   *
   * # Why this exists
   *
   * `model.invoke()` and `model.stream()` accept `{ signal }` in their
   * options, and LangChain claims to forward this through to the underlying
   * transport. In practice that forwarding is incomplete and version-
   * dependent (Ollama-via-ollama-js wraps fetch, OpenAI uses its own client,
   * etc.) — so an in-flight LLM call may keep running for many seconds after
   * the signal aborts.
   *
   * `callNeuron` solves this by:
   *   1. Creating a per-call `NeuronCall` with its OWN AbortController.
   *   2. Bridging both the explicit `signal` and the run-level signal
   *      (looked up via RunControlRegistry) into the call's controller.
   *      Either source aborting cancels the call.
   *   3. Registering the NeuronCall on the run-context's `neuronCalls` Set
   *      so `runControlRegistry.cancel(runId)` can walk every in-flight
   *      call and cancel each directly (cooperative + force-close fallback).
   *   4. Passing the call's controller signal to `model.invoke()` /
   *      `model.stream()` so cooperative cancellation still works for any
   *      provider that does honor the signal correctly.
   *
   * # Returns
   *
   * - When `stream: true` — the AsyncIterable returned by `model.stream()`.
   *   Caller MUST iterate to completion (or break / throw) for proper cleanup;
   *   the wrapper installs cleanup in a `finally` outside the iterator
   *   contract, so partial iteration is fine but never iterating at all
   *   leaves the call registered for the duration of the run.
   * - When `stream: false` (default) — awaits the model.invoke() promise
   *   and returns its result.
   *
   * # Cleanup
   *
   * The NeuronCall is removed from the registry on completion (success,
   * error, or abort). Callers don't need to do anything special.
   */
  async callNeuron(
    neuronId: string,
    userId: string,
    messages: BaseMessage[] | Array<{ role: string; content: string | unknown }>,
    options: CallNeuronOptions = {},
  ): Promise<AIMessage | AsyncIterable<unknown>> {
    const model: any = options.modelOverride
      ? options.modelOverride
      : await this.getModel(neuronId, userId, options.overrides);

    if (!model) {
      throw new NeuronProviderError(`Failed to get model for neuron: ${neuronId}`);
    }

    const call = new NeuronCall(neuronId);

    // Bridge explicit caller-supplied signal into our call controller.
    // We can't merge AbortSignals natively pre-Node-20 in a portable way,
    // so we use addEventListener — both edges (explicit signal, registry
    // controller) trigger our call.cancel().
    if (options.signal) {
      if (options.signal.aborted) {
        call.cancel({ reason: 'pre-aborted' });
      } else {
        options.signal.addEventListener(
          'abort',
          () => call.cancel({ reason: 'external-signal-aborted' }),
          { once: true },
        );
      }
    }

    // Bridge the run-control registry signal so an external interrupt
    // (`runControlRegistry.cancel`) propagates here even if the caller
    // didn't pass an explicit `signal`. Also: register this call so the
    // registry's `cancel()` can walk our Set and force-close us.
    const runCtx = options.runId ? runControlRegistry.get(options.runId) : undefined;
    if (runCtx) {
      runCtx.neuronCalls.add(call);
      if (runCtx.controller.signal.aborted) {
        call.cancel({ reason: 'run-already-aborted' });
      } else {
        runCtx.controller.signal.addEventListener(
          'abort',
          () => call.cancel({ reason: 'run-aborted' }),
          { once: true },
        );
      }
    }

    const cleanup = () => {
      if (runCtx) {
        runCtx.neuronCalls.delete(call);
      }
    };

    // Build invoke options — caller-supplied opts merged with our signal.
    // Caller's options.invokeOptions.signal (if any) is overridden — this
    // wrapper owns the signal for the call.
    const invokeOpts: Record<string, unknown> = {
      ...(options.invokeOptions || {}),
      signal: call.controller.signal,
    };

    if (options.stream) {
      // Streaming path: model.stream() returns an async iterable. We can't
      // await it (it's lazy), so we wrap it to install cleanup once the
      // caller is done iterating.
      let inner: AsyncIterable<unknown>;
      try {
        inner = await untilCancelled<AsyncIterable<unknown>>(model.stream(messages as any, invokeOpts), call.controller.signal);
      } catch (err) {
        cleanup();
        throw err;
      }
      return wrapStreamWithCleanup(inner, call.controller.signal, cleanup);
    }

    // Non-streaming path: await + cleanup. Not every client listens to the
    // signal (Google's only does while streaming), and a run that is stopped
    // must not wait for an answer that nobody reads any more.
    try {
      return await untilCancelled<AIMessage>(model.invoke(messages as any, invokeOpts), call.controller.signal);
    } finally {
      cleanup();
    }
  }

  async getConfig(neuronId: string, userId: string): Promise<NeuronConfig> {
    const cacheKey = `${userId}:${neuronId}`;
    let config = this.configCache.get(cacheKey);
    if (config) return config;
    let doc = await Neuron.findOne({
      neuronId,
      $or: [{ userId }, { isPublic: true }, ...SYSTEM_OWNER_BRANCHES],
    });
    const aliasTarget = doc ? undefined : (await loadModelConfig()).aliases[neuronId];
    if (aliasTarget) {
      doc = await Neuron.findOne({
        neuronId: aliasTarget,
        $or: [{ userId }, { isPublic: true }, ...SYSTEM_OWNER_BRANCHES],
      });
    }
    if (!doc && (neuronId === 'red-neuron' || neuronId === 'red-worker')) {
      doc = await Neuron.findOne({
        isDefault: true,
        role: neuronId === 'red-worker' ? 'worker' : 'chat',
        $or: SYSTEM_OWNER_BRANCHES,
      });
    }
    if (!doc) throw new NeuronNotFoundError(`Neuron '${neuronId}' not found`);

    // Resolve apiKey from secretName via the vault. Unset → undefined →
    // LangChain falls through to platform env vars (OPENAI_API_KEY etc.).
    //
    // For system neurons (canonical SYSTEM_USER_ID / isSystem / legacy
    // 'system'), the secret resolves under the *caller's* user ID — system
    // neurons share configuration but each caller pays from their own vault
    // entry.
    let resolvedKey: string | undefined;
    const docSecretName = (doc as any).secretName as string | undefined;
    if (docSecretName) {
      const ownerForSecret = isSystemNeuron(doc) ? userId : doc.userId;
      resolvedKey = await this.resolveSecret(docSecretName, ownerForSecret);
    }

    config = {
      id: doc.neuronId,
      name: doc.name,
      provider: doc.provider,
      endpoint: doc.endpoint,
      model: doc.model,
      apiKey: resolvedKey,
      secretName: docSecretName,
      temperature: doc.temperature,
      maxTokens: doc.maxTokens,
      topP: doc.topP,
      role: doc.role,
      tier: doc.tier,
      userId: doc.userId,
      isSystem: isSystemNeuron(doc),
      isPublic: doc.isPublic ?? false,
      audioOptimized: (doc as any).audioOptimized ?? false,
      // Both are optional subdocuments. `toObject` strips the Mongoose
      // document wrapper so the cached config is a plain value — it is handed
      // to executors that pass pieces of it to a child process, and a live
      // subdocument would carry the whole model surface with it.
      capabilities: plainSubdoc(doc.capabilities),
      parameters: plainSubdoc(doc.parameters),
    };
    this.configCache.set(cacheKey, config);
    return config;
  }

  /**
   * Resolve a secret name to its decrypted value via `@redbtn/redsecrets`.
   * Lazily imports the package so the engine tarball stays usable in
   * environments where redsecrets isn't installed (returns undefined and
   * falls through to the legacy / platform path).
   */
  private async resolveSecret(name: string, userId: string): Promise<string | undefined> {
    try {
      const mongoose = (await import('mongoose')).default;
      const db = mongoose.connection?.db;
      if (!db) {
        console.warn(`[NeuronRegistry] Cannot resolve secret '${name}' — mongoose not connected`);
        return undefined;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { repository: secretsRepo } = await import('@redbtn/redsecrets' as any);
      const batch = await secretsRepo.resolve(
        db,
        {
          names: [name],
          appName: 'redbtn',
          scope: 'user',
          scopeId: userId,
          // Forward the caller userId so the hardened redsecrets fallback only
          // matches this user's documents. Ignored by the installed 0.1.0.
          userId,
        },
        'secrets',
      );
      const value = batch?.[name];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch (err) {
      // Don't throw — fall through. The neuron will end up using the
      // platform env key (or inlined legacy apiKey if present), which
      // matches the documented graceful-degradation contract.
      console.warn(`[NeuronRegistry] Failed to resolve secret '${name}' for user '${userId}':`, err);
      return undefined;
    }
  }

  createModel(config: NeuronConfig): BaseChatModel {
    switch (config.provider) {
      case 'ollama':
        return new ChatOllama({
          baseUrl: config.endpoint,
          model: config.model,
          temperature: config.temperature ?? 0.0,
          numPredict: config.maxTokens,
          topP: config.topP,
          keepAlive: -1,
          fetch: createOllamaFetch(300000),
        });
      case 'openai':
        return new ChatOpenAI({
          modelName: config.model,
          temperature: config.temperature ?? 0.0,
          maxTokens: config.maxTokens,
          topP: config.topP,
          apiKey: keyFor(config, 'api.openai.com'),
          configuration: { baseURL: config.endpoint },
          // Emit token usage on the final streamed chunk (sets stream_options.
          // include_usage). Without this, streamed OpenAI calls carry no usage
          // and redToken metering counts them as zero.
          streamUsage: true,
        });
      case 'anthropic':
        // Current Claude models 400 on any sampling parameter ("`temperature`
        // is deprecated for this model") and on ChatAnthropic's default
        // `thinking: {type: 'disabled'}`, so send neither: adaptive thinking,
        // with depth set by the neuron's `parameters.effort` when it has one.
        return new ChatAnthropic({
          model: config.model,
          maxTokens: config.maxTokens,
          // The Anthropic SDK refuses a non-streamed call whose max_tokens
          // implies more than 10 minutes of output (above ~21,333), and the
          // tool-use loop invokes without streaming. Stream internally only
          // past that point: streamed `jsonSchema` structured output fails to
          // parse, so smaller neurons keep the plain request.
          ...((config.maxTokens ?? 0) > ANTHROPIC_NON_STREAMING_MAX_TOKENS ? { streaming: true } : {}),
          thinking: { type: 'adaptive' },
          // Cast: the installed SDK types predate `xhigh`, which the API accepts.
          ...(config.parameters?.effort
            ? { outputConfig: { effort: config.parameters.effort as 'high' } }
            : {}),
          apiKey: keyFor(config, 'api.anthropic.com'),
          clientOptions: { baseURL: config.endpoint },
        });
      case 'google':
        return new GoogleChatModel({
          model: config.model,
          temperature: config.temperature ?? 0.0,
          maxOutputTokens: config.maxTokens,
          topP: config.topP,
          apiKey: config.apiKey,
        }, resolveVisionCapability(config.provider, config.model, config.capabilities?.vision));
      case 'custom':
        return new ChatOpenAI({
          modelName: config.model,
          temperature: config.temperature ?? 0.0,
          maxTokens: config.maxTokens,
          topP: config.topP,
          apiKey: config.apiKey || NO_KEY,
          configuration: { baseURL: config.endpoint },
          streamUsage: true, // count streamed usage (see openai case)
        });
      case 'claude-code':
        // Not a chat model. `claude-code` neurons drive a Claude Code CLI
        // process through a dedicated executor (claudeCodeExecutor), which is
        // entered before `getModel()` is ever reached. Landing here means a
        // caller took the BaseChatModel path for a subscription neuron.
        throw new NeuronProviderError(
          'claude-code neurons run via claudeCodeExecutor, not createModel',
        );
      case 'agy-cli':
        // Same story as claude-code: an `agy -p` child driven by
        // agyCliExecutor, entered before `getModel()`. Throwing rather than
        // quietly building a Gemini API model matters more here than anywhere
        // else — a silent fallthrough to `google` would put a neuron that
        // exists to spend a SUBSCRIPTION back on the metered API, which is the
        // exact bill this provider was added to avoid.
        throw new NeuronProviderError(
          'agy-cli neurons run via agyCliExecutor, not createModel',
        );
      case 'copilot-sdk':
        // Subscription-backed programmatic SDK, intentionally not an API-key
        // LangChain model. Falling through would silently change the
        // credential/billing path, so execution must go through the SDK executor.
        throw new NeuronProviderError(
          'copilot-sdk neurons run via copilotSdkExecutor, not createModel',
        );
      case 'codex-cli':
        // Subscription-backed Codex CLI child driven by codexCliExecutor,
        // entered before getModel(). Throwing rather than falling through to
        // openai guarantees a subscription neuron never runs on the metered API.
        throw new NeuronProviderError(
          'codex-cli neurons run via codexCliExecutor, not createModel',
        );
      case 'opencode':
        // Not a chat model. `opencode` neurons drive the OpenCode CLI
        // process through a dedicated executor (opencodeExecutor), which is
        // entered before `getModel()` is ever reached.
        throw new NeuronProviderError(
          'opencode neurons run via opencodeExecutor, not createModel',
        );
      case 'opencode-zen':
      case 'zen':
        return new ChatOpenAI({
          modelName: config.model,
          temperature: config.temperature ?? 0.0,
          maxTokens: config.maxTokens,
          topP: config.topP,
          apiKey:
            keyFor(config, 'opencode.ai') ||
            process.env.OPENCODE_ZEN_API_KEY ||
            process.env.OPENCODE_API_KEY ||
            process.env.ZEN_API_KEY ||
            NO_KEY,
          configuration: { baseURL: config.endpoint || 'https://opencode.ai/zen/v1' },
          streamUsage: true,
        });
      default:
        throw new NeuronProviderError(`Unknown provider: ${(config as NeuronConfig).provider}`);
    }
  }

  private async validateAccess(config: NeuronConfig, userId: string): Promise<void> {
    if (config.userId === userId) return;
    // Recognise system neurons in all migrated forms (canonical ID / isSystem
    // flag / legacy string). Pre-fix this only matched the legacy string, so a
    // canonical-ID system neuron was treated as another user's private neuron.
    if (isSystemNeuron(config as { userId?: string; isSystem?: boolean })) {
      const userTier = await this.getUserTier(userId);
      if (userTier > config.tier) {
        throw new NeuronAccessDeniedError(
          `Neuron '${config.id}' requires tier ${config.tier} or higher (user has tier ${userTier})`
        );
      }
      return;
    }
    if (config.isPublic === true) {
      return;
    }
    throw new NeuronAccessDeniedError(`Neuron '${config.id}' is private`);
  }

  private async getUserTier(userId: string): Promise<number> {
    try {
      return await loadAccountLevel(userId);
    } catch (error) {
      console.error('[NeuronRegistry] Error loading user tier:', error);
      return LOWEST_ACCOUNT_LEVEL;
    }
  }

  async getUserNeurons(userId: string): Promise<NeuronConfig[]> {
    const userTier = await this.getUserTier(userId);
    const docs = await Neuron.find({
      $or: [
        { userId },
        { isPublic: true },
        ...SYSTEM_OWNER_BRANCHES.map((branch) => ({ ...branch, tier: { $gte: userTier } })),
      ],
    }).sort({ tier: 1, neuronId: 1 });
    return docs.map((doc) => ({
      id: doc.neuronId,
      name: doc.name,
      provider: doc.provider,
      endpoint: doc.endpoint,
      model: doc.model,
      apiKey: undefined,
      temperature: doc.temperature,
      maxTokens: doc.maxTokens,
      topP: doc.topP,
      role: doc.role,
      tier: doc.tier,
      userId: doc.userId,
      isPublic: doc.isPublic,
    }));
  }

  async clearCache(userId?: string): Promise<void> {
    if (userId) {
      const keysToDelete: string[] = [];
      for (const key of this.configCache.keys()) {
        if (key.startsWith(`${userId}:`)) keysToDelete.push(key);
      }
      keysToDelete.forEach((key) => this.configCache.delete(key));
      log.info(`Cleared ${keysToDelete.length} cache entries for user ${userId}`);
    } else {
      this.configCache.clear();
      log.info('Cleared entire cache');
    }
  }

  async subscribeToInvalidations(redisUrl: string): Promise<void> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Redis = require('ioredis');
      const sub = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
      sub.on('error', (err: Error) => {
        console.error('[NeuronRegistry] Redis sub error:', err.message);
      });
      await sub.subscribe('neuron:invalidate');
      sub.on('message', (_channel: string, message: string) => {
        // Support plain neuronId or JSON { neuronId, userId }
        let neuronId = message;
        try { const parsed = JSON.parse(message); neuronId = parsed.neuronId || message; } catch {}
        for (const key of this.configCache.keys()) {
          if (key === neuronId || key.endsWith(':' + neuronId)) {
            this.configCache.delete(key);
          }
        }
        log.info(`Cache invalidated via pub/sub for neuron: ${neuronId}`);
      });
      log.info('Subscribed to neuron:invalidate channel');
    } catch (err) {
      console.error('[NeuronRegistry] Failed to subscribe to invalidations:', err);
    }
  }

  async shutdown(): Promise<void> {
    await this.db.close();
    this.configCache.clear();
    log.info('Shutdown complete');
  }
}
