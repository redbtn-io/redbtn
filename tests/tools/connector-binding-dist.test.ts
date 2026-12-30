/**
 * Connector binding in the compiled build, with the real mongoose module.
 *
 * `await import('mongoose')` compiles to `__importStar(require('mongoose'))`,
 * whose result has `default.connection` but no `connection`: on the real module
 * that is an inherited getter. Code reading `mongoose.connection` therefore
 * never saw a database in production, and every desktop and browser action was
 * refused. Vitest's own import interop falls back to the default export, so a
 * test against `src` cannot see this; these load `dist` through Node's require.
 *
 * Only the database handle on the real connection is replaced. Needs
 * `npm run build` first: skipped without a build, except in CI, which builds
 * before testing and must not skip.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const nodeRequire = createRequire(import.meta.url);
const dist = (file: string) => path.resolve(__dirname, '../../dist/lib', file);
const built = existsSync(dist('tools/native-registry.js'));

const DESKTOP = { environmentId: 'env_desk', installId: '4f8dee9e-c852-446a-a1e6-76ddfc9023db', name: 'alphaWorkstation', userId: 'user_a', kind: 'desktop-agent' };
const OTHER_DESKTOP = { environmentId: 'env_desk2', installId: '99935018-5750-4894-9829-90a93cc5fc61', name: 'alphaSystem', userId: 'user_a', kind: 'desktop-agent' };
const BROWSER = { environmentId: 'env_web', installId: '0b7c1f52-3c1e-4c58-9a51-5a3f0f6f2c11', name: 'workProfile', userId: 'user_a', kind: 'browser' };
const OTHER_BROWSER = { environmentId: 'env_web2', installId: '7de0a3c4-8a0e-4b7f-8a43-2f1f4a1f9d22', name: 'homeProfile', userId: 'user_a', kind: 'browser' };

const AMBIGUOUS = /Could not verify a unique connector/;
const NOT_CHECKED = /connector check could not be completed/;

/** The subset of Mongo matching these lookups use. */
function matches(doc: any, query: any): boolean {
  return Object.entries(query).every(([key, want]: [string, any]) => {
    if (key === '$or') return want.some((q: any) => matches(doc, q));
    if (want && typeof want === 'object') {
      if ('$exists' in want) return (key in doc) === want.$exists;
      if ('$regex' in want) return typeof doc[key] === 'string' && new RegExp(want.$regex, want.$options).test(doc[key]);
      throw new Error(`unsupported query operator: ${JSON.stringify(want)}`);
    }
    return doc[key] === want;
  });
}

