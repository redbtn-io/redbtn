/**
 * Template Renderer
 *
 * Renders template variables in the format {{state.fieldName}} by substituting
 * them with actual values from the state object.
 *
 * Supports:
 * - State fields: {{state.query}}, {{state.user.name}}
 * - Parameters: {{parameters.temperature}}, {{parameters.model}}
 * - Global State: {{globalState.namespace.key}} (persisted across workflows)
 * - Expressions: {{state.a || 'fallback'}}, {{state.n > 3 ? 'many' : 'few'}},
 *   {{(() => state.items.length)()}} — evaluated through `resolveValue`, the
 *   same evaluator a transform step uses, so a prompt and a transform reading
 *   the same expression in the same run agree
 * - Multiple variables in same string
 * - Undefined variables are left as-is (not replaced)
 *
 * Examples:
 *
 * renderTemplate("Hello {{state.user.name}}", { user: { name: "Alice" } })
 * // Returns: "Hello Alice"
 *
 * renderTemplate("Temp: {{parameters.temperature}}", { parameters: { temperature: 0.7 } })
 * // Returns: "Temp: 0.7"
 *
 * renderTemplate("Search: {{state.query}}", { query: "TypeScript" })
 * // Returns: "Search: TypeScript"
 *
 * renderTemplate("Missing: {{state.unknown}}", {})
 * // Returns: "Missing: {{state.unknown}}" (variable not found, left as-is)
 *
 * // Global state (async):
 * await renderTemplateAsync("API Key: {{globalState.config.api_key}}", state)
 * // Returns: "API Key: sk-xxx..." (fetched from persistent storage)
 */

import { getGlobalStateClient } from '../../globalState';
import { evaluateExpression, isRuntimePath } from './safeExpression';

/**
 * Build a GlobalStateClient scoped to the current run's user.
 *
 * TENANT ISOLATION: resolving `{{globalState.ns.key}}` must run under the
 * user who owns THIS run — never a process-wide singleton that another
 * concurrent run may have left behind. We derive the identity from `state`
 * (the same fields transformExecutor uses) and pass explicit options, which
 * `getGlobalStateClient` now honours by returning a fresh, per-call client
 * instead of the shared ambient one. Passing options is required: without an
 * identity the lookup would silently fall through to the internal-key path
 * and lose per-user scoping.
 */
function getTemplateGlobalStateClient(state?: any) {
    return getGlobalStateClient({
        userId: state?.data?.userId ?? state?.userId,
        workflowId: state?.data?.graphId ?? state?.graphId,
    });
}

/** A bare dotted path — the only form the two substitution passes below handle. */
const SIMPLE_PATH_PATTERN = /^(state|parameters)(\.\w+)+$/;

/** How many times a substituted value may itself be re-rendered. */
const MAX_RENDER_PASSES = 4;

/**
 * Locate every balanced `{{ … }}` group in a string.
 *
 * A regex cannot do this: an IIFE (`{{(() => { … })()}}`) and an object
 * literal both contain braces, and `/\{\{(.+?)\}\}/` stops at the first
 * inner `}}`. This walks the string tracking brace depth instead, so the
 * expression handed to the evaluator is the whole expression.
 *
 * An unbalanced `{{` (a stray mustache in prose) yields no match and is left
 * exactly where it is.
 */
export function findTemplateExpressions(
    template: string,
): Array<{ start: number; end: number; expression: string }> {
    const found: Array<{ start: number; end: number; expression: string }> = [];
    let i = 0;
    while (i < template.length - 1) {
        if (template[i] !== '{' || template[i + 1] !== '{') {
            i += 1;
            continue;
        }
        let depth = 0;
        let end = -1;
        for (let j = i + 2; j < template.length; j += 1) {
            const ch = template[j];
            if (ch === '{') {
                depth += 1;
            } else if (ch === '}') {
                if (depth > 0) {
                    depth -= 1;
                } else if (template[j + 1] === '}') {
                    end = j + 2;
                    break;
                } else {
                    break; // a lone `}` at depth 0 — not a template group
                }
            }
        }
        if (end < 0) {
            i += 2;
            continue;
        }
        found.push({ start: i, end, expression: template.slice(i + 2, end - 2).trim() });
        i = end;
    }
    return found;
}

