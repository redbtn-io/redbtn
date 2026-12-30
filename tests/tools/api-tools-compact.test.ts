/**
 * Tests for Step 3: model-only compact defaults (full on request) for the 9
 * platform/API tools, verifying that fixed graph/automation steps — even when
 * `untrustedCaller: true` (templated args / model-driven subgraph) — receive
 * the exact un-compacted response.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';
import { isModelCaller } from '../../src/lib/tools/caller-trust';

import listStreamSessionsTool from '../../src/lib/tools/native/list-stream-sessions';
import getStreamSessionTool from '../../src/lib/tools/native/get-stream-session';
import listDocumentsTool from '../../src/lib/tools/native/list-documents';
import listLibrariesTool from '../../src/lib/tools/native/list-libraries';
import listAutomationsTool from '../../src/lib/tools/native/list-automations';
import listGraphsTool from '../../src/lib/tools/native/list-graphs';
import getGraphTool from '../../src/lib/tools/native/get-graph';
import getRunTool from '../../src/lib/tools/native/get-run';
import getRunLogsTool from '../../src/lib/tools/native/get-run-logs';

function ctx(overrides: Partial<NativeToolContext> = {}): NativeToolContext {
  return {
    publisher: null,
    state: { userId: 'u-1' },
    runId: 'run-1',
    nodeId: 'n-1',
    toolId: 't-1',
    abortSignal: null,
    ...overrides,
  };
}

const MODEL_CTX = () => ctx({ caller: 'model', untrustedCaller: true });
const VOICE_CTX = () => ctx({ untrustedCaller: true }); // external model caller without explicit `caller`
const STEP_CTX = () => ctx({ caller: 'step', untrustedCaller: false });
// Fixed graph step running inside a model-invoked sub-graph or with templated params
const TAINTED_STEP_CTX = () => ctx({ caller: 'step', untrustedCaller: true });

describe('isModelCaller — caller discrimination', () => {
  test('distinguishes model callers from fixed graph steps even when step is untrustedCaller', () => {
    expect(isModelCaller(MODEL_CTX())).toBe(true);
    expect(isModelCaller(VOICE_CTX())).toBe(true);
    expect(isModelCaller(STEP_CTX())).toBe(false);
    expect(isModelCaller(TAINTED_STEP_CTX())).toBe(false);
    expect(isModelCaller(ctx())).toBe(false);
  });
});

describe('Step 3 — 9 platform/API tools compact for models, full for fixed steps & full:true', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    process.env.WEBAPP_URL = 'http://hub.test';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test('list_stream_sessions: compact for model, full for step & full:true', async () => {
    const rawSessions = Array.from({ length: 30 }, (_, i) => ({
      sessionId: `sess-${i}`,
      streamId: 'stream-1',
      status: i === 0 ? 'error' : 'ended',
      startedAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
      endedAt: `2026-12-01T01:${String(i).padStart(2, '0')}:00.000Z`,
      error: i === 0 ? 'provider disconnected' : undefined,
      runIds: ['r1', 'r2'],
      logs: Array.from({ length: 20 }, (_, j) => ({ level: 'info', message: `log line ${j} `.repeat(10) })),
      metadata: { huge: 'x'.repeat(500) },
    }));
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ sessions: rawSessions }), { status: 200 })) as unknown as typeof fetch;

    const modelRes = JSON.parse((await listStreamSessionsTool.handler({ streamId: 'stream-1' }, MODEL_CTX())).content[0].text);
    const fullOptRes = JSON.parse((await listStreamSessionsTool.handler({ streamId: 'stream-1', full: true }, MODEL_CTX())).content[0].text);
    const stepRes = JSON.parse((await listStreamSessionsTool.handler({ streamId: 'stream-1' }, TAINTED_STEP_CTX())).content[0].text);

    expect(modelRes.sessions.length).toBe(20);
    expect(modelRes.truncated).toBe(true);
    expect(modelRes.sessions[0].logs).toBeUndefined();
    expect(modelRes.sessions[0].metadata).toBeUndefined();
    expect(modelRes.sessions[0].runCount).toBe(2);
    expect(modelRes.note).toContain('full: true');
    expect(JSON.stringify(modelRes).length).toBeLessThan(JSON.stringify(stepRes).length / 10);

    // Fixed step (even tainted) and model with full:true get exact raw sessions
    expect(stepRes.sessions.length).toBe(30);
    expect(stepRes.sessions[0].metadata).toEqual({ huge: 'x'.repeat(500) });
    expect(stepRes.note).toBeUndefined();
    expect(fullOptRes).toEqual(stepRes);
  });

  test('get_stream_session: compact omits heavy logs/events/transcript, keeps error & counts', async () => {
    const rawSession = {
      sessionId: 'sess-1',
      streamId: 'stream-1',
      status: 'error',
      startedAt: '2026-12-01T00:00:00.000Z',
      error: 'upstream timeout',
      runIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'],
      logs: [
        ...Array.from({ length: 50 }, (_, i) => ({ level: 'info', message: `info ${i} `.repeat(15) })),
        { level: 'error', message: 'fatal websocket close 1006' },
      ],
      events: Array.from({ length: 100 }, (_, i) => ({ type: 'chunk', payload: 'data'.repeat(30), i })),
      transcript: Array.from({ length: 40 }, (_, i) => ({ speaker: 'user', text: `utterance ${i} `.repeat(10) })),
      metadata: { bigBlob: 'z'.repeat(1000) },
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ session: rawSession }), { status: 200 })) as unknown as typeof fetch;

    const modelRes = JSON.parse((await getStreamSessionTool.handler({ sessionId: 'sess-1', streamId: 'stream-1' }, MODEL_CTX())).content[0].text);
    const stepRes = JSON.parse((await getStreamSessionTool.handler({ sessionId: 'sess-1', streamId: 'stream-1' }, TAINTED_STEP_CTX())).content[0].text);

    expect(modelRes.session.status).toBe('error');
    expect(modelRes.session.error).toBe('upstream timeout');
    expect(modelRes.session.eventCount).toBe(100);
    expect(modelRes.session.transcriptCount).toBe(40);
    expect(modelRes.session.logCount).toBe(51);
    expect(modelRes.session.recentErrorLogs?.[0]?.message).toContain('fatal websocket close');
    expect(modelRes.omittedFields).toEqual(expect.arrayContaining(['logs', 'events', 'transcript', 'metadata']));
    expect(JSON.stringify(modelRes).length).toBeLessThan(JSON.stringify(stepRes).length / 10);

    expect(stepRes.session.events.length).toBe(100);
    expect(stepRes.note).toBeUndefined();
  });

  test('list_documents: compact caps limit=20 & filename length; step gets full', async () => {
    const rawDocs = Array.from({ length: 20 }, (_, i) => ({
      documentId: `doc-${i}`,
      source: `https://example.com/very/long/path/${'segment/'.repeat(30)}doc-${i}.pdf`,
      chunkCount: 12,
      createdAt: '2026-12-01T00:00:00.000Z',
    }));
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ documents: rawDocs, pagination: { total: 80 } }), { status: 200 });
    }) as unknown as typeof fetch;

    const modelRes = JSON.parse((await listDocumentsTool.handler({ libraryId: 'lib-1' }, MODEL_CTX())).content[0].text);
    const stepRes = JSON.parse((await listDocumentsTool.handler({ libraryId: 'lib-1' }, TAINTED_STEP_CTX())).content[0].text);

    expect(urls[0]).toContain('limit=20');
    expect(urls[1]).toContain('limit=50');
    expect(modelRes.documents[0].createdAt).toBeUndefined();
    expect(modelRes.documents[0].filename.length).toBeLessThanOrEqual(120);
    expect(modelRes.truncated).toBe(true);
    expect(modelRes.nextOffset).toBe(20);
    expect(stepRes.documents[0].createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(stepRes.note).toBeUndefined();
  });

  test('list_libraries, list_automations, list_graphs: compact for model, full for step', async () => {
    const longDesc = 'Detailed multi-paragraph documentation '.repeat(15);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/libraries')) {
        return new Response(JSON.stringify({
          libraries: Array.from({ length: 40 }, (_, i) => ({
            libraryId: `lib-${i}`, name: `Lib ${i}`, description: longDesc, documentCount: i,
          })),
        }), { status: 200 });
      }
      if (u.includes('/automations')) {
        return new Response(JSON.stringify({
          automations: Array.from({ length: 30 }, (_, i) => ({
            automationId: `auto-${i}`, name: `Auto ${i}`, description: longDesc,
            graphId: 'g-1', isEnabled: true, status: 'active',
            triggers: [{ type: 'schedule', config: { cron: '*/5 * * * *', extra: 'x'.repeat(200) } }],
            stats: { totalRuns: 100, successes: 99 },
          })),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        graphs: Array.from({ length: 40 }, (_, i) => ({
          graphId: `g-${i}`, name: `Graph ${i}`, description: longDesc, isOwned: true, isSystem: false,
        })),
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const libM = JSON.parse((await listLibrariesTool.handler({}, MODEL_CTX())).content[0].text);
    const libS = JSON.parse((await listLibrariesTool.handler({}, TAINTED_STEP_CTX())).content[0].text);
    expect(libM.libraries.length).toBe(25);
    expect(libM.libraries[0].description.length).toBeLessThanOrEqual(80);
    expect(libS.libraries.length).toBe(40);
    expect(libS.libraries[0].description.length).toBeGreaterThan(200);

    const autoM = JSON.parse((await listAutomationsTool.handler({}, MODEL_CTX())).content[0].text);
    const autoS = JSON.parse((await listAutomationsTool.handler({}, TAINTED_STEP_CTX())).content[0].text);
    expect(autoM.automations.length).toBe(20);
    expect(autoM.automations[0].triggers).toBeUndefined();
    expect(autoM.automations[0].stats).toBeUndefined();
    expect(autoS.automations.length).toBe(30);
    expect(autoS.automations[0].triggers.length).toBe(1);

    const graphM = JSON.parse((await listGraphsTool.handler({}, MODEL_CTX())).content[0].text);
    const graphS = JSON.parse((await listGraphsTool.handler({}, TAINTED_STEP_CTX())).content[0].text);
    expect(graphM.graphs.length).toBe(25);
    expect(graphM.graphs[0].description.length).toBeLessThanOrEqual(80);
    expect(graphS.graphs.length).toBe(40);
  });

  test('get_graph, get_run, get_run_logs: compact for model, full for step & full:true', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/graphs/')) {
        return new Response(JSON.stringify({
          graph: {
            graphId: 'g-big',
            name: 'Big Graph',
            description: 'Workflow',
            inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
            nodes: Array.from({ length: 12 }, (_, i) => ({
              id: `n${i}`, name: `Node ${i}`, type: 'universal',
              position: { x: i * 100, y: 200 },
              config: { steps: [{ type: 'neuron', systemPrompt: 'P'.repeat(1500) }] },
            })),
            edges: Array.from({ length: 11 }, (_, i) => ({
              id: `e${i}`, source: `n${i}`, target: `n${i + 1}`, style: { stroke: '#fff' },
            })),
          },
        }), { status: 200 });
      }
      if (u.endsWith('/logs')) {
        return new Response(JSON.stringify({
          logs: Array.from({ length: 120 }, (_, i) => ({
            timestamp: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`,
            level: i === 100 ? 'error' : 'info',
            message: i === 100 ? 'Database connection refused' : `Step ${i} ok`,
            nodeId: `n${i % 5}`,
            metadata: { dump: 'm'.repeat(300) },
          })),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        runId: 'run-big',
        graphId: 'g-big',
        status: 'failed',
        error: 'Node n4 crashed: OOM',
        input: { prompt: 'x'.repeat(2000), _secrets: { KEY: 'secret-val' } },
        output: { content: 'y'.repeat(3000), data: { huge: 'z'.repeat(3000) } },
        tools: Array.from({ length: 20 }, (_, i) => ({ toolName: `t${i}`, status: 'ok', result: 'r'.repeat(500) })),
        messages: Array.from({ length: 30 }, (_, i) => ({ role: 'assistant', content: 'c'.repeat(500), i })),
      }), { status: 200 });
    }) as unknown as typeof fetch;

    // get_graph
    const gM = JSON.parse((await getGraphTool.handler({ graphId: 'g-big' }, MODEL_CTX())).content[0].text);
    const gS = JSON.parse((await getGraphTool.handler({ graphId: 'g-big' }, TAINTED_STEP_CTX())).content[0].text);
    expect(gM.graph.nodeCount).toBe(12);
    expect(gM.graph.inputSchema).toBeDefined();
    expect(gM.graph.nodes[0].config).toBeUndefined();
    expect(gM.graph.edges[0]).toBe('n0->n1');
    expect(JSON.stringify(gM).length).toBeLessThan(JSON.stringify(gS).length / 10);
    expect(gS.graph.nodes[0].config.steps[0].systemPrompt.length).toBe(1500);

    // get_run
    const rM = JSON.parse((await getRunTool.handler({ runId: 'run-big' }, MODEL_CTX())).content[0].text);
    const rS = JSON.parse((await getRunTool.handler({ runId: 'run-big' }, TAINTED_STEP_CTX())).content[0].text);
    expect(rM.run.status).toBe('failed');
    expect(rM.run.error).toContain('OOM');
    expect(rM.run.toolCallCount).toBe(20);
    expect(rM.run.recentTools.length).toBe(5);
    expect(JSON.stringify(rM)).not.toContain('secret-val');
    expect(JSON.stringify(rM).length).toBeLessThan(JSON.stringify(rS).length / 10);
    expect(rS.run.messages.length).toBe(30);

    // get_run_logs
    const lM = JSON.parse((await getRunLogsTool.handler({ runId: 'run-big' }, MODEL_CTX())).content[0].text);
    const lS = JSON.parse((await getRunLogsTool.handler({ runId: 'run-big' }, TAINTED_STEP_CTX())).content[0].text);
    const lFull = JSON.parse((await getRunLogsTool.handler({ runId: 'run-big', full: true }, MODEL_CTX())).content[0].text);
    expect(lM.count).toBe(40);
    expect(lM.hasMore).toBe(true);
    expect(lM.nextOffset).toBe(40);
    expect(lM.errorCount).toBe(1);
    expect(lM.logs[0].metadata).toBeUndefined();
    expect(JSON.stringify(lM).length).toBeLessThan(JSON.stringify(lS).length / 8);
    expect(lS.count).toBe(120);
    expect(lS.logs[0].metadata).toEqual({ dump: 'm'.repeat(300) });
    expect(lFull).toEqual(lS);
  });
});
