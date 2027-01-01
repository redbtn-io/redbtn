import { beforeEach, expect, it, vi } from 'vitest';
import { evaluateExpression } from '../../src/lib/nodes/universal/safeExpression';
import { renderTemplate } from '../../src/lib/nodes/universal/templateRenderer';
import { runExpression } from '../../src/lib/nodes/universal/expression/pool';
import { withPrivateDesktopRun } from '../../src/lib/run/private-desktops';

vi.mock('../../src/lib/nodes/universal/expression/pool', { spy: true });
beforeEach(() => { vi.mocked(runExpression).mockClear(); });

const scope = {
    state: {
        data: {
            input: { message: ' \tHi 👋\n' }, empty: '', n: 0, flag: false,
            step: null, list: [{ id: 3 }], when: new Date(0), nan: NaN, negativeZero: -0,
        },
    },
    parameters: { n: '0', name: 'agent' },
};

it('agrees with the isolated evaluator on common data expressions without IPC', () => {
    const expressions = [
        'true', '-0', 'state.data.input.message || "hello"', 'state.data.input.message.trim()',
        'state.data.empty || parameters.name', "state.data.empty ?? 'fallback'",
        'state.data.flag ?? true', 'state.data.missing ?? state.data.list',
        'state.data.n === parameters.n', 'state.data.n == parameters.n', 'state.data.n !== null',
        'state.data.step != null', 'state.data.missing === undefined', 'state.data.nan === null',
        'state.data.negativeZero ?? 1', 'state.data.when || 0', 'state.data.list === state.data.list',
        'state.data.list[0].id >= 3', 'state.data.list?.[1]?.id', 'state.data["list"][0].id < 4',
        'state.data.step?.args.id', 'state.data.step && state.data.step.type == "search"',
        '!!state.data.list && (state.data.n || 0) <= 3', '!state.data.flag && state.data.list.length > 0',
        'state.data.input.message || state.data.missing.x', '(state.data.n || 0) + 1',
    ];
    withPrivateDesktopRun({ runId: 'parity' } as any, () => {
        const local = expressions.map(expr => evaluateExpression(expr, scope));
        expect(runExpression).not.toHaveBeenCalled();
        for (const [i, expr] of expressions.entries()) {
            // The comma operator deliberately takes the general JS route.
            expect(local[i], expr).toStrictEqual(evaluateExpression('0, (' + expr + ')', scope));
        }
        expect(runExpression).toHaveBeenCalledTimes(expressions.length);
    });
});

it('substitutes paths and defaults in a prompt without rescanning user data', () => {
    const state = { data: { text: ' {{state.private}} ' }, parameters: {}, private: 'hidden' };
    expect(renderTemplate('Hi {{parameters.name || "there"}}: {{state.data.text.trim()}}', state))
        .toBe('Hi there: {{state.private}}');
    expect(runExpression).not.toHaveBeenCalled();
});

it('only reads the sanitized copy and returns detached data', () => {
    const getter = vi.fn(() => 'hidden');
    const state = {
        runPublisher: { token: 'private' }, env: process.env, item: { id: 1 },
    };
    Object.defineProperty(state, 'accessor', { enumerable: true, get: getter });
    expect(evaluateExpression('state.accessor || state.env || state.runPublisher || false', { state })).toBe(false);
    const result = evaluateExpression('state.item || false', { state }) as typeof state.item;
    result.id = 2;
    expect(state.item.id).toBe(1);
    expect(getter).not.toHaveBeenCalled();
    expect(runExpression).not.toHaveBeenCalled();
});

it('leaves inherited members, coercion, custom bindings and secrets to the child', () => {
    withPrivateDesktopRun({ runId: 'fallback' } as any, () => {
        expect(evaluateExpression('state.data.constructor.name || 0', scope)).toBe('Object');
        expect(evaluateExpression('state.data.list == "x"', scope)).toBe(false);
        expect(evaluateExpression('state.data.n === undefined', { ...scope, undefined: 0 })).toBe(true);
        const state = { _secrets: { KEY: 'credential' } };
        expect(evaluateExpression('state._secrets.KEY || "none"', { state })).toBe('credential');
        expect(vi.mocked(runExpression).mock.lastCall![1]).not.toContain('credential');
        expect(runExpression).toHaveBeenCalledTimes(4);
    });
});

it('preserves errors and never accepts a partial parse', () => {
    for (const expr of [
        'state.data.n ?? 1 || 2', 'state.data.n === 01', 'state.data.list[00]', 'state.data.n.trim()',
        'state.data.n || state.data.missing.id', 'state.data.empty.trim(); true', 'state.data.n || "unterminated',
        'state.data.n || process.env', 'state.data.input.message || (',
    ]) {
        expect(() => evaluateExpression(expr, scope), expr).toThrow();
    }
    expect(runExpression).toHaveBeenCalledTimes(9);
    expect(() => evaluateExpression('state.data.n + 1', scope, { timeoutMs: 0 })).toThrow(/Invalid expression timeout/);
});
