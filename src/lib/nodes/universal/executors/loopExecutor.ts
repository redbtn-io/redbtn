import { applicationFields, keepDirectWrites, recordData } from '../../../run/state-updates';
/**
 * Loop Step Executor
 *
 * Executes a sequence of steps repeatedly until an exit condition is met or max iterations reached.
 * Supports accumulation of results across iterations.
 *
 * Use cases:
 * - Iterative web search (search → evaluate → refine → repeat)
 * - Retry logic with progressive refinement
 * - Batch processing with result accumulation
 */
import type { LoopStepConfig } from '../types';
import { executeStep } from '../stepExecutor';
import { checkAbort } from '../universalNode';
import { getRunPublisher } from '../../../run/contextLookup';
import { PARALLEL_BRANCH_FAILURE_KEY } from '../../../run/run-shared-state';
import { evaluateBoolean } from '../safeExpression';

// Debug logging - set to true to enable verbose logs
const DEBUG = false;

/**
 * Convert flat dot-notation object to nested object
 * Example: { 'data.executionPlan': {...}, 'data.hasPlan': true }
 *       → { data: { executionPlan: {...}, hasPlan: true } }
 */
function convertFlatToNested(flat: Record<string, any>): Record<string, any> {
    const nested: Record<string, any> = {};
    for (const [key, value] of Object.entries(flat)) {
        if (!key.includes('.')) {
            // Top-level field, set directly
            nested[key] = value;
        }
        else {
            // Nested field with dot notation
            const parts = key.split('.');
            let current: Record<string, any> = nested;
            // Navigate/create nested structure
            for (let i = 0; i < parts.length - 1; i++) {
                const part = parts[i];
                if (!Object.prototype.hasOwnProperty.call(current, part) || !current[part] || typeof current[part] !== 'object') {
                    current[part] = {};
                }
                current = current[part];
            }
            // Set the final value
            const lastPart = parts[parts.length - 1];
            current[lastPart] = value;
        }
    }
    return nested;
}

/**
 * Deep merge source into target (mutates target)
 */
function deepMergeInPlace(target: Record<string, any>, source: Record<string, any>): void {
    for (const key of Object.keys(source)) {
        if (key === '__proto__') continue;
        if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
            // Recursively merge nested objects
            if (!Object.prototype.hasOwnProperty.call(target, key) || !target[key] || typeof target[key] !== 'object') {
                target[key] = {};
            }
            deepMergeInPlace(target[key], source[key]);
        }
        else {
            // Directly assign primitives, arrays, and null values
            target[key] = source[key];
        }
    }
}

/**
 * Resolve a config value that might be a template string like "{{parameters.maxIterations}}"
 * Returns the resolved value or the original value
 */
function resolveConfigValue(value: any, state: any): any {
    if (typeof value !== 'string') {
        return value;
    }
    // Check if it's a simple parameter template like "{{parameters.maxIterations}}"
    const paramMatch = value.match(/^\{\{parameters\.(\w+)\}\}$/);
    if (paramMatch && state.parameters) {
        const paramName = paramMatch[1];
        const resolved = state.parameters[paramName];
        if (resolved !== undefined) {
            if (DEBUG)
                console.log(`[LoopExecutor] Resolved parameter ${paramName}:`, resolved);
            return resolved;
        }
    }
    // Not a template or couldn't resolve - return as-is
    return value;
}

/**
 * Execute a loop step - runs nested steps repeatedly until exit condition met
 *
 * @param config - Loop configuration with maxIterations, exitCondition, steps, etc.
 * @param state - Current state (includes data from previous steps)
 * @returns Partial state update with loop results
 */
/**
 * The run-shared marker a failing node in a `parallel:` block leaves for its
 * siblings (see `markParallelBranchFailure` in universalNode). Returns it when
 * it names a DIFFERENT graph node than the one this loop runs in.
 */
export function siblingBranchFailure(state: any): { node: string; error: string } | null {
    const marker = state?.shared?.[PARALLEL_BRANCH_FAILURE_KEY];
    if (!marker || typeof marker !== 'object') return null;
    const node = typeof marker.node === 'string' ? marker.node : '';
    const own = state?.nodeConfig?.graphNodeId;
    if (!node || (own && node === own)) return null;
    return { node, error: typeof marker.error === 'string' ? marker.error : 'failed' };
}