/**
 * Evaluate the EXPRESSION forms of `{{ … }}` — `||` fallbacks, ternaries,
 * IIFEs, bracket indexing, comparisons — through the same `resolveValue` a
 * transform step uses, so a prompt and a transform reading the same expression
 * in the same run resolve it the same way.
 *
 * Before this pass existed, `renderTemplate` recognised ONLY the bare dotted
 * path `{{state.a.b}}`, and every other form was left in the string verbatim.
 * A neuron step's `systemPrompt` / `userPrompt` is rendered with
 * `renderTemplate`, so `{{state.data.x || '(none)'}}` reached the model as its
 * own source text and the model reported the placeholder as empty — while two
 * transform steps evaluating the same expression in the same run resolved it
 * (report 39, defect D2). `red-coder-node-opus` uses that idiom three times.
 *
 * Deliberately NOT applied to substituted values (see `renderPaths`): this pass can execute JavaScript, so it runs on the
 * template a graph author wrote and never on a value — a chat message, a tool
 * result, a fetched document — that merely happens to contain braces.
 *
 * Left untouched, so the passes below keep their existing behaviour:
 *   - simple dotted paths (handled, and deliberately preserved when missing),
 *   - `{{globalState.…}}` (belongs to `renderTemplateAsync`),
 *   - anything that never mentions `state` or `parameters` (a mustache in
 *     prose or a code sample is not ours to evaluate).
 */
function renderTemplateExpressions(template: string, state: any, data: (value: string) => string): string {
    if (!template.includes('{{')) return template;
    const groups = findTemplateExpressions(template);
    if (groups.length === 0) return renderPaths(template, state, 0, data);
    let out = '';
    let cursor = 0;
    for (const { start, end, expression } of groups) {
        out += renderPaths(template.slice(cursor, start), state, 0, data);
        cursor = end;
        const literal = template.slice(start, end);
        if (
            !expression ||
            SIMPLE_PATH_PATTERN.test(expression) ||
            /\bglobalState\b/.test(expression) ||
            !/\b(state|parameters)\b/.test(expression)
        ) {
            out += renderPaths(literal, state, 0, data);
            continue;
        }
        const value = resolveValue(`{{${expression}}}`, state);
        if (value === undefined || (typeof value === 'string' && value === `{{${expression}}}`)) {
            // `resolveValue` returns its own input when evaluation threw, and
            // `undefined` when the expression legitimately produced nothing.
            // Either way the author gets the source back plus a warning rather
            // than a silently empty prompt.
            console.warn(`[TemplateRenderer] Expression did not resolve: ${expression}`);
            out += renderPaths(literal, state, 0, data);
            continue;
        }
        out += typeof value === 'string' && isParameterValue(value, state.parameters)
            ? renderNested(value, state, 0, data)
            : data(asText(value));
    }
    return out + renderPaths(template.slice(cursor), state, 0, data);
}

const asText = (value: any): string => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));

/** Is this exact text one of the graph's parameters (`{{parameters.prompt || '…'}}`)? */
function isParameterValue(value: string, parameters: any): boolean {
    if (!value.includes('{{') || typeof parameters !== 'object' || parameters === null) return false;
    return Object.values(parameters).some((v) => v === value || (typeof v === 'object' && isParameterValue(value, v)));
}

/** A parameter's own `{{state.Y}}` / `{{parameters.Y}}`, paths only. Bounded, so two that name each other cannot spin. */
function renderNested(value: string, state: any, pass: number, data: (value: string) => string): string {
    return value.includes('{{') && pass + 1 < MAX_RENDER_PASSES ? renderPaths(value, state, pass + 1, data) : value;
}

/**
 * Fill in the bare `{{parameters.x}}` and `{{state.x}}` paths of text a graph
 * author wrote, in ONE scan.
 *
 * What comes from `state` (a chat message, a task, a tool result, a fetched
 * page) goes in exactly as it is and is never scanned again. It used to be: a
 * message containing `{{state.data}}` put the run's whole state into the prompt,
 * and a 64 KB task that quoted graph definitions became a 76 MB one (2026-12-30).
 * What comes from `parameters` is the author's too, so its own paths are filled in.
 * `data` sees every value from `state`, so that a later step can tell it from the author's text.
 */
function renderPaths(text: string, state: any, pass: number, data: (value: string) => string): string {
    return text.replace(/\{\{(parameters|state)\.(\w+(?:\.\w+)*)\}\}/g, (match, source, path) => {
        if (source === 'parameters') {
            const value = getNestedProperty(state.parameters || {}, path);
            if (value !== undefined) return typeof value === 'string' ? renderNested(value, state, pass, data) : asText(value);
            console.warn(`[TemplateRenderer] Parameter not found: parameters.${path}`);
            return match; // Return original {{parameters.xxx}} if not found
        }
        const value = getStateProperty(state, path);
        if (value !== undefined) return data(asText(value));
        // Fallback: try data. prefix (migration support)
        if (!path.startsWith('data.')) {
            const dataValue = getNestedProperty(state, `data.${path}`);
            if (dataValue !== undefined) return data(String(dataValue));
        }
        console.warn(`[TemplateRenderer] Variable not found: state.${path}`);
        return match; // Return original {{state.xxx}} if not found
    });
}

