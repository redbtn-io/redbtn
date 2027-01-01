/**
 * A small data-only grammar for common graph conditions and templates.
 * Operate exclusively on the same pruned JSON that would go to the child.
 * No source compilation, host scope, dynamic calls or object coercion.
 * Anything ambiguous goes to the child, including errors (for V8's messages).
 */
export const NEEDS_CHILD = Symbol('needs child');

// Keep every non-whitespace character, even unsupported punctuation. No
// escapes, comments, computed keys, numeric separators or legacy octal.
const TOKEN = /[a-zA-Z_$][\w$]*|-?(?:0|[1-9]\d*)(?:\.\d+)?|"[^"\\\r\n]*"|'[^'\\\r\n]*'|[!=]==?|[<>]=|\?\.|\?\?|&&|\|\||\S/g;
const IDENTIFIER = /^[a-zA-Z_$][\w$]*$/;

function quoted(token: string): boolean {
    return token.length >= 2 && (token[0] === '"' || token[0] === "'");
}

function compare(left: unknown, op: string, right: unknown): unknown {
    if (op === '===') return left === right;
    if (op === '!==') return left !== right;
    if (op === '==' || op === '!=') {
        // Objects may define conversion hooks. Null checks never coerce.
        if (left != null && right != null && (typeof left === 'object' || typeof right === 'object')) throw NEEDS_CHILD;
        return op === '==' ? left == right : left != right;
    }
    if (typeof left === 'number' && typeof right === 'number') {
        if (op === '+') return left + right;
    } else if (typeof left !== 'string' || typeof right !== 'string') {
        throw NEEDS_CHILD;
    }
    switch (op) {
        case '<': return left < right;
        case '<=': return left <= right;
        case '>': return left > right;
        case '>=': return left >= right;
        default: throw NEEDS_CHILD;
    }
}

export function tryDataExpression(source: string, json: string, keys: string[]): unknown {
    // Bound work and recursion independently of the much larger IPC limits.
    // Leave custom bindings (including shadowed globals) and opaque credentials
    // entirely to the regular evaluator.
    if (source.length > 1024 || json.length > 256 * 1024 || source.includes('_secrets') ||
        keys.some(key => key !== 'state' && key !== 'parameters')) return NEEDS_CHILD;
    const tokens = source.match(TOKEN);
    if (!tokens || tokens.length > 96) return NEEDS_CHILD;
    const input: string[] = tokens;
    let pos = 0;
    let scope: Record<string, unknown> | undefined;

    function take(token: string): boolean {
        if (input[pos] !== token) return false;
        pos++;
        return true;
    }

    function path(root: string, active: boolean): unknown {
        if (!keys.includes(root)) throw NEEDS_CHILD;
        scope ??= JSON.parse(json) as Record<string, unknown>;
        let value: unknown = Object.getOwnPropertyDescriptor(scope, root)?.value;
        let skipped = !active;
        while (input[pos] === '.' || input[pos] === '?.' || input[pos] === '[') {
            const optional = take('?.');
            let key: string;
            if (take('[')) {
                key = input[pos++];
                if (!key || !take(']')) throw NEEDS_CHILD;
                if (quoted(key)) key = key.slice(1, -1);
                else if (!/^(?:0|[1-9]\d{0,8})$/.test(key)) throw NEEDS_CHILD;
            } else {
                if (!optional) pos++; // dot
                key = input[pos++];
                if (!key || !IDENTIFIER.test(key)) throw NEEDS_CHILD;
            }
            if (optional && value == null) skipped = true;
            if (key === 'trim' && take('(')) {
                if (!take(')')) throw NEEDS_CHILD;
                if (skipped) continue;
                if (typeof value !== 'string') throw NEEDS_CHILD;
                value = value.trim();
                continue;
            }
            if (skipped) continue;
            if (value == null) throw NEEDS_CHILD;
            const field = Object.getOwnPropertyDescriptor(value, key);
            if (!field && key in Object(value)) throw NEEDS_CHILD;
            value = field?.value;
        }
        return skipped ? undefined : value;
    }

    function atom(active: boolean): unknown {
        if (take('!')) return !atom(active);
        if (take('(')) {
            const result = chain(active);
            if (!take(')')) throw NEEDS_CHILD;
            return result;
        }
        const token = input[pos++];
        switch (token) {
            case 'state':
            case 'parameters': return path(token, active);
            case 'true': return true;
            case 'false': return false;
            case 'null': return null;
            case 'undefined': return undefined;
        }
        if (token && quoted(token)) return token.slice(1, -1);
        if (token && /^-?\d/.test(token)) return Number(token);
        throw NEEDS_CHILD;
    }

    function test(active: boolean): unknown {
        const left = atom(active);
        const op = input[pos];
        if (!['===', '!==', '==', '!=', '<', '<=', '>', '>=', '+'].includes(op)) return left;
        pos++;
        const right = atom(active);
        return active ? compare(left, op, right) : undefined;
    }

    // One logical operator per level. Parse skipped operands for syntax
    // but never dereference them (e.g. state.step && state.step.type).
    function chain(active: boolean): unknown {
        let result = test(active);
        const op = input[pos];
        if (op !== '&&' && op !== '||' && op !== '??') return result;
        while (take(op)) {
            const needed = op === '&&' ? !!result : op === '||' ? !result : result == null;
            const right = test(active && needed);
            if (needed) result = right;
        }
        return result;
    }

    try {
        const value = chain(true);
        // Restrict the grammar to data expressions and single literals.
        return pos === input.length && (scope || pos === 1) ? value : NEEDS_CHILD;
    } catch (error) {
        if (error !== NEEDS_CHILD) throw error;
        return NEEDS_CHILD;
    }
}
