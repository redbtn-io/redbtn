import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluateExpression } from '../../src/lib/nodes/universal/safeExpression';
import { withPrivateDesktopRun } from '../../src/lib/run/private-desktops';

it('denies filesystem opens and sockets after loading the filter', () => {
  const filter = resolve('dist/lib/nodes/universal/expression/filter.node');
  // Run outside the VM, even granting Node read access to the filter itself.
  const result = spawnSync(process.execPath, [
    '--jitless', '--permission', '--allow-addons', '--allow-fs-read=' + filter,
    '-e', `
      const fs = require('node:fs');
      const net = require('node:net');
      const report = e => fs.writeSync(1, e.code + '\\n');
      process.dlopen(module, process.argv[1]);
      try { fs.readFileSync(process.argv[1]); } catch (e) { report(e); }
      net.createServer().once('error', report).listen(0, '127.0.0.1', function () { this.close(); });
    `, filter,
  ], { env: {}, cwd: '/', encoding: 'utf8', timeout: 5000 });
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual(['EPERM', 'EPERM']);
});

it('bounds external allocations and recovers on the next call', () => {
  withPrivateDesktopRun({ runId: 'bounded' } as any, () => {
    expect(() => evaluateExpression('new ArrayBuffer(2 ** 31).byteLength', {})).toThrow();
    expect(evaluateExpression('1 + 2', {})).toBe(3);
  });
});

it('isolates globals and bounds work done when serializing the result', () => {
  withPrivateDesktopRun({ runId: 'fresh' } as any, () => {
    expect(evaluateExpression('globalThis.mark = 7', {})).toBe(7);
    expect(evaluateExpression('typeof globalThis.mark', {})).toBe('undefined');
    expect(() => evaluateExpression('({get x() { while(true) {} }})', {})).toThrow(/timed out/);
    expect(evaluateExpression('6 * 7', {})).toBe(42);
  });
});

it('does not invoke host getters or serialize runtime clients', () => {
  const state = { get opaque() { throw Error('getter'); }, client: new (class Client { secret = 'example'; })() };
  expect(evaluateExpression('Object.keys(state)', { state })).toEqual([]);
});

it('preserves undefined properties, special numbers and escaped strings', () => {
  const result = evaluateExpression(String.raw`({ items: [undefined, -0, NaN, Infinity, "\0u"], field: undefined })`, {});
  expect(result).toStrictEqual({ items: [undefined, -0, NaN, Infinity, '\0u'], field: undefined });
});

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

it('reuses a child within a run and never lends it to another run', () => {
  const launches = vi.mocked(spawn);
  launches.mockClear();
  const first = { runId: 'a' } as any;
  const second = { runId: 'b' } as any;
  for (const run of [first, first, second, first]) {
    withPrivateDesktopRun(run, () => {
      expect(evaluateExpression('state.data.x', { state: { data: { x: 5 } } })).toBe(5);
      expect(evaluateExpression('2 + 2', {})).toBe(4);
    });
  }
  expect(launches).toHaveBeenCalledTimes(2);
  for (const [, args, options] of launches.mock.calls) {
    expect(args).toContain('--permission');
    expect(Object.keys(options!.env!)).toEqual([]);
    expect(existsSync(String(options!.cwd))).toBe(false);
  }
});

it('keeps reserved run secrets and infrastructure out of broad scope reads', () => {
  const state = {
    data: { input: { _secrets: { API: 'private' }, arg: 'hello' } },
    runPublisher: { token: 'internal' },
  };
  expect(evaluateExpression('({...state})', { state })).toEqual({ data: { input: { arg: 'hello' } } });
});

it('lets a graph select a named credential while keeping its contents in the worker', () => {
  const state = { data: { input: { _secrets: { KEY: 'example credential', OTHER: 'not requested' } } } };
  const path = 'state.data.input._secrets';
  expect(evaluateExpression(path + '.KEY || "fallback"', { state })).toBe('example credential');
  expect(evaluateExpression('Object.keys(' + path + ').includes("KEY")', { state })).toBe(true);
  expect(evaluateExpression('JSON.stringify(' + path + '.KEY)', { state })).not.toContain('example credential');
  expect(evaluateExpression(path + '.MISSING || "fallback"', { state })).toBe('fallback');
});

it('reaps standalone calls before the next synchronous call', () => {
  const launches = vi.mocked(spawn);
  launches.mockClear();
  expect(evaluateExpression('2 + 2', {})).toBe(4);
  expect(launches).not.toHaveBeenCalled();
});