/**
 * Render a template string by replacing {{state.field}} and {{parameters.field}} variables
 *
 * Supports nested property access via dot notation, plus the expression forms
 * (`||` fallback, ternary, IIFE, indexing) that `resolveValue` supports.
 *
 * @param template - Template string with {{state.field}} or {{parameters.field}} placeholders
 * @param state - State object containing values to substitute (includes parameters)
 * @returns Rendered string with variables replaced
 */
export function renderTemplate(template: string, state: any): string {
    return renderTemplateExpressions(template, state, (value) => value);
}

/**
 * Render parameters object by replacing template variables in all string values
 *
 * Used for tool parameters where multiple fields may contain template variables.
 * Supports both {{state.xxx}} and {{parameters.xxx}} syntax.
 *
 * For pure template references like "{{parameters.temperature}}" that map to a
 * numeric value, the original type is preserved (not converted to string).
 *
 * Example:
 * renderParameters(
 *   { query: "{{state.search}}", temp: "{{parameters.temperature}}", maxResults: 5 },
 *   { search: "TypeScript", parameters: { temperature: 0.7 } }
 * )
 * // Returns: { query: "TypeScript", temp: 0.7, maxResults: 5 }
 *
 * @param parameters - Object with potentially templated string values
 * @param state - State object containing values to substitute
 * @returns New object with template variables replaced
 */
export function renderParameters(parameters: Record<string, any>, state: any): Record<string, any> {
    const rendered: Record<string, any> = {};
    if (!parameters || typeof parameters !== 'object') {
        return rendered;
    }
    for (const [key, value] of Object.entries(parameters)) {
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            // Recursively render nested objects
            rendered[key] = renderParameters(value, state);
        } else {
            // Use resolveValue for everything — handles primitives, templates, IIFEs, mixed strings
            const resolved = resolveValue(value, state);
            rendered[key] = resolved;
        }
    }
    return rendered;
}

/**
 * Get a nested property from an object using dot notation
 *
 * Examples:
 * getNestedProperty({ user: { name: "Alice" } }, "user.name")
 * // Returns: "Alice"
 *
 * getNestedProperty({ user: { name: "Alice" } }, "user.age")
 * // Returns: undefined
 *
 * getNestedProperty({ count: 5 }, "count")
 * // Returns: 5
 *
 * @param obj - Object to extract property from
 * @param path - Dot-separated property path (e.g., 'user.name')
 * @returns Property value or undefined if not found
 */
export function getNestedProperty(obj: any, path: string): any {
    return path.split('.').reduce((current, key) => {
        if (current == null || current === process || current === process.env || typeof current === 'function') return undefined;
        const field = Object.getOwnPropertyDescriptor(current, key);
        if (!field || !('value' in field) || typeof field.value === 'function') return undefined;
        return field.value === process || field.value === process.env ? undefined : field.value;
    }, obj);
}

// State paths also occur outside {{...}}, e.g. message fields, transform
// inputs and graph mappings. Apply the same reserved-root rule everywhere.
export function getStateProperty(state: any, path: string): any {
    return isRuntimePath(path) ? undefined : getNestedProperty(state, path);
}

/**
 * Unified value resolver — the single entry point for all template evaluation.
 *
 * Rules (applied in order):
 * 1. Non-string values are returned as-is (preserves boolean, number, null, object).
 * 2. Pure template expressions (exactly `{{...}}` with nothing outside):
 *    a. Try simple path resolution first (state.xxx, parameters.xxx).
 *    b. If that returns undefined OR the expression is complex (operators, ternary,
 *       function calls, array indexing, etc.), evaluate via the sandboxed evaluator with
 *       `state` in scope — this preserves the actual JS type of the result.
 * 3. Mixed template strings (contain `{{...}}` but also surrounding text) fall back
 *    to `renderTemplate`, which always returns a string.
 * 4. Strings with no template markers are returned as-is.
 *
 * Examples:
 *   resolveValue('{{true}}', state)                                  → true  (boolean)
 *   resolveValue('{{false}}', state)                                 → false (boolean)
 *   resolveValue('{{42}}', state)                                    → 42    (number)
 *   resolveValue('{{state.data.triggerType}}', state)                → actual value (preserves type)
 *   resolveValue('{{parameters.ns}}', state)                         → actual value (preserves type)
 *   resolveValue('{{state.x === "y" ? true : false}}', state)        → boolean
 *   resolveValue('{{state.plan.steps[state.idx || 0]}}', state)      → object/undefined
 *   resolveValue('hello {{state.name}}', state)                      → 'hello Alice' (string)
 *   resolveValue(42, state)                                          → 42    (non-string passthrough)
 *   resolveValue(true, state)                                        → true  (non-string passthrough)
 *
 * @param value - The value to resolve. May be any type.
 * @param state - Current graph state (includes `parameters` sub-object).
 * @returns Resolved value, type-preserving for pure expressions.
 */