describe.skipIf(!built && !process.env.CI)('connector binding (dist, real mongoose)', () => {
  let mongoose: any;
  let registry: any;
  let pinnedInstall: (args: any) => string | undefined;
  let setRedis: (client: any) => void;
  let originalDb: any;
  let docs: any[];
  let queryError: Error | null;
  let warn: ReturnType<typeof vi.spyOn>;

  const db = {
    collection: () => ({
      findOne: async (q: any) => {
        if (queryError) throw queryError;
        return docs.find((d) => matches(d, q)) ?? null;
      },
      find: (q: any) => {
        const toArray = async () => {
          if (queryError) throw queryError;
          return docs.filter((d) => matches(d, q));
        };
        return { toArray, limit: () => ({ toArray }) };
      },
    }),
  };

  const ctx = (selector = '*'): any => ({
    publisher: { user: 'user_a', authToken: 'token' },
    runId: null,
    nodeId: 'n',
    toolId: 't',
    abortSignal: null,
    state: {
      userId: 'user_a',
      authToken: 'token',
      capabilityProfile: {
        name: 'p',
        capabilities: [
          { resource: 'computer', actions: ['read', 'control'], selector },
          { resource: 'browser', actions: ['read', 'control', 'execute'], selector },
          { resource: 'exec', actions: ['execute'], selector },
        ],
      },
    },
  });

  /** Call through the registry; report the install the handler was pinned to. */
  async function call(name: string, args: any, context = ctx()) {
    const handler = vi.spyOn(registry.get(name), 'handler').mockResolvedValue({ content: [{ type: 'text', text: 'ran' }] });
    try {
      const result = await registry.callTool(name, args, context);
      const received = handler.mock.calls[0]?.[0];
      return { text: result.content[0].text as string, isError: result.isError === true, install: received && pinnedInstall(received) };
    } finally {
      handler.mockRestore();
    }
  }

  const bindingWarnings = () => warn.mock.calls.filter((c: any[]) => String(c[0]).includes('connector binding failed'));

  beforeAll(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mongoose = nodeRequire('mongoose');
    registry = nodeRequire(dist('tools/native-registry.js')).getNativeRegistry();
    pinnedInstall = nodeRequire(dist('tools/native/_environment-target.js')).pinnedInstall;
    setRedis = nodeRequire(dist('permissions/exec-guard.js')).__setRedisForTest;
    originalDb = mongoose.connection.db;
  });

  beforeEach(() => {
    docs = [DESKTOP, OTHER_DESKTOP, BROWSER, OTHER_BROWSER];
    queryError = null;
    mongoose.connection.db = db;
    setRedis({ get: async () => null, incr: async () => 1, expire: async () => 1 });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  afterAll(() => {
    if (mongoose) mongoose.connection.db = originalDb;
    setRedis?.(undefined);
    vi.restoreAllMocks();
  });

  test('every desktop and browser action tool reaches its handler, pinned to the requested connector', async () => {
    const names: string[] = registry.listTools().map((t: any) => t.name)
      .filter((n: string) => /^(desktop_|browser_|alert_desktop$)/.test(n) && registry.get(n).bindTarget);
    expect(names).toEqual(expect.arrayContaining(['desktop_click', 'desktop_exec', 'alert_desktop', 'browser_click', 'browser_evaluate']));

    const outcomes: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const name of names) {
      const target = name.startsWith('browser_') ? BROWSER : DESKTOP;
      outcomes[name] = await call(name, { environmentId: target.environmentId });
      expected[name] = { text: 'ran', isError: false, install: target.installId };
    }
    expect(outcomes).toEqual(expected);
  });

  test('a desktop is found by name, exactly under a scoped grant and by part of it under "*"', async () => {
    expect((await call('desktop_click', { machine: 'alphaWorkstation' }, ctx('alphaWorkstation'))).install).toBe(DESKTOP.installId);
    expect((await call('desktop_click', { machine: 'alphaW' })).install).toBe(DESKTOP.installId);
  });

  test('a browser is found by name, and by default when it is the only one', async () => {
    expect((await call('browser_click', { browser: 'workProfile' })).install).toBe(BROWSER.installId);
    docs = [DESKTOP, BROWSER];
    expect((await call('browser_click', {})).install).toBe(BROWSER.installId);
  });

  test.each([
    ['desktop_click', { machine: 'alpha', text: 'typed-secret' }, /matches multiple desktop environments/],
    ['browser_click', { text: 'typed-secret' }, /Multiple browser environments exist/],
    ['desktop_click', { environmentId: 'env_missing', text: 'typed-secret' }, /Environment not found/],
  ])('%s %j: the target is at fault, and only the server log says why', async (name, args, reason) => {
    const { text, isError, install } = await call(name, args);
    expect(isError).toBe(true);
    expect(install).toBeUndefined();
    expect(text).toMatch(AMBIGUOUS);
    expect(text).not.toMatch(/alphaWorkstation|alphaSystem|workProfile|homeProfile|env_/);

    expect(bindingWarnings()).toHaveLength(1);
    const logged = bindingWarnings()[0].map(String).join(' ');
    expect(logged).toContain(`tool=${name}`);
    expect(logged).toMatch(reason);
    expect(logged).not.toContain('typed-secret');
  });

  test.each([
    ['desktop_click', { environmentId: 'env_desk' }, '*'],
    ['desktop_click', { machine: 'alphaWorkstation' }, '*'],
    ['desktop_click', { machine: 'alphaWorkstation' }, 'alphaWorkstation'],
    ['alert_desktop', { environmentId: 'env_desk' }, '*'],
    ['browser_click', { environmentId: 'env_web' }, '*'],
    ['browser_click', { browser: 'workProfile' }, 'workProfile'],
    ['browser_click', {}, '*'],
  ])('%s %j (grant %s): a check that could not be made is not blamed on the target', async (name, args, selector) => {
    mongoose.connection.db = undefined;
    const disconnected = await call(name, args, ctx(selector));
    mongoose.connection.db = db;
    queryError = new Error('connect ECONNREFUSED db-host:27017');
    const failing = await call(name, args, ctx(selector));

    for (const { text, isError, install } of [disconnected, failing]) {
      expect(isError).toBe(true);
      expect(install).toBeUndefined();
      expect(text).toMatch(NOT_CHECKED);
      expect(text).not.toMatch(AMBIGUOUS);
      expect(text).not.toMatch(/ECONNREFUSED|db-host|alphaWorkstation|workProfile|env_/);
    }
    const logged = bindingWarnings().map((c: any[]) => c.map(String).join(' '));
    expect(logged).toHaveLength(2);
    expect(logged[0]).toMatch(/no database connection/);
    expect(logged[1]).toMatch(/ECONNREFUSED/);
  });
});
