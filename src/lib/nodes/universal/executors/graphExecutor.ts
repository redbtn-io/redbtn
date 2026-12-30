import { serverIdentity, withServerIdentity, requireRunIdentity, withGraphScope } from '../../../run/identity';
import { checkpointScope } from '../../../run/run-state';
import { applicationFields, executorUpdates, stepUpdates } from '../../../run/state-updates';
/**
 * Graph Step Executor
 *
 * Enables a universal node step to invoke another graph as a subgraph.
 * The subgraph executes using the parent's infrastructure (neuronRegistry,
 * mcpClient, connectionManager, runPublisher) — it does NOT acquire a separate
 * RunLock and does NOT create its own RunPublisher.
 *
 * Infinite recursion guard: the executor tracks subgraph call depth via
 * state._subgraphDepth and rejects execution at depth > 5.
 */

// Static import (contextLookup has no back-edge to the executors, so this is
// not circular — toolExecutor imports the same helper statically). Replaces an
// earlier module-top `require`, which couldn't resolve the extensionless `.ts`
// when the source is loaded directly under vitest.
import { inputData } from '../../../run/input-data';
import {
    getGraphRegistry,
    setSubgraphProfile,
    clearSubgraphProfile,
    getOverrideCeiling,
} from '../../../run/contextLookup';
<<<<<<< HEAD
import { withEnvironmentRun } from '../../../permissions/environment-loans';
import { withPrivateDesktopScope } from '../../../run/private-desktops';
=======
>>>>>>> origin/pr711
import { intersectProfiles } from '../../../permissions/constrain';
import { resolveCapabilityProfile } from '../../../permissions/resolve';
import { MODEL_DRIVEN_STATE_KEY, isModelDrivenState } from '../../../tools/caller-trust';
import { resolveRecursionLimit, isGraphRecursionError, formatRecursionLimitError } from '../../../graphs/recursionLimit';

export interface GraphStepConfig {
    /** ID of the graph to invoke (must exist in MongoDB graphs collection) */
    graphId: string;
    /**
     * Map parent state paths → subgraph input field names.
     * Supports {{state.X}} template syntax for the source path.
     * If omitted, passes the parent's entire data object through.
     *
     * Example: { "userQuery": "{{state.data.query.message}}" }
     */
    inputMapping?: Record<string, string>;
    /**
     * Where to store the subgraph's output in the parent state.
     * Use dot-notation to write into nested fields, e.g. "data.subResult".
     */
    outputField: string;
    /** Max time in ms before the subgraph is abandoned (no timeout if omitted) */
    timeout?: number;
    /**
     * Per-node parameter overrides injected into the subgraph as
     * `state.data.input._configOverrides`. The universalNode picks these up
     * the same way automation runs do.
     *
     * Example: { "search-node": { maxResults: 5 }, "respond-node": { temperature: 0.2 } }
     */
    configOverrides?: Record<string, any>;
    /**
     * Secret names to resolve and forward to the subgraph.
     * Resolved secrets are injected as `state.data.input._secrets` in the subgraph.
     * Falls back to forwarding parent state's `_secrets` when the list is empty.
     */
    secretNames?: string[];
    /** Error handling for this step (propagates to parent error handler by default) */
    errorHandling?: {
        retry?: number;
        retryDelay?: number;
        fallbackValue?: any;
        onError?: 'throw' | 'fallback' | 'skip' | 'continue';
    };
}

/**
 * Runtime overrides passed by the caller (e.g. from a parser subgraph output).
 * These are merged on top of the step-level config, allowing per-invocation
 * customisation without modifying the stored step config.
 */
export interface GraphExecutorRuntimeOverrides {
    /** Per-node parameter overrides (merged with / overriding config.configOverrides) */
    configOverrides?: Record<string, any>;
    /** Additional input fields to inject into the subgraph's data.input */
    input?: Record<string, any>;
}

/** Max subgraph call depth — prevents infinite recursion */
const MAX_SUBGRAPH_DEPTH = 5;

/**
 * Resolve a dotted path against a state object.
 * Supports simple template syntax: "{{state.data.query}}" → state.data.query value.
 */