export interface ResolveValueOptions {
    /**
     * Re-throw errors raised while evaluating a pure `{{ ... }}` expression.
     *
     * The historic default deliberately remains lenient for backwards
     * compatibility: callers that render display text can retain the original
     * template when a value is unavailable. State-mutating operations should
     * opt in so a malformed expression cannot be persisted as executable
     * source and consumed as ordinary data later in the run.
     */
    throwOnError?: boolean;
}

export function resolveValue(value: any, state: any, options: ResolveValueOptions = {}): any {
    // Rule 1: non-strings pass through unchanged
    if (typeof value !== 'string') {
        return value;
    }

    const trimmed = value.trim();

    // Rule 2: pure template expression — starts with {{ and ends with }}
    // with no other text outside the braces
    if (trimmed.startsWith('{{') && trimmed.endsWith('}}')) {
        const expression = trimmed.slice(2, -2).trim();

        // Detect simple path expressions: `state.a.b.c` or `parameters.a.b.c`
        // A "simple path" contains only word chars, dots, and no operators/parens/brackets/spaces
        const isSimplePath = /^(state|parameters)(\.\w+)+$/.test(expression);

        if (isSimplePath) {
            if (expression.startsWith('parameters.')) {
                const path = expression.slice('parameters.'.length);
                const resolved = getNestedProperty(state.parameters || {}, path);
                if (resolved !== undefined) {
                    return resolved;
                }
                // Fall through to expression evaluation if not found
            } else {
                // state.xxx
                const path = expression.slice('state.'.length);
                const resolved = getStateProperty(state, path);
                if (resolved !== undefined) {
                    return resolved;
                }
                // Try data. fallback (migration support)
                if (!path.startsWith('data.')) {
                    const dataValue = getNestedProperty(state, `data.${path}`);
                    if (dataValue !== undefined) {
                        return dataValue;
                    }
                }
                // Fall through to expression evaluation if not found
            }
        }

        // Complex expression (or simple path that returned undefined) — evaluate in the sandbox.
        //
        // `parameters` is bound alongside `state` so `{{parameters.x || 'y'}}`
        // evaluates instead of throwing a ReferenceError and falling back to
        // the raw source. Strictly additive: every expression that already
        // worked still does.
        try {
            return evaluateExpression(expression, { state, parameters: state?.parameters ?? {} });
        } catch (error) {
            console.error('[TemplateRenderer] resolveValue: failed to evaluate expression:', expression, error);
            if (options.throwOnError) {
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`Template expression failed to evaluate: ${message}`);
            }
            // Return the original string on error so callers see something useful
            return value;
        }
    }

    // Rule 3: mixed template string (has {{ but not pure) — string interpolation only
    if (value.includes('{{')) {
        return renderTemplate(value, state);
    }

    // Rule 4: no templates — return as-is
    return value;
}

/**
 * Check if a string contains any template variables
 *
 * Useful for optimization - skip rendering if no variables present.
 * Checks for {{state.xxx}}, {{parameters.xxx}}, and {{globalState.xxx}} patterns.
 *
 * @param str - String to check
 * @returns True if string contains template patterns
 */
export function hasTemplateVariables(str: string): boolean {
    if (/\{\{(state|parameters|globalState)\.\w+(?:\.\w+)*\}\}/.test(str)) return true;
    // Expression forms (`{{state.a || 'b'}}`, ternaries, IIFEs) are templates
    // too — a check that only recognised bare paths made callers that gate on
    // it skip rendering and pass the source through verbatim.
    return findTemplateExpressions(str).some(({ expression }) =>
        /\b(state|parameters|globalState)\b/.test(expression),
    );
}

/**
 * Check if a string contains globalState template variables
 *
 * @param str - String to check
 * @returns True if string contains globalState template patterns
 */
export function hasGlobalStateVariables(str: string): boolean {
    return /\{\{globalState\.\w+(?:\.\w+)*\}\}/.test(str);
}

