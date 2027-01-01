/** Serialize the minimal scope here. Only the child evaluates source text. */
import { randomUUID } from 'node:crypto';
import { NEEDS_CHILD, tryDataExpression } from './expression/dataExpression';
import { runExpression } from './expression/pool';
import { isPlainObject, planScope, scopePruningEnabled, type Keep } from './scopePruning';

/** Thrown when an expression is rejected, fails to evaluate, or times out. */
export class SafeExpressionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SafeExpressionError';
    }
}

export interface EvaluateOptions {
    /**
     * Wall-clock budget for running the expression itself, in milliseconds.
     * Defaults to 250ms. Rebuilding the scope inside the sandbox has its own,
     * size-scaled budget in the child so large state cannot eat it.
     */
    timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 250;

// Legacy callers can still carry infrastructure on the state object itself.
// These names are reserved at the root, never inside ordinary graph data.
const runtimeFields = new Set([
    '_abortController', '_graphRegistry', '_wsSend', 'connectionManager',
    'neuronRegistry', 'mcpClient', 'mcpRegistry', 'runPublisher', 'graphPublisher',
    'meteringClient', 'logger', 'memory',
]);

export function isRuntimePath(path: string): boolean {
    return runtimeFields.has(path.split('.', 1)[0].split('[', 1)[0]);
}

// Bound expansion before stringify, including repeated references to a large
// subtree. Only plain data crosses the pipe. Skip accessors and runtime clients.
function serializeScope(
    scope: Record<string, unknown>, bound: string[], plan: Map<string, Keep | undefined> | null,
    expression: string, references: Map<string, string>,
): string {
    const ancestors = new Set<object>();
    const state = Object.getOwnPropertyDescriptor(scope, 'state')?.value;
    let remaining = 64 * 1024 * 1024;
    let nodes = 1_000_000;

    // A graph can select a run credential from several sources with ||.
    // Send only opaque references for keys explicitly named in the expression.
    // Only a reference returned intact by this call is resolved by the worker.
    const names = expression.includes('_secrets') ? new Set(expression.match(/[\w$]+/g)) : null;
    function secretReferences(map: unknown): Record<string, string> | undefined {
        if (!names || !isPlainObject(map)) return undefined;
        const result: Record<string, string> = Object.create(null);
        for (const key of Object.keys(map)) {
            if (!names.has(key)) continue;
            const secret = Object.getOwnPropertyDescriptor(map, key)?.value;
            if (typeof secret !== 'string') continue;
            const ref = secret ? randomUUID() : '';
            if (ref) references.set(ref, secret);
            result[key] = ref;
        }
        return result;
    }

    function copy(value: unknown, keep?: Keep): unknown {
        remaining -= typeof value === 'string' ? Buffer.byteLength(value) : 1;
        if (--nodes < 0 || remaining < 0) throw new Error('Expression scope too large');
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        if (typeof value === 'bigint') return value.toString();
        if (typeof value !== 'object' || ancestors.has(value)) return undefined;
        if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
        if (value === process.env || (!Array.isArray(value) && !isPlainObject(value))) return undefined;

        ancestors.add(value);
        try {
            if (Array.isArray(value)) {
                if (value.length > nodes) throw new Error('Expression array too large');
                return Array.from({ length: value.length }, (_, i) =>
                    copy(Object.getOwnPropertyDescriptor(value, i)?.value) ?? null);
            }
            const children = keep && !keep.whole ? keep.children : undefined;
            const record: Record<string, unknown> = Object.create(null);
            for (const key of children?.keys() ?? Object.keys(value)) {
                if (value === state && runtimeFields.has(key)) continue;
                remaining -= Buffer.byteLength(key);
                const field = Object.getOwnPropertyDescriptor(value, key);
                if (!field?.enumerable || !('value' in field)) continue;
                record[key] = key === '_secrets' ? secretReferences(field.value) : copy(field.value, children?.get(key));
            }
            return record;
        } finally {
            ancestors.delete(value);
        }
    }

    const safe: Record<string, unknown> = Object.create(null);
    for (const key of bound) {
        if (key !== '_secrets') safe[key] = copy(Object.getOwnPropertyDescriptor(scope, key)?.value, plan?.get(key));
    }
    return JSON.stringify(safe);
}

const VALID_SCOPE_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Evaluate `expression` with `scope` bound as top-level variables, returning the
 * value with its JS type preserved. Throws `SafeExpressionError` if the
 * expression is rejected, fails, or times out. The evaluation can never reach
 * `process`, `require`, or any host global.
 */
export function evaluateExpression(
    expression: string,
    scope: Record<string, unknown>,
    opts?: EvaluateOptions,
): unknown {
    if (typeof expression !== 'string') {
        throw new SafeExpressionError('Expression must be a string');
    }

    const keys = Object.keys(scope ?? {});
    for (const key of keys) {
        if (!VALID_SCOPE_KEY.test(key)) {
            throw new SafeExpressionError(`Invalid scope variable name: ${key}`);
        }
    }

    if (expression.length > 256 * 1024) throw new SafeExpressionError('Expression too long');
    // An absent final field is undefined. Missing intermediates and
    // inherited members still need JavaScript's normal errors and semantics.
    const simple = /^(?:state|parameters)(?:\.[A-Za-z_$][\w$]*)+$/.test(expression);
    if (simple) {
        const parts = expression.split('.');
        if (parts[0] === 'state' && runtimeFields.has(parts[1])) return undefined;
        let value: unknown = scope;
        for (const [index, key] of parts.entries()) {
            if (typeof value !== 'string' && !Array.isArray(value) && !isPlainObject(value)) break;
            const field = Object.getOwnPropertyDescriptor(value, key);
            if (!field) {
                if (index === parts.length - 1 && !(key in Object(value))) return undefined;
                break;
            }
            if (!('value' in field) || (!field.enumerable && key !== 'length')) break;
            value = field.value;
            if (index !== parts.length - 1) continue;
            if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
            if (typeof value === 'number') return Number.isFinite(value) ? value || 0 : null;
        }
    }
    // Copy only what the expression can reach (see scopePruning.ts). Variables
    // it never names are left out and bound as undefined below.
    const plan = scopePruningEnabled() ? planScope(expression, keys) : null;
    const bound = keys.filter((key) => !plan || plan.get(key) !== undefined);

    try {
        const references = new Map<string, string>();
        const scopeJson = serializeScope(scope, bound, plan, expression, references);
        // Object paths return the same detached JSON data as the VM.
        if (simple) {
            const resolved = getByPath(JSON.parse(scopeJson), expression);
            if (resolved !== undefined) return resolved;
        }
        const timeout = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2000) {
            throw new SafeExpressionError('Invalid expression timeout');
        }
        if (!simple) {
            const local = tryDataExpression(expression, scopeJson, keys);
            if (local !== NEEDS_CHILD) return local;
        }
        const bindings = bound
            .map((key) => `const ${key}=__s[${JSON.stringify(key)}];`)
            .join('');
        // Scope variables the expression never names are not copied; bind them as
        // undefined so a `typeof x` style check still sees the name.
        const unbound = keys
            .filter((key) => !bound.includes(key))
            .map((key) => `const ${key}=undefined;`)
            .join('');
        // "use strict" + an IIFE so `this` is `undefined` inside; the parenthesised
        // expression keeps the author grammar (an expression yielding a typed value).
        // `__s` is captured into a local and removed from the global first.
        const code =
            '"use strict";(function(__s){' +
            bindings +
            unbound +
            'return (' +
            expression +
            ');})((function(){const s=globalThis.__s;globalThis.__s=undefined;return s;})())';

        const result = runExpression(code, scopeJson, timeout);
        return typeof result === 'string' ? references.get(result) ?? result : result;
    } catch (err) {
        throw new SafeExpressionError(
            `Expression evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}

/** Evaluate `expression` and coerce the result to a boolean. */
export function evaluateBoolean(
    expression: string,
    scope: Record<string, unknown>,
    opts?: EvaluateOptions,
): boolean {
    return Boolean(evaluateExpression(expression, scope, opts));
}

/**
 * Resolve a dotted/bracketed property path against `data` without eval or vm.
 * Supports `a.b.c`, `a[0].b`, and dotted numerics `a.0.b`. Returns `undefined`
 * for a missing segment or a malformed path, and never executes code — the
 * safe replacement for `new Function("data", "return data?." + path)`.
 */
export function getByPath(data: unknown, path: string): unknown {
    if (typeof path !== 'string' || path.length === 0) return data;
    let current: unknown = data;
    for (const segment of path.split('.')) {
        if (segment === '') continue;
        const tokens = parsePathSegment(segment);
        if (tokens === null) return undefined;
        for (const token of tokens) {
            if (current == null || current === process || current === process.env) return undefined;
            if (typeof current !== 'object' && typeof current !== 'string') return undefined;
            const field = Object.getOwnPropertyDescriptor(current, token);
            if (!field || !('value' in field) || typeof field.value === 'function') return undefined;
            if (field.value === process || field.value === process.env) return undefined;
            current = field.value;
        }
    }
    return current;
}

function parsePathSegment(segment: string): string[] | null {
    // name? ( '[' digits ']' )*  →  ["name", "0", "1", …]
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(segment);
    if (!match) return null;
    const name = match[1] ?? '';
    const brackets = match[2] ?? '';
    const tokens: string[] = [];
    if (name !== '') tokens.push(name);
    const indices = brackets.match(/\d+/g);
    if (indices) tokens.push(...indices);
    return tokens.length === 0 ? null : tokens;
}