export async function executeLoop(
  config: LoopStepConfig,
  state: any,
  parameters: Record<string, any> = {},
): Promise<Partial<any>> {
    console.log('[LoopExecutor] ====== STARTING LOOP ======');
    console.log('[LoopExecutor] MaxIterations:', config.maxIterations);
    console.log('[LoopExecutor] ExitCondition:', config.exitCondition);
    console.log('[LoopExecutor] Steps count:', config.steps?.length);
    console.log('[LoopExecutor] OnMaxIterations:', config.onMaxIterations);
    const { exitCondition, accumulatorField, steps, onMaxIterations = 'continue' } = config;
    // Resolve maxIterations - might be a template like "{{parameters.maxIterations}}"
    const resolvedMaxIterations = resolveConfigValue(config.maxIterations, state);
    const maxIterations = typeof resolvedMaxIterations === 'number' ? resolvedMaxIterations : 5;
    if (DEBUG) {
        console.log(`[LoopExecutor] Starting loop (max: ${maxIterations}, steps: ${steps?.length || 0})`);
    }
    // Validate loop has steps
    if (!steps || steps.length === 0) {
        throw new Error('[LoopExecutor] Loop must have at least one step');
    }
    // Initialize accumulator array if field specified
    const accumulatorArray: any[] = [];
    // Track iteration count (1-indexed for user-friendly exit conditions)
    let iteration = 0;
    let exitConditionMet = false;
    let exitedOnSiblingFailure = false;
    // Clone current state to avoid mutating during loop
    const loopState: Record<string, any> = { ...state };
    // Resolve the RunPublisher via the run-control registry. As of the
    // "infrastructure-out-of-graph-state" refactor (see functions/run.js +
    // run/contextLookup.ts) the publisher is NO LONGER attached to graph
    // state — `loopState.runPublisher` is always undefined here. Reading it
    // directly silently disabled BOTH the per-iteration `state.shared`
    // re-hydrate AND the parallel-context auto-state overlay, so polling
    // loops inside `parallel:` blocks (e.g. the thinking-indicator) never
    // saw peer-branch writes and ran to maxIterations. `getRunPublisher`
    // reads the registry first and falls back to `state.runPublisher` for
    // direct/test callers.
    const loopPublisher = getRunPublisher(loopState);
    // Top-level fields that steps of this loop returned.
    const written = new Set<string>();
    while (iteration < maxIterations && !exitConditionMet) {
        iteration++;
        console.log(`[LoopExecutor] ====== ITERATION ${iteration}/${maxIterations} ======`);

        // Re-hydrate `state.shared` at the start of every iteration —
        // EXPLICIT cross-branch namespace (PR #121 layer). Required
        // for polling loops that read `state.shared.<key>`.
        if (loopPublisher) {
            try {
                loopState.shared = await loopPublisher.getSharedState();
            } catch (err) {
                console.warn('[LoopExecutor] Failed to hydrate state.shared:', err);
                loopState.shared = loopState.shared ?? {};
            }
        }

        // Implicit auto-state overlay for parallel-context loops. A
        // polling loop inside a parallel branch (e.g. claude-assistant's
        // thinking-indicator) sees peer writes to plain `state.data.x`
        // here without the config needing a `shared.` prefix. No-op
        // outside parallel blocks.
        if (loopState._parallelContext && loopPublisher) {
            try {
                const autoState = await loopPublisher.getAutoState();
                if (autoState && Object.keys(autoState).length > 0) {
                    // eslint-disable-next-line @typescript-eslint/no-require-imports
                    const { applyAutoStateOnto } = require('../../../run/run-auto-state');
                    applyAutoStateOnto(loopState, autoState);
                }
            } catch (err) {
                console.warn('[LoopExecutor] Failed to overlay auto-state:', err);
            }
        }

        // A polling loop in a `parallel:` block (the thinking-indicator) exits
        // when a sibling branch has FAILED. The sibling routes the run to
        // error_handler, but LangGraph only reaches the join once every branch
        // returns, and the producer that would have written the poller's exit
        // flag (e.g. `shared.thinking = false`) died before it could. Without
        // this, the poller spun until the run was cancelled by hand
        // (gemini-assistant on beta, 2026-09-30: 54 iterations of typing).
        if (loopState._parallelContext) {
            const failed = siblingBranchFailure(loopState);
            if (failed) {
                console.warn(
                    `[LoopExecutor] Sibling branch "${failed.node}" failed — stopping this polling loop ` +
                    `after ${iteration - 1} iteration(s): ${failed.error}`,
                );
                iteration--;
                exitedOnSiblingFailure = true;
                break;
            }
        }

        // Check for run abort before starting iteration
        checkAbort(loopState);

        // Execute all steps in this iteration
        for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
            const step = steps[stepIndex];
            const stepNumber = stepIndex + 1;
            try {
                // Create iteration state with current loop data and metadata
                // Inject loop metadata into data object
                const iterationState = {
                    ...loopState,
                    data: {
                        ...(loopState.data || {}),
                        loopIteration: iteration,
                        loopAccumulator: accumulatorArray
                    }
                };
                // Execute step
                const dataBefore = recordData(iterationState.data, loopState.data);
                let stepUpdate: Partial<any> = {};
                try {
                    stepUpdate = await executeStep(step, iterationState, parameters);
                } finally {
                    keepDirectWrites(loopState.data ??= {}, dataBefore, iterationState.data, stepUpdate);
                }
                // Convert flat dot-notation keys to nested and deep merge
                const nestedUpdate = convertFlatToNested(stepUpdate);
                for (const key of Object.keys(nestedUpdate)) written.add(key);
                deepMergeInPlace(loopState, nestedUpdate);
                if (DEBUG) {
                    console.log(`[LoopExecutor] Iteration ${iteration}, Step ${stepNumber} completed.`, `Updated:`, Object.keys(stepUpdate).join(', '));
                }
            }
            catch (error: any) {
                console.error(`[LoopExecutor] Iteration ${iteration}, Step ${stepNumber} (${step.type}) failed:`, error.message);
                // Preserve RunInterruptedError as-is so universalNode's catch
                // can route it to publisher.interrupt() instead of treating
                // it as a generic step error and falling through to the
                // error_handler. Wrapping it in a plain Error here was the
                // reason supersession-interrupts inside indicator loops were
                // surfacing as graph errors instead of clean cancellations.
                if (error?.name === 'RunInterruptedError') throw error;
                throw new Error(`Loop iteration ${iteration}, step ${stepNumber} (${step.type}) failed: ${error.message}`);
            }
        }
        // Accumulate iteration result if field specified
        if (accumulatorField && loopState[accumulatorField] !== undefined) {
            accumulatorArray.push(loopState[accumulatorField]);
        }
        // Evaluate exit condition
        try {
            exitConditionMet = evaluateExitCondition(exitCondition, {
                ...loopState,
                data: {
                    ...(loopState.data || {}),
                    loopIteration: iteration,
                    loopAccumulator: accumulatorArray
                }
            });
            if (exitConditionMet) {
                if (DEBUG)
                    console.log(`[LoopExecutor] Exit condition met after ${iteration} iteration(s)`);
            }
        }
        catch (error: any) {
            console.warn(`[LoopExecutor] Error evaluating exit condition: ${error.message}`, `Condition: ${exitCondition}`);
            // Continue loop on evaluation error (safer than crashing)
        }
    }
    // Handle max iterations reached
    if (iteration === maxIterations && !exitConditionMet && !exitedOnSiblingFailure) {
        console.warn(`[LoopExecutor] Max iterations (${maxIterations}) reached without meeting exit condition`);
        if (onMaxIterations === 'throw') {
            throw new Error(`Loop exceeded max iterations (${maxIterations}) without meeting exit condition: ${exitCondition}`);
        }
        // onMaxIterations === 'continue' - proceed with current state
    }
    if (DEBUG) {
        console.log(`[LoopExecutor] Loop complete. Iterations: ${iteration}, Exit condition met: ${exitConditionMet}`);
    }
    // Build result object - ONLY include data fields that changed during loop
    // Do NOT spread entire loopState (contains infrastructure like mcpClient, logger, etc.)
    const infrastructureKeys = ['mcpClient', 'logger', 'neuronRegistry', 'memory',
        // 'messageQueue' removed in v0.0.51-alpha — no longer in graph state
        'data']; // IMPORTANT: Don't return 'data' directly - it overwrites parent state!
    // These came in with the state. They are only an output of this loop when
    // one of its steps returned them.
    const inheritedKeys = ['userId', 'callerUserId', 'runId', 'accountTier', 'options', 'query'];
    const result: Record<string, any> = {
        loopIterations: iteration,
        loopExitConditionMet: exitConditionMet,
        ...(exitedOnSiblingFailure ? { loopExitedOnSiblingFailure: true } : {}),
    };
    // Copy only data fields (not infrastructure) from loop state
    // IMPORTANT: Only include fields with defined values to avoid overwriting graph state with undefined
    for (const key of Object.keys(loopState)) {
        if (!infrastructureKeys.includes(key) && !key.startsWith('_') &&
            (!inheritedKeys.includes(key) || written.has(key))) {
            const value = loopState[key];
            // Skip undefined values - let LangGraph preserve existing state values
            if (value !== undefined) {
                result[key] = value;
            }
        }
    }
    // Handle data field separately - return as dot-notation updates to preserve parent state
    if (loopState.data && typeof loopState.data === 'object') {
        for (const dataKey of Object.keys(loopState.data)) {
            if (loopState.data[dataKey] !== undefined) {
                result[`data.${dataKey}`] = loopState.data[dataKey];
            }
        }
    }
    if (DEBUG)
        console.log('[LoopExecutor] Returning fields:', Object.keys(result).join(', '));
    const updates = applicationFields(result);
    // Accumulators are new writes, not inherited state. Return them for
    // the same validation as any other step output.
    if (accumulatorField) {
        const accumulatorArrayField = `${accumulatorField}Array`;
        updates[accumulatorArrayField] = accumulatorArray;
        updates[`${accumulatorField}Count`] = accumulatorArray.length;
    }
    return updates;
}

/**
 * Evaluate exit condition expression
 *
 * Supports:
 * - Comparisons: ===, !==, >, <, >=, <=
 * - Logical: &&, ||
 * - State access: state.field, state.loopIteration, state.loopAccumulator
 *
 * @param condition - Exit condition expression string
 * @param state - Current state with loop metadata
 * @returns True if loop should exit, false if should continue
 */
export function evaluateExitCondition(condition: string, state: any): boolean {
    try {
        // Evaluate in a sandboxed vm with only `state` in scope (no host globals).
        return evaluateBoolean(condition, { state });
    }
    catch (error: any) {
        console.error(`[LoopExecutor] Failed to evaluate exit condition: ${condition}`, error.message);
        // On error, don't exit loop (safer default)
        return false;
    }
}