function resolveStatePath(path: string, state: any): any {
    // Strip {{...}} wrapper if present
    const cleaned = path.trim().replace(/^\{\{(.+)\}\}$/, '$1').trim();
    // Navigate the path
    const parts = cleaned.split('.');
    let current: any = { state };
    for (const part of parts) {
        if (current == null || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
        current = current[part];
    }
    return current;
}

/**
 * Set a value at a dotted path within an object (mutates obj).
 */
function setNestedPath(obj: Record<string, any>, path: string, value: any): void {
    const parts = path.split('.');
    if (parts.includes('__proto__')) {
        throw new Error('Invalid subgraph mapping path');
    }
    let current = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (!Object.prototype.hasOwnProperty.call(current, key) || typeof current[key] !== 'object' || current[key] === null) {
            current[key] = {};
        }
        current = current[key];
    }
    current[parts[parts.length - 1]] = value;
}

/**
 * Execute a graph step — invoke a subgraph by graphId and return its output.
 *
 * @param config          - Step-level config (from the node's steps array in MongoDB)
 * @param state           - Current parent graph state
 * @param runtimeOverrides - Optional per-invocation overrides from the caller
 *                          (e.g. parser subgraph output). Merged on top of config.
 */
export async function executeGraph(
    config: GraphStepConfig,
    state: any,
    runtimeOverrides?: GraphExecutorRuntimeOverrides,
): Promise<Partial<any>> {
    const server = serverIdentity(state);
    if (server) return withServerIdentity(server, () => executeGraph(config, state, runtimeOverrides));
    const { graphId, inputMapping, outputField, timeout } = config;

    // Validate required config
    if (!graphId) throw new Error('Graph step missing required field: graphId');
    if (!outputField) throw new Error('Graph step missing required field: outputField');

    // Infinite recursion guard
    const currentDepth: number = state._subgraphDepth ?? 0;
    if (currentDepth >= MAX_SUBGRAPH_DEPTH) {
        throw new Error(
            `Graph step exceeded maximum subgraph depth (${MAX_SUBGRAPH_DEPTH}). ` +
            `Attempted to invoke '${graphId}' at depth ${currentDepth + 1}. ` +
            `Check for circular graph references.`
        );
    }

    // Acquire graph registry from run-context registry (with state fallback for tests)
    const graphRegistry = getGraphRegistry(state);
    if (!graphRegistry) {
        throw new Error(
            'Graph step requires graphRegistry in run context. ' +
            'Ensure runControlRegistry.register() was called with graphRegistry.'
        );
    }

    const identity = requireRunIdentity();
    const { userId, connectionIdentityUserId } = identity;

    console.log(`[GraphExecutor] Invoking subgraph '${graphId}' at depth ${currentDepth + 1} for user ${userId}`);

    // Compile the subgraph (hits LRU cache in GraphRegistry)
    const compiledGraph = await graphRegistry.getGraph(graphId, userId);

    // Resolve a human-readable subgraph name for the visibility tag. getConfig
    // is LRU-cached in GraphRegistry, so this is cheap. Best-effort — fall back
    // to the graphId when the registry doesn't expose getConfig (e.g. in tests).
    let subgraphName = graphId;
    try {
        if (typeof graphRegistry.getConfig === 'function') {
            const cfg = await graphRegistry.getConfig(graphId, userId);
            subgraphName = cfg?.name || cfg?.graphName || graphId;
        }
    } catch {
        // ignore — name is cosmetic, graphId is a fine fallback
    }

    // Build the subgraph's initial state.
    // Infrastructure (neuronRegistry, mcpClient, memory, runPublisher,
    // connectionManager, graphRegistry) lives in runControlRegistry keyed by
    // runId — and the subgraph inherits the parent's runId, so all of these
    // are visible via `getX(state)` helpers without being copied into state.
    // Keeping them out of state is what lets MongoCheckpointer serialize
    // checkpoints without hitting Mongoose-internal Symbols.
    // These are template defaults. The child inherits the bound invocation.
    const subInput: Record<string, any> = {
        runId: identity.runId,
        userId,
        ...(connectionIdentityUserId ? { callerUserId: connectionIdentityUserId } : {}),
        // Track depth to prevent recursion
        _subgraphDepth: currentDepth + 1,
        data: {},
    };

    const mapped = inputMapping && Object.keys(inputMapping).length > 0;
    let wholeInput = !mapped;
    if (mapped) {
        // Apply explicit field mapping: subgraph field ← resolved parent path
        for (const [subKey, parentPath] of Object.entries(inputMapping)) {
            const value = resolveStatePath(parentPath, state);
            if (subKey === 'input' && value !== undefined && value === state.data?.input) {
                wholeInput = true;
                // The engine rebuilds its own slots in a copied input bag below.
                subInput.data.input = value;
                continue;
            }
            const mapped = stepUpdates({ [subKey]: value }, ['data'], state);
            if (Object.prototype.hasOwnProperty.call(mapped, subKey)) setNestedPath(subInput.data, subKey, mapped[subKey]);
        }
    } else {
        // Default: pass a shallow clone of the parent's data
        subInput.data = { ...(state.data || {}) };
    }

    // Supply defaults only when the graph did not provide application data.
    if (!('userId' in subInput.data)) subInput.data.userId = userId;
    // SECURITY: the model-driven taint must survive EVERY subgraph hop.
    // `tool-resolver.resolveGraph` stamps it when a neuron invokes a graph as a
    // tool, and `toolExecutor` reads it to refuse internal auth to tool steps
    // inside that run. The `inputMapping` branch above starts from an empty
    // `data` and would otherwise drop the marker one level down, handing a
    // nested sub-graph its trust back. See lib/tools/caller-trust.
    if (isModelDrivenState(state)) {
        subInput[MODEL_DRIVEN_STATE_KEY] = true;
        subInput.data[MODEL_DRIVEN_STATE_KEY] = true;
    }
    if (subInput.callerUserId && !('callerUserId' in subInput.data)) subInput.data.callerUserId = subInput.callerUserId;
    if (connectionIdentityUserId && !('secretsIdentity' in subInput.data)) {
        subInput.data.secretsIdentity = identity.secretsIdentity ?? 'caller';
    }
    if (!('accountTier' in subInput.data)) subInput.data.accountTier = identity.accountTier;
    for (const key of ['defaultNeuronId', 'defaultWorkerNeuronId', 'systemMessage']) {
        if (!(key in subInput.data)) subInput.data[key] = state.data?.[key];
    }
    // Carry conversation messages so subgraph nodes can use history
    if (!subInput.data.messages) {
        subInput.messages = state.messages || [];
    }

    // Keep the parent's run id visible in templates after LangGraph
    // drops top-level fields that are not channels.
    const parentRunId = identity.runId;
    if (!('conversationId' in subInput.data)) subInput.data.conversationId = identity.conversationId;
    if (parentRunId) {
        if (!('runId' in subInput.data)) subInput.data.runId = parentRunId;
        if (!('options' in subInput.data)) subInput.data.options = { runId: parentRunId };
    }

    // Tag this execution as a subgraph invocation so graph nodes and logs can
    // distinguish it from a top-level chat/webhook/cron run.
    // Carry the parent run's runId forward so child runs are traceable.
    // Do not mutate the parent's input or treat mapped data as parameters.
    const selected = subInput.data.input;
    const inputBag = selected === undefined || (selected !== null && typeof selected === 'object' &&
        [Object.prototype, null].includes(Object.getPrototypeOf(selected)));
    if (inputBag) {
        subInput.data.input = {
            ...(mapped ? inputData(selected) : selected),
            ...inputData(runtimeOverrides?.input),
        };
        // Rebuild from the selected subset below, even if no name resolves.
        delete subInput.data.input._secrets;
        subInput.data.input._trigger = {
            type: 'subgraph',
            metadata: {
                parentRunId,
                parentGraphId: identity.graphId,
                subgraphDepth: currentDepth + 1,
            },
        };
    }

    // -----------------------------------------------------------------------
    // Subgraph VISIBILITY tag. The tool executor reads `state.data._subgraph`
    // and forwards it to RunPublisher.toolStart so every tool the subgraph
    // fires is tagged `subgraph:{depth,graphId,name}` in state.tools, the
    // persisted message tools, and the tool logs. The webapp filters on this
    // tag to hide/show subgraph-originated tools on the message bubble.
    //
    // `depth` reflects this invocation's depth (currentDepth + 1). For nested
    // subgraphs the depth is 2+. Each level overwrites `_subgraph` with its
    // own graphId/name/depth, so a tool always carries the tag of the deepest
    // subgraph that actually fired it.
    // -----------------------------------------------------------------------
    subInput.data._subgraph = {
        depth: currentDepth + 1,
        graphId,
        name: subgraphName,
    };

    // -----------------------------------------------------------------------
    // configOverrides — per-node parameter overrides for the subgraph.
    // Merge step-level config.configOverrides with caller runtimeOverrides,
    // then inject as state.data.input._configOverrides so universalNode picks
    // them up the same way automation runs do.
    // -----------------------------------------------------------------------
    const mergedConfigOverrides: Record<string, any> = {
        ...(wholeInput ? state.data?.input?._configOverrides : {}),
        ...(config.configOverrides || {}),
        ...(runtimeOverrides?.configOverrides || {}),
    };
    if (inputBag && Object.keys(mergedConfigOverrides).length > 0) {
        subInput.data.input = subInput.data.input || {};
        subInput.data.input._configOverrides = mergedConfigOverrides;
        console.log(`[GraphExecutor] Injecting configOverrides for '${graphId}': ${Object.keys(mergedConfigOverrides).join(', ')}`);
    }

    // -----------------------------------------------------------------------
    // secretNames — resolve secrets and forward to subgraph.
    // If secretNames is provided and non-empty, we resolve each named secret
    // from parent state's _secrets map (already resolved by the time it reaches
    // a node) and forward only the requested subset.
    // If secretNames is absent or empty, forward the parent's entire _secrets
    // blob so the subgraph can access the same secrets the parent has.
    // -----------------------------------------------------------------------
    const parentSecrets: Record<string, any> = state.data?.input?._secrets || state._secrets || {};
    if (config.secretNames && config.secretNames.length > 0) {
        const subset: Record<string, any> = {};
        for (const name of config.secretNames) {
            if (parentSecrets[name] !== undefined) {
                subset[name] = parentSecrets[name];
            } else {
                console.warn(`[GraphExecutor] Secret '${name}' not found in parent state for subgraph '${graphId}'`);
            }
        }
        if (inputBag && Object.keys(subset).length > 0) {
            subInput.data.input = subInput.data.input || {};
            subInput.data.input._secrets = subset;
        }
    } else if (inputBag && Object.keys(parentSecrets).length > 0) {
        // Forward full parent secrets when no explicit list
        subInput.data.input = subInput.data.input || {};
        subInput.data.input._secrets = parentSecrets;
    }

    // Use a unique ephemeral thread_id so the subgraph checkpointer doesn't
    // collide with the parent run's checkpoint. Doubles as the capability
    // scopeId below (unique per invocation → concurrency-safe).
    const threadId = `subgraph_${graphId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    let subConfig: any;
    try {
        subConfig = (compiledGraph as any)?.config
            || (typeof graphRegistry.getConfig === 'function'
                ? await graphRegistry.getConfig(graphId, userId)
                : undefined);
    } catch {
        // Fall back to undefined subConfig
    }

    const subRecursionLimit = resolveRecursionLimit(subConfig);
    const invokeConfig = {
        configurable: { thread_id: threadId, user_id: userId, ...checkpointScope(identity) },
        recursionLimit: subRecursionLimit,
    };

    // -----------------------------------------------------------------------
    // SUBGRAPH-SCOPED CAPABILITY PROFILE.
    //
    // By default a subgraph is enforced against the PARENT run's profile
    // (resolved once at run-start, keyed by the shared runId). That couples a
    // reusable subgraph's permissions to every caller — the parent must
    // pre-grant everything the subgraph needs. Instead: when the subgraph
    // declares its OWN `capabilities` AND is TRUSTED (a system graph, or owned
    // by the same user as the run), apply ITS profile for the duration of the
    // invocation, restoring the parent's when it returns.
    //
    // Trust gate: an untrusted (third-party / public) subgraph can NEVER
    // self-widen on a caller's machine — it inherits the parent profile. A
    // trusted subgraph MAY widen, because its `capabilities` field is itself a
    // grant authored by the account owner (or the system).
    // -----------------------------------------------------------------------
    let capabilityScopeId: string | undefined;
    try {
        const declaredSubProfile = resolveCapabilityProfile(subConfig);
        // A run that was handed its grant (an override) keeps it: a trusted
        // subgraph's own profile is narrowed to that grant, never wider.
        const ceiling = getOverrideCeiling(state);
        const subProfile = declaredSubProfile && ceiling
            ? intersectProfiles(declaredSubProfile, ceiling)
            : declaredSubProfile;
        if (subProfile && subConfig) {
            const trusted =
                subConfig.isSystem === true
                || (subConfig.userId != null && String(subConfig.userId) === String(userId));
            if (trusted) {
                capabilityScopeId = threadId;
                setSubgraphProfile(capabilityScopeId, subProfile);
                console.log(`[GraphExecutor] Subgraph '${graphId}' running under its OWN capability profile (trusted).`);
            } else {
                console.warn(`[GraphExecutor] Subgraph '${graphId}' declares a capability profile but is neither system nor owned by the run user — inheriting parent profile (no self-widen).`);
            }
        }
    } catch (e) {
        // Never let profile resolution break a subgraph invocation — fall back
        // to inheriting the parent profile (fail-safe: exec stays fail-closed).
        console.warn(`[GraphExecutor] Subgraph '${graphId}' capability-scope resolution failed (inheriting parent): ${e instanceof Error ? e.message : String(e)}`);
    }

    let result: any;
    const t0 = Date.now();
<<<<<<< HEAD
    const invoke = () => withEnvironmentRun(undefined, () => withPrivateDesktopScope(capabilityScopeId,
        () => compiledGraph.graph.invoke(subInput, invokeConfig)));
=======
    const invoke = () => withGraphScope(capabilityScopeId,
        () => compiledGraph.graph.invoke(subInput, invokeConfig), subInput);
>>>>>>> origin/pr711

    let timer: ReturnType<typeof setTimeout> | undefined;
    const invocation = Promise.resolve().then(invoke).finally(() => {
        if (capabilityScopeId) clearSubgraphProfile(capabilityScopeId);
    });
    try {
        if (timeout && timeout > 0) {
            const timeoutPromise = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    // The invocation can outlive the caller. Deny further work until it settles.
                    if (capabilityScopeId) setSubgraphProfile(capabilityScopeId, { name: 'expired', capabilities: [] });
                    reject(new Error(`Subgraph '${graphId}' timed out after ${timeout}ms`));
                }, timeout);
            });
            result = await Promise.race([invocation, timeoutPromise]);
        } else {
            result = await invocation;
        }
    } catch (err) {
        if (isGraphRecursionError(err)) {
            throw new Error(formatRecursionLimitError(err, subRecursionLimit));
        }
        throw err;
    } finally {
        if (timer) clearTimeout(timer);
    }

    const elapsed = Date.now() - t0;
    const outputKeys = Object.keys(result?.data || result || {});
    console.log(
        `[GraphExecutor] Subgraph '${graphId}' completed in ${elapsed}ms. ` +
        `Output keys: ${outputKeys.join(', ') || '(none)'}`
    );

    // Extract meaningful output — prefer result.data (standard graph output), fall back to root
    const output = result?.data ?? result;

    return executorUpdates({ [outputField]: ['data', 'input', 'data.input', 'parameters', 'data.parameters'].includes(outputField) && output && typeof output === 'object'
        ? applicationFields(output, outputField.split('.')) : output });
}

export default executeGraph;
