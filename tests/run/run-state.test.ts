/**
 * What a graph writes into its state is its own business: the engine goes by
 * what the run was started with. Real `run()`, compiler, nodes and tools; only
 * the hub, Redis and the model are stand-ins (`_real-run.ts`).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIST, graph, loadEngine, memoryRedis, set, tool, type Step } from './_real-run';

const subgraph = (graphId: string, extra: object = {}): Step => ({ type: 'graph', config: { graphId, outputField: 'data.sub', ...extra } });

describe.skipIf(!existsSync(DIST) && !process.env.CI)('state written by a graph', () => {
  let engine: ReturnType<typeof loadEngine>;
  let requests: Array<{ url: string; headers: Headers }>;
  beforeAll(() => { engine = loadEngine(); });
  beforeEach(() => {
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    vi.stubEnv('INTERNAL_SERVICE_KEY', 'service-key');
    vi.stubEnv('WEBAPP_URL', 'http://hub.test');
    requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: RequestInit = {}) => {
      requests.push({ url: String(url), headers: new Headers(init.headers) });
      return Response.json({ ok: true, exists: true, value: 1, status: 'ready', environmentId: 'vd_1', name: 'Guest', expiresAt: '2026-12-01T00:00:00.000Z' });
    }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  /** Hands every context a `look` step gets to the test. */
  function watch() {
    const seen: any[] = [];
    engine.probe('look', (context) => { seen.push({ ...context, state: { ...context.state, data: structuredClone(context.state.data) } }); });
    return seen;
  }

  describe('the capability profile of a subgraph', () => {
    const rights = (selector: string) => ({ name: selector, capabilities: [{ resource: 'state', actions: ['read'], selector }] });
    const read = tool('get_global_state', { namespace: 'other', key: 'k' });
    const reads = () => requests.filter((r) => r.url.includes('/namespaces/other')).length;
    const jailed = (steps: Step[][], ...more: any[]) => engine.run([graph('top', [[subgraph('jailed')]]), graph('jailed', steps, { capabilities: rights('mine') }), ...more]);

    it.each<[string, Step[][]]>([
      ['a step before it', [[set('data._capabilityScope', null)], [read]]],
      ['a step of the same node', [[set('data._capabilityScope', null), read]]],
      ['a step before a nested graph', [[set('data._capabilityScope', null), subgraph('inner')]]],
    ])('holds whatever is written by %s', async (_name, steps) => {
      await jailed(steps, graph('inner', [[read]]));
      expect(reads()).toBe(0);
    });

    it('is not the one of another run', async () => {
      let scope: unknown;
      let finish = () => {};
      const entered = new Promise<void>((go) => engine.probe('hold', async ({ state }) => {
        scope = state.data._capabilityScope;
        go();
        await new Promise<void>((done) => { finish = done; });
      }));
      const wide = engine.run([graph('top', [[subgraph('wide')]]), graph('wide', [[tool('hold')], [read]], { capabilities: rights('*') })]);
      await entered;
      expect(scope).toMatch(/^subgraph_wide_/);
      await jailed([[set('data._capabilityScope', scope), read]]);
      expect(reads()).toBe(0);
      finish();
      await wide;
      expect(reads()).toBe(1); // the wide one keeps its own
    });

    it('ends with the subgraph', async () => {
      await engine.run([graph('top', [[subgraph('jailed')], [read]]), graph('jailed', [[set('data.x', 1)]], { capabilities: rights('mine') })]);
      expect(reads()).toBe(1);
    });
  });
});