/**
 * Extract all template variable names from a string
 *
 * Useful for validation - check if all required state/parameter fields are present.
 *
 * Example:
 * extractTemplateVariables("Hello {{state.user.name}}, temp: {{parameters.temperature}}")
 * // Returns: [{ type: "state", path: "user.name" }, { type: "parameters", path: "temperature" }]
 *
 * @param template - Template string
 * @returns Array of variable info objects
 */
export function extractTemplateVariables(template: string): Array<{ type: 'state' | 'parameters' | 'globalState'; path: string }> {
    const matches = template.matchAll(/\{\{(state|parameters|globalState)\.(\w+(?:\.\w+)*)\}\}/g);
    return Array.from(matches, match => ({ type: match[1] as 'state' | 'parameters' | 'globalState', path: match[2] }));
}

/**
 * Render a template string asynchronously, including globalState lookups
 *
 * Use this version when the template may contain {{globalState.namespace.key}} variables.
 * GlobalState values are fetched from persistent storage.
 *
 * @param template - Template string with {{state.xxx}}, {{parameters.xxx}}, or {{globalState.namespace.key}} placeholders
 * @param state - State object containing values to substitute
 * @returns Promise resolving to rendered string with variables replaced
 */
export async function renderTemplateAsync(template: string, state: any): Promise<string> {
    // First, do synchronous replacements for state and parameters. A
    // `{{globalState.x}}` that arrives inside a value (a chat message, a tool
    // result) is text, not a reference, so it is masked until the end.
    const MASK = '{{\u0000globalState.';
    const unmask = (text: string) => text.split(MASK).join('{{globalState.');
    let result = renderTemplateExpressions(template, state, (value) => value.split('{{globalState.').join(MASK));
    // Check if there are any globalState variables to resolve
    if (!hasGlobalStateVariables(result)) {
        return unmask(result);
    }
    // Find all globalState references
    const globalStateMatches = Array.from(result.matchAll(/\{\{globalState\.(\w+(?:\.\w+)*)\}\}/g));
    if (globalStateMatches.length === 0) {
        return unmask(result);
    }
    // Fetch all values in parallel — scoped to this run's user (see
    // getTemplateGlobalStateClient).
    const client = getTemplateGlobalStateClient(state);
    const replacements = await Promise.all(globalStateMatches.map(async (match) => {
        const fullMatch = match[0];
        const path = match[1];
        const value = await client.resolveTemplatePath(path);
        return { fullMatch, value };
    }));
    // Apply replacements
    for (const { fullMatch, value } of replacements) {
        if (value !== undefined) {
            const stringValue = typeof value === 'object' ? JSON.stringify(value) : String(value);
            result = result.replace(fullMatch, () => stringValue);
        }
        // Leave as-is if undefined (original behavior)
    }
    return unmask(result);
}

/**
 * Render parameters object asynchronously, including globalState lookups
 *
 * Use this version when parameters may contain {{globalState.namespace.key}} variables.
 *
 * @param parameters - Object with potentially templated string values
 * @param state - State object containing values to substitute
 * @returns Promise resolving to new object with template variables replaced
 */
export async function renderParametersAsync(parameters: Record<string, any>, state: any): Promise<Record<string, any>> {
    const rendered: Record<string, any> = {};
    for (const [key, value] of Object.entries(parameters)) {
        if (typeof value === 'string' && hasTemplateVariables(value)) {
            // Use async rendering if globalState variables present
            if (hasGlobalStateVariables(value)) {
                rendered[key] = await renderTemplateAsync(value, state);
            } else {
                rendered[key] = renderTemplate(value, state);
            }
        } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            // Recursively render nested objects
            rendered[key] = await renderParametersAsync(value, state);
        } else {
            // Keep non-string values as-is
            rendered[key] = value;
        }
    }
    return rendered;
}

/**
 * Pre-fetch globalState namespaces mentioned in a template
 *
 * Call this before rendering to ensure all globalState values are cached.
 * This optimizes performance by batching requests.
 *
 * @param template - Template string to analyze
 * @param state - Run state, used to scope the prefetch to this run's user
 *                (see getTemplateGlobalStateClient). Optional for backwards
 *                compatibility; omit only when no user context exists.
 */
export async function prefetchGlobalStateForTemplate(template: string, state?: any): Promise<void> {
    const matches = template.matchAll(/\{\{globalState\.(\w+)\.\w+(?:\.\w+)*\}\}/g);
    const namespaces = new Set<string>();
    for (const match of matches) {
        namespaces.add(match[1]);
    }
    if (namespaces.size === 0) return;
    const client = getTemplateGlobalStateClient(state);
    await Promise.all(Array.from(namespaces).map(ns => client.prefetch(ns)));
}
