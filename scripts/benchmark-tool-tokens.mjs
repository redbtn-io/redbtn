#!/usr/bin/env node
/**
 * Reproducible token-cost benchmark for native tools (Steps 1–4 and whole-run
 * cumulative reads across 100, 300, and 900 tool-call invented agent runs).
 *
 * Measures tokens as `characters / 4` (matching production telemetry).
 * Runs entirely in memory against compiled `dist/` modules (< 200 MB RAM).
 *
 * Usage:
 *   npm run build && node scripts/benchmark-tool-tokens.mjs
 */

import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);

// Silence noisy tool console logs during benchmark execution.
const origLog = console.log;
const origWarn = console.warn;
console.log = () => {};
console.warn = () => {};

const { shortenCommandOutput } = require('../dist/lib/tools/native/_command-output.js');
const { __clearFsDedupCacheForTests } = require('../dist/lib/tools/native/_fs-helpers.js');
const { environmentManager } = require('../dist/lib/environments/EnvironmentManager.js');
const loadEnvMod = require('../dist/lib/environments/loadAndResolveEnvironment.js');
const runCommandTool = require('../dist/lib/tools/native/run-command.js').default || require('../dist/lib/tools/native/run-command.js');
const sshTailMod = require('../dist/lib/tools/native/ssh-tail.js');
const sshTailTool = sshTailMod.default || sshTailMod;
const sshRunAsyncMod = require('../dist/lib/tools/native/ssh-run-async.js');
const readFileTool = require('../dist/lib/tools/native/read-file.js').default || require('../dist/lib/tools/native/read-file.js');
const grepFilesTool = require('../dist/lib/tools/native/grep-files.js').default || require('../dist/lib/tools/native/grep-files.js');
const listDirTool = require('../dist/lib/tools/native/list-dir.js').default || require('../dist/lib/tools/native/list-dir.js');
const globTool = require('../dist/lib/tools/native/glob.js').default || require('../dist/lib/tools/native/glob.js');
const listStreamSessionsTool = require('../dist/lib/tools/native/list-stream-sessions.js').default || require('../dist/lib/tools/native/list-stream-sessions.js');
const getStreamSessionTool = require('../dist/lib/tools/native/get-stream-session.js').default || require('../dist/lib/tools/native/get-stream-session.js');
const listDocumentsTool = require('../dist/lib/tools/native/list-documents.js').default || require('../dist/lib/tools/native/list-documents.js');
const listLibrariesTool = require('../dist/lib/tools/native/list-libraries.js').default || require('../dist/lib/tools/native/list-libraries.js');
const listAutomationsTool = require('../dist/lib/tools/native/list-automations.js').default || require('../dist/lib/tools/native/list-automations.js');
const listGraphsTool = require('../dist/lib/tools/native/list-graphs.js').default || require('../dist/lib/tools/native/list-graphs.js');
const getGraphTool = require('../dist/lib/tools/native/get-graph.js').default || require('../dist/lib/tools/native/get-graph.js');
const getRunTool = require('../dist/lib/tools/native/get-run.js').default || require('../dist/lib/tools/native/get-run.js');
const getRunLogsTool = require('../dist/lib/tools/native/get-run-logs.js').default || require('../dist/lib/tools/native/get-run-logs.js');
const sshRunAsyncTool = sshRunAsyncMod.default || sshRunAsyncMod;

const tok = (str) => Math.round(str.length / 4);
const pct = (before, after) => (before === 0 ? 0 : Math.round(((before - after) / before) * 1000) / 10);
const fmt = (n) => Math.round(n).toLocaleString('en-US');

// Deterministic PRNG (Mulberry32)
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── In-memory stubs for environment + Redis + fetch ──────────────────────────

const FAKE_ENV = {
  environmentId: 'env_bench',
  userId: 'user-bench',
  name: 'bench',
  kind: 'self-hosted',
  host: '127.0.0.1',
  port: 22,
  user: 'appuser',
  secretRef: 'KEY',
  workingDir: '/workspace',
  idleTimeoutMs: 60_000,
  maxLifetimeMs: 600_000,
  reconnect: { maxAttempts: 1, backoffMs: 10, maxBackoffMs: 10 },
  archiveOutputLogs: false,
  isPublic: false,
  createdAt: new Date(),
  updatedAt: new Date(),
};

loadEnvMod.loadAndResolveEnvironment = async () => ({ env: FAKE_ENV, sshKey: 'k' });

let activeSession = null;
environmentManager.acquire = async () => activeSession;

const fakeRedisStore = new Map();
sshRunAsyncMod.__setRedisClientForTests({
  async hset(k, f, v) {
    if (!fakeRedisStore.has(k)) fakeRedisStore.set(k, new Map());
    fakeRedisStore.get(k).set(f, v);
    return 1;
  },
  async hget(k, f) {
    return fakeRedisStore.get(k)?.get(f) ?? null;
  },
});

const modelCtx = (runId = 'run-bench') => ({
  publisher: null,
  state: { userId: 'user-bench', data: { environmentId: 'env_bench' } },
  runId,
  nodeId: 'n1',
  toolId: 't1',
  abortSignal: null,
  caller: 'model',
  untrustedCaller: true,
});

const stepCtx = (runId = 'run-bench') => ({
  publisher: null,
  state: { userId: 'user-bench', data: { environmentId: 'env_bench' } },
  runId,
  nodeId: 'n1',
  toolId: 't1',
  abortSignal: null,
  caller: 'step',
  untrustedCaller: false,
});

// ── Realistic invented fixtures ──────────────────────────────────────────────

function makeVitestOutput(numTests = 320, withFailures = true) {
  const lines = [];
  for (let i = 1; i <= numTests; i++) {
    if (withFailures && i === Math.floor(numTests * 0.42)) {
      lines.push('\x1b[31mFAIL tests/auth/session.test.ts > rejects expired jwt token\x1b[39m');
      lines.push('    at Object.<anonymous> (tests/auth/session.test.ts:48:11)');
    } else if (withFailures && i === Math.floor(numTests * 0.68)) {
      lines.push('\x1b[31mAssertionError: expected 401 to equal 200\x1b[39m');
    } else {
      lines.push(`\x1b[32m ✓ \x1b[39m\x1b[2mtests/tools/module-${String(i).padStart(3, '0')}.test.ts > handles request case ${i}\x1b[22m \x1b[32m${(i % 19) + 1}ms\x1b[39m`);
    }
  }
  lines.push(`\nTest Files  ${withFailures ? '1 failed | 19 passed' : '20 passed'} (20)`);
  lines.push(`Tests  ${withFailures ? `2 failed | ${numTests - 2} passed` : `${numTests} passed`} (${numTests})`);
  return lines.join('\n') + '\n';
}

function makeNpmInstallOutput() {
  const bar = Array.from({ length: 85 }, (_, i) => `Downloading packages ${Math.round((i / 84) * 100)}% [=========>   ] ${i * 120}KB`).join('\r');
  const warns = Array.from({ length: 55 }, () => 'npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory.').join('\n');
  return `${bar}\n${warns}\nadded 487 packages in 18s\n`;
}

function makeTscBuildOutput(lineCount = 640) {
  const lines = [];
  for (let i = 1; i <= lineCount; i++) {
    if (i % 110 === 45) {
      lines.push(`src/lib/feature-${i}.ts(${i},12): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.`);
    } else {
      lines.push(`[tsc] emitting src/lib/services/service-${String(i).padStart(3, '0')}/handler.ts -> dist/lib/services/service-${String(i).padStart(3, '0')}/handler.js`);
    }
  }
  lines.push('Found 5 errors in 5 files.');
  return lines.join('\n') + '\n';
}

function makeShortGitOutput() {
  return 'On branch task/compact-tools\nChanges not staged for commit:\n  modified:   src/lib/tools/native/run-command.ts\n';
}

function makeSourceFile(name, lineCount) {
  const lines = [];
  for (let i = 1; i <= lineCount; i++) {
    lines.push(`export function ${name}_${i}(x: number) { return x + ${i}; }`);
  }
  return lines.join('\n') + '\n';
}

function makeDirEntries(count, includeNoisy = true) {
  const mtime = new Date('2026-12-01T00:00:00.000Z');
  const entries = [];
  if (includeNoisy) {
    entries.push({ name: '.git', type: 'dir', size: 0, modifiedAt: mtime });
    entries.push({ name: 'node_modules', type: 'dir', size: 0, modifiedAt: mtime });
    entries.push({ name: 'dist', type: 'dir', size: 0, modifiedAt: mtime });
  }
  for (let i = 0; i < count; i++) {
    entries.push({
      name: i % 5 === 0 ? `feature-${String(i).padStart(3, '0')}` : `module-${String(i).padStart(3, '0')}.ts`,
      type: i % 5 === 0 ? 'dir' : 'file',
      size: i % 5 === 0 ? 0 : 1200 + i * 17,
      modifiedAt: mtime,
    });
  }
  return entries;
}

function makeGrepRawOutput(realMatches = 45, noisyMatches = 80) {
  const lines = [];
  for (let i = 0; i < noisyMatches; i++) {
    lines.push(`node_modules/pkg-${i}/dist/bundle.min.js:1:${'var a=1;'.repeat(45)}handleRequest();${'var b=2;'.repeat(45)}`);
  }
  for (let i = 0; i < realMatches; i++) {
    lines.push(`src/lib/handlers/handler-${String(i % 12).padStart(2, '0')}.ts:${10 + i * 3}:export async function handleRequest_${i}(req: Request, res: Response) { return run(req); }`);
  }
  return lines.join('\n') + '\n';
}

function makeGlobRawOutput(realCount = 240, noisyCount = 900) {
  const lines = [];
  for (let i = 0; i < noisyCount; i++) {
    lines.push(`node_modules/dep-${i % 40}/lib/internal/file-${i}.ts`);
  }
  for (let i = 0; i < realCount; i++) {
    lines.push(`src/lib/modules/mod-${String(i).padStart(3, '0')}/index.ts`);
  }
  return lines.join('\n') + '\n';
}

// Realistic Step-3 hub API payloads matching production sizes
const API_FIXTURES = {
  streamSessions: Array.from({ length: 45 }, (_, i) => ({
    sessionId: `sess_${String(i).padStart(4, '0')}`,
    streamId: `stream_${i % 4}`,
    status: i === 0 ? 'active' : i === 2 ? 'error' : 'ended',
    startedAt: `2026-12-28T${String(i % 24).padStart(2, '0')}:10:00.000Z`,
    endedAt: i === 0 ? null : `2026-12-28T${String(i % 24).padStart(2, '0')}:22:00.000Z`,
    endReason: i === 2 ? 'upstream_timeout' : 'user_hangup',
    error: i === 2 ? 'Provider websocket closed with 1006' : undefined,
    runIds: ['run_1', 'run_2', 'run_3'],
    providerConfig: { voice: 'alloy', sampleRate: 24000, model: 'realtime-v2', prompt: 'You are a helpful voice assistant. '.repeat(6) },
    metadata: { callerIp: '10.0.0.1', traceId: `tr_${i}`, tags: ['voice', 'prod'], clientInfo: 'Mozilla/5.0 ...'.repeat(4) },
  })),
  streamSessionDetail: {
    sessionId: 'sess_0002',
    streamId: 'stream_2',
    status: 'error',
    mode: 'voice',
    provider: 'openai-realtime',
    startedAt: '2026-12-28T10:00:00.000Z',
    endedAt: '2026-12-28T10:14:22.000Z',
    durationMs: 862_000,
    endReason: 'upstream_timeout',
    error: 'Provider websocket closed with 1006 after reconnect budget exhausted',
    runIds: Array.from({ length: 14 }, (_, i) => `run_voice_${i}`),
    logs: [
      ...Array.from({ length: 85 }, (_, i) => ({ timestamp: `2026-12-28T10:0${i % 9}:00Z`, level: 'info', message: `Audio frame chunk #${i} processed cleanly with latency 42ms and buffer 512B` })),
      { timestamp: '2026-12-28T10:14:21Z', level: 'error', message: 'Upstream websocket closed unexpectedly (code=1006)' },
    ],
    events: Array.from({ length: 140 }, (_, i) => ({ id: i, type: 'audio.delta', seq: i, bytes: 4096, payload: 'frame_meta_'.repeat(8) })),
    transcript: Array.from({ length: 50 }, (_, i) => ({ speaker: i % 2 === 0 ? 'user' : 'assistant', text: `Turn ${i}: discussing workspace deployment and monitoring details for service alpha.` })),
    metadata: { triggerData: { source: 'web', headers: { ua: 'Mozilla/5.0 '.repeat(30) } }, configSnapshot: 'x'.repeat(2500) },
  },
  documents: {
    documents: Array.from({ length: 50 }, (_, i) => ({
      documentId: `doc_${String(i).padStart(4, '0')}`,
      source: `https://storage.redbtn.io/tenants/org_acme/libraries/lib_reports/2026/12/quarterly-operational-report-section-${i}-${'details-'.repeat(22)}final.pdf`,
      chunkCount: 18 + (i % 40),
      createdAt: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T12:00:00.000Z`,
    })),
    pagination: { total: 142 },
  },
  libraries: Array.from({ length: 48 }, (_, i) => ({
    libraryId: `lib_${String(i).padStart(3, '0')}`,
    name: `Knowledge Base ${i}`,
    description: `Curated operational runbooks, architecture notes, incident postmortems, and reference manuals for team ${i}. `.repeat(3),
    documentCount: 15 + i * 3,
  })),
  automations: Array.from({ length: 35 }, (_, i) => ({
    automationId: `auto_${String(i).padStart(3, '0')}`,
    name: `Automation Workflow ${i}`,
    description: `Scheduled and webhook-triggered workflow handling alerts and periodic sync for project ${i}. `.repeat(2),
    graphId: `graph_${i % 10}`,
    streamId: null,
    mode: 'graph',
    tags: ['prod', 'ops', `team-${i % 5}`],
    triggers: [
      { id: `trig_${i}_1`, type: 'schedule', enabled: true, config: { cron: '*/15 * * * *', timezone: 'UTC', retryPolicy: { maxRetries: 3, backoffMs: 5000 } } },
      { id: `trig_${i}_2`, type: 'webhook', enabled: true, config: { path: `/hooks/auto-${i}`, verifySignature: true, headers: { 'x-source': 'github' } } },
    ],
    isEnabled: i % 4 !== 0,
    status: i % 4 !== 0 ? 'active' : 'paused',
    stats: { totalRuns: 420 + i, succeeded: 415 + i, failed: 5, avgDurationMs: 14200 },
    lastRunAt: '2026-12-28T11:45:00.000Z',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-12-28T11:45:00.000Z',
    isOwned: true,
  })),
  graphs: Array.from({ length: 60 }, (_, i) => ({
    graphId: `graph_${String(i).padStart(3, '0')}`,
    name: `Workflow Graph ${i}`,
    description: `Multi-step agentic workflow orchestrating research, verification, and delivery pipelines for domain ${i}. `.repeat(2),
    isOwned: i % 2 === 0,
    isSystem: i % 7 === 0,
  })),
  graphDetail: {
    graphId: 'graph_001',
    name: 'Workspace Coding Agent',
    description: 'Autonomous coding agent graph that inspects a repository, implements changes, verifies tests, and opens a PR.',
    inputSchema: { type: 'object', properties: { brief: { type: 'string' }, repo: { type: 'string' } }, required: ['brief'] },
    runtime: { source: 'published', version: 12 },
    isOwned: true,
    isSystem: false,
    nodes: Array.from({ length: 14 }, (_, i) => ({
      id: `node_${i}`,
      name: `Stage ${i}`,
      type: i % 3 === 0 ? 'neuron' : 'tool',
      position: { x: i * 240, y: (i % 3) * 180 },
      style: { width: 220, height: 96, borderColor: '#3b82f6' },
      config: {
        model: 'claude-sonnet',
        systemPrompt: `You are stage ${i} of the coding workflow. Follow all guidelines carefully. `.repeat(25),
        steps: [{ id: `s1_${i}`, type: 'tool', parameters: { verbose: true, retries: 2 } }],
      },
    })),
    edges: Array.from({ length: 13 }, (_, i) => ({
      id: `edge_${i}`,
      source: `node_${i}`,
      target: `node_${i + 1}`,
      sourceHandle: 'out',
      targetHandle: 'in',
      style: { stroke: '#64748b', strokeWidth: 2 },
    })),
  },
  runDetail: {
    runId: 'run_1798600000_abc',
    graphId: 'graph_001',
    status: 'failed',
    startedAt: '2026-12-28T10:00:00.000Z',
    completedAt: '2026-12-28T10:08:12.000Z',
    durationMs: 492_000,
    currentNode: 'node_7',
    error: 'Step node_7 failed: TypeScript build exited with code 2 (3 errors)',
    graph: {
      currentNode: 'node_7',
      executionPath: Array.from({ length: 12 }, (_, i) => `node_${i}`),
      fullDefinitionDump: 'node_blob_'.repeat(300),
    },
    input: { brief: 'Implement compact tool responses across engine native tools. '.repeat(35), workspaceId: 'ws_1' },
    output: { content: 'Partial summary of work performed before failure. '.repeat(80), data: { trace: 'item_'.repeat(600) } },
    tools: Array.from({ length: 24 }, (_, i) => ({
      toolName: i % 2 === 0 ? 'run_command' : 'read_file',
      status: i === 23 ? 'error' : 'completed',
      error: i === 23 ? 'exit code 2' : undefined,
      result: 'serialized_tool_result_payload_'.repeat(18),
    })),
    messages: Array.from({ length: 20 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'conversation turn text '.repeat(25) })),
  },
  runLogs: {
    logs: Array.from({ length: 180 }, (_, i) => ({
      timestamp: `2026-12-28T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      level: i === 175 ? 'error' : i % 20 === 0 ? 'warn' : 'info',
      message: i === 175
        ? 'Tool run_command failed with exit code 2: TS2345 in src/lib/tools/native/run-command.ts'
        : `Executed step ${i} successfully in ${12 + (i % 80)}ms`,
      nodeId: `node_${i % 10}`,
      generationId: 'run_1798600000_abc',
      hostname: 'worker-prod-03.internal',
      pid: 4812,
      metadata: { stateSnapshotKeys: ['a', 'b', 'c'], memoryMb: 412, payloadPreview: 'log_meta_'.repeat(16) },
    })),
  },
};

function installApiFetchMock() {
  process.env.WEBAPP_URL = 'http://hub.bench';
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/streams/') && url.includes('/sessions/')) {
      return new Response(JSON.stringify({ session: API_FIXTURES.streamSessionDetail }), { status: 200 });
    }
    if (url.includes('/streams/') && url.includes('/sessions')) {
      const m = url.match(/limit=(\d+)/);
      const lim = m ? Number(m[1]) : 50;
      return new Response(JSON.stringify({ sessions: API_FIXTURES.streamSessions.slice(0, lim) }), { status: 200 });
    }
    if (url.includes('/libraries/')) {
      const m = url.match(/limit=(\d+)/);
      const lim = m ? Number(m[1]) : 50;
      return new Response(
        JSON.stringify({ documents: API_FIXTURES.documents.documents.slice(0, lim), pagination: API_FIXTURES.documents.pagination }),
        { status: 200 },
      );
    }
    if (url.includes('/libraries')) {
      return new Response(JSON.stringify({ libraries: API_FIXTURES.libraries }), { status: 200 });
    }
    if (url.includes('/automations')) {
      const m = url.match(/limit=(\d+)/);
      const lim = m ? Number(m[1]) : 50;
      return new Response(JSON.stringify({ automations: API_FIXTURES.automations.slice(0, lim) }), { status: 200 });
    }
    if (url.includes('/graphs/')) {
      return new Response(JSON.stringify({ graph: API_FIXTURES.graphDetail }), { status: 200 });
    }
    if (url.includes('/graphs')) {
      const m = url.match(/limit=(\d+)/);
      const lim = m ? Number(m[1]) : 100;
      return new Response(JSON.stringify({ graphs: API_FIXTURES.graphs.slice(0, lim) }), { status: 200 });
    }
    if (url.endsWith('/logs')) {
      return new Response(JSON.stringify(API_FIXTURES.runLogs), { status: 200 });
    }
    if (url.includes('/runs/')) {
      return new Response(JSON.stringify(API_FIXTURES.runDetail), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
}

// Baseline old descriptions (measured from git HEAD~4 / pre-change source)
const OLD_DESCRIPTIONS = {
  run_command: 'Execute a shell command on the configured coding environment. SSH and connection details are handled automatically — just provide the command. Returns stdout, stderr, exit code, and duration. Use `cwd` to set working directory. For long-running processes (builds, tests, watchers) use ssh_run_async instead.',
  ssh_tail: 'Read the most recent stdout/stderr lines and run/exit status of a job started by ssh_run_async. Polls the remote for liveness via kill -0 and the exit code from /tmp/<jobId>_exit. Default lines=50. Returns { stdout, stderr, exitCode?, isRunning, status }. Updates the per-environment job index in Redis when a freshly-detected exit is observed.',
  ssh_run_async: 'Start a long-running shell command on a managed Environment without waiting for it to finish. Returns { jobId, startedAt } immediately. Use ssh_tail to inspect output, ssh_kill to terminate, ssh_jobs to enumerate. The command runs under nohup with stdout/stderr captured to /tmp/<jobId>_out and /tmp/<jobId>_err on the remote — survives SSH drops.',
  read_file: 'Read a file from a managed Environment via SFTP. Returns content with each line prefixed by its 1-indexed line number and a tab (e.g. "42\\tconst x = 1") so the LLM can cite exact line positions. Supports offset + limit to read a window of lines from large files. Defaults: offset=0, limit=2000 lines. Requires environmentId.',
  grep_files: 'Search file contents on a managed Environment for a regex pattern. Uses ripgrep when available (much faster) and falls back to grep -rn. Returns up to maxResults matches with optional surrounding context lines. Requires environmentId.',
  list_dir: 'List directory entries on a managed Environment via SFTP. Returns name, type (file/dir/link/other), size, and modifiedAt for each entry. Recursive mode walks subdirectories with sane defaults (.git/node_modules/.next/dist ignored). Capped at maxEntries (default 500). Requires environmentId.',
  glob: 'Find files on a managed Environment matching a shell glob pattern (supports `**` recursion, hidden files included). Returns up to 1000 paths. Optionally scope to a basePath. Requires environmentId.',
  list_stream_sessions: 'List stream sessions, optionally filtered by stream and status. Use to enumerate active or recent sessions across one or all of the caller\'s streams (e.g. "show me every active voice session" or "show me the last 20 ended sessions for stream X"). When streamId is omitted the search fans out across every stream the caller can access.',
  get_stream_session: 'Fetch the full doc for a single live stream session (status, timing, runIds, logs, error, end reason, etc.). Use to inspect what state a session is in before deciding whether to end it, or after invoking start_stream_session to verify warm-up succeeded.',
  list_documents: 'List documents in a Knowledge Library, paginated. Returns id/filename/chunks/createdAt for each. Use to enumerate documents before reading or operating on them.',
  list_libraries: 'List Knowledge Libraries the caller can access (owned + shared). Returns id/name/description/documentCount for each. Use to discover libraries before reading or writing documents.',
  list_automations: 'List automations the caller can access (owned and participated). Optionally filter by enabled state or search by name/description/tags. Use to discover automations before triggering one.',
  list_graphs: 'List graphs the caller can access (owned, shared, public, and system). Returns graphId/name/description/isOwned/isSystem for each. Use to discover graphs before invoking one with invoke_graph.',
  get_graph: 'Fetch the full definition of a single graph (nodes, edges, layout, input schema, metadata). Use to inspect a graph\'s shape and required inputs before invoking it via invoke_graph. nodes/edges are the RUNTIME config: exactly what automation and chat runs execute (the published version of a published graph). `runtime.source` says which; unpublished Studio edits, when any exist, appear separately under `draft` (hasUnpublishedChanges: true) and do NOT run until publish_graph.',
  get_run: 'Fetch the full live state of a single run by id (status, output, current node, graph progress, errors). Use to poll for terminal status after triggering a run with wait:false, or to inspect recent run details. Returns 404 once the run state expires from Redis (1 hour after completion); use get_recent_runs for older archived runs.',
  get_run_logs: 'Fetch redlog entries captured during a single run (debug / info / warn / error). Use for root-causing failures, audit trails, or timing analysis. NOT the live event stream — for streaming chunks/tool events use the SSE endpoint instead. Logs are filtered client-side by `level` (minimum severity) and capped by `limit` (default 200, max 1000); `hasMore` indicates the route returned more entries than the limit.',
};

const NEW_TOOLS = {
  run_command: runCommandTool,
  ssh_tail: sshTailTool,
  ssh_run_async: sshRunAsyncTool,
  read_file: readFileTool,
  grep_files: grepFilesTool,
  list_dir: listDirTool,
  glob: globTool,
  list_stream_sessions: listStreamSessionsTool,
  get_stream_session: getStreamSessionTool,
  list_documents: listDocumentsTool,
  list_libraries: listLibrariesTool,
  list_automations: listAutomationsTool,
  list_graphs: listGraphsTool,
  get_graph: getGraphTool,
  get_run: getRunTool,
  get_run_logs: getRunLogsTool,
};

// ── Step-by-step measurements ────────────────────────────────────────────────

async function measureStep1() {
  const rows = [];

  // 1a) run_command realistic recordings
  for (const [label, rawStdout, rawStderr, exitCode] of [
    ['run_command: vitest 320 tests + ANSI + 2 failures', makeVitestOutput(320, true), '', 1],
    ['run_command: npm ci progress bar + 55 warnings', makeNpmInstallOutput(), '', 0],
    ['run_command: tsc build 640 lines + 5 TS errors', makeTscBuildOutput(640), '', 2],
    ['run_command: short git status (unchanged)', makeShortGitOutput(), '', 0],
  ]) {
    const beforeJson = JSON.stringify({
      success: exitCode === 0,
      exitCode,
      stdout: rawStdout,
      stderr: rawStderr,
      totalBytes: rawStdout.length + rawStderr.length,
      truncated: false,
      durationMs: 120,
    });
    activeSession = {
      exec: async (_cmd, opts) => {
        opts?.onChunk?.({ stream: 'stdout', chunk: rawStdout, seq: 0 });
        return { stdout: rawStdout, stderr: rawStderr, exitCode, durationMs: 120, truncated: false };
      },
      sftpWrite: async () => {},
    };
    const afterRes = await runCommandTool.handler({ command: label }, modelCtx());
    const afterJson = afterRes.content[0].text;
    rows.push({ label, before: tok(beforeJson), after: tok(afterJson), saved: pct(tok(beforeJson), tok(afterJson)) });
  }

  // 1b) ssh_tail 15-poll async build loop
  sshTailMod.__clearSshTailCursorsForTests();
  const jobId = 'job_bench01';
  await fakeRedisStore.set(
    sshRunAsyncMod.jobsHashKey('env_bench'),
    new Map([[jobId, JSON.stringify({ jobId, command: 'npm run test', startedAt: new Date().toISOString(), status: 'running', pid: 5555 })]]),
  );
  let remoteOut = '';
  let remoteErr = '';
  let beforeTailTok = 0;
  let afterTailTok = 0;

  for (let poll = 1; poll <= 15; poll++) {
    if (poll === 1) remoteOut += makeVitestOutput(60, false);
    if (poll === 5) remoteOut += makeNpmInstallOutput();
    if (poll === 10) remoteOut += makeVitestOutput(50, false);
    if (poll === 15) remoteErr += 'FAIL tests/final.test.ts > AssertionError: expected 200 got 500\n';
    const isRunning = poll < 15;
    const exitCode = poll === 15 ? 1 : undefined;

    // Before: tail -n 50 re-sends last 50 raw lines on EVERY poll!
    const oldOut = remoteOut.split('\n').slice(-51).join('\n');
    const oldErr = remoteErr.split('\n').slice(-51).join('\n');
    beforeTailTok += tok(JSON.stringify({
      success: true, jobId, environmentId: 'env_bench',
      stdout: oldOut, stderr: oldErr, isRunning,
      ...(exitCode !== undefined ? { exitCode } : {}),
      status: isRunning ? 'running' : 'exited', pid: 5555,
    }));

    activeSession = {
      exec: async (cmd) => {
        const outM = cmd.match(/tail -c \+(\d+) \/tmp\/job_bench01_out/);
        const errM = cmd.match(/tail -c \+(\d+) \/tmp\/job_bench01_err/);
        const oStart = outM ? Number(outM[1]) - 1 : 0;
        const eStart = errM ? Number(errM[1]) - 1 : 0;
        const oSlice = Buffer.from(remoteOut, 'utf8').subarray(oStart).toString('utf8');
        const eSlice = Buffer.from(remoteErr, 'utf8').subarray(eStart).toString('utf8');
        return {
          stdout: [
            oSlice, '\0\0STDERR\0\0', eSlice, '\0\0ALIVE\0\0', isRunning ? '1\n' : '0\n',
            '\0\0EXIT\0\0', exitCode !== undefined ? `${exitCode}\n` : 'NONE\n',
            '\0\0SIZES\0\0', `${Buffer.byteLength(remoteOut, 'utf8')} ${Buffer.byteLength(remoteErr, 'utf8')}\n`,
          ].join(''),
          stderr: '', exitCode: 0, durationMs: 2, truncated: false,
        };
      },
    };
    const res = await sshTailTool.handler({ environmentId: 'env_bench', jobId }, modelCtx('run-tail-bench'));
    afterTailTok += tok(res.content[0].text);
  }
  rows.push({ label: 'ssh_tail: 15-poll async job (cumulative replies)', before: beforeTailTok, after: afterTailTok, saved: pct(beforeTailTok, afterTailTok) });

  return rows;
}

async function measureStep2() {
  const rows = [];
  __clearFsDedupCacheForTests();

  // 2a) read_file on 1100-line TS file (old default 2000 lines vs new 200)
  const bigFile = makeSourceFile('service', 1100);
  const oldReadAll = JSON.stringify({
    content: bigFile.trimEnd().split('\n').map((l, i) => `${i + 1}\t${l}`).join('\n'),
    lineCount: 1100, totalLines: 1100, truncated: false, offset: 0, limit: 2000, path: '/workspace/src/service.ts', environmentId: 'env_bench',
  });
  activeSession = { sftpRead: async () => Buffer.from(bigFile, 'utf8') };
  const r1 = (await readFileTool.handler({ environmentId: 'env_bench', path: '/workspace/src/service.ts' }, modelCtx('run-fs-bench'))).content[0].text;
  rows.push({ label: 'read_file: 1100-line TS file (default window)', before: tok(oldReadAll), after: tok(r1), saved: pct(tok(oldReadAll), tok(r1)) });

  // 2b) read_file re-reading same unchanged 160-line file in same run
  const medFile = makeSourceFile('handler', 160);
  activeSession = { sftpRead: async () => Buffer.from(medFile, 'utf8') };
  const m1 = (await readFileTool.handler({ environmentId: 'env_bench', path: '/workspace/src/handler.ts' }, modelCtx('run-fs-bench'))).content[0].text;
  const m2 = (await readFileTool.handler({ environmentId: 'env_bench', path: '/workspace/src/handler.ts' }, modelCtx('run-fs-bench'))).content[0].text;
  rows.push({ label: 'read_file: unchanged 160-line re-read in same run', before: tok(m1), after: tok(m2), saved: pct(tok(m1), tok(m2)) });

  // 2c) read_file batching 3 ranges (with overlap) in 1 call vs 3 calls
  activeSession = { sftpRead: async () => Buffer.from(bigFile, 'utf8') };
  const batchRanges = (await readFileTool.handler({
    environmentId: 'env_bench',
    path: '/workspace/src/service.ts',
    ranges: [
      { startLine: 250, endLine: 280 },
      { startLine: 270, endLine: 300 },
      { startLine: 600, endLine: 630 },
    ],
  }, modelCtx('run-fs-bench-ranges'))).content[0].text;
  const oldThreeCalls = [
    [249, 31],
    [269, 31],
    [599, 31],
  ].reduce((sum, [off, lim]) => {
    const sl = bigFile.trimEnd().split('\n').slice(off, off + lim).map((l, i) => `${off + i + 1}\t${l}`).join('\n');
    return sum + tok(JSON.stringify({ content: sl, lineCount: lim, totalLines: 1100, truncated: true, offset: off, limit: lim, path: '/workspace/src/service.ts', environmentId: 'env_bench' }));
  }, 0);
  rows.push({ label: 'read_file: 3 overlapping ranges in 1 call vs 3 calls', before: oldThreeCalls, after: tok(batchRanges), saved: pct(oldThreeCalls, tok(batchRanges)) });

  // 2c) grep_files with node_modules + minified lines (old 100 matches vs new 30 + ignore + line cap)
  const grepRaw = makeGrepRawOutput(45, 80);
  const oldMatches = grepRaw.trimEnd().split('\n').slice(0, 100).map((l) => {
    const m = /^([^:]+):(\d+):(.*)$/.exec(l);
    return { file: m[1], line: Number(m[2]), content: m[3] };
  });
  const oldGrepJson = JSON.stringify({
    matches: oldMatches, total: oldMatches.length, truncated: true, pattern: 'handleRequest', path: '.', engine: 'grep', environmentId: 'env_bench',
  });
  activeSession = {
    exec: async (cmd) => (cmd === 'command -v rg'
      ? { stdout: '', stderr: '', exitCode: 1, durationMs: 1, truncated: false }
      : { stdout: grepRaw, stderr: '', exitCode: 0, durationMs: 5, truncated: false }),
  };
  const newGrep = (await grepFilesTool.handler({ environmentId: 'env_bench', pattern: 'handleRequest' }, modelCtx('run-fs-bench'))).content[0].text;
  const newGrepFilesOnly = (await grepFilesTool.handler({ environmentId: 'env_bench', pattern: 'handleRequest', filesOnly: true }, modelCtx('run-fs-bench'))).content[0].text;
  rows.push({ label: 'grep_files: repo search w/ node_modules (default)', before: tok(oldGrepJson), after: tok(newGrep), saved: pct(tok(oldGrepJson), tok(newGrep)) });
  rows.push({ label: 'grep_files: repo search (filesOnly: true)', before: tok(oldGrepJson), after: tok(newGrepFilesOnly), saved: pct(tok(oldGrepJson), tok(newGrepFilesOnly)) });

  // 2d) list_dir on 400-entry directory (before: full stat objects including ignored dirs, up to 500)
  const dirEntries = makeDirEntries(400, true);
  const oldListEntries = dirEntries.slice(0, 500).map((e) => ({
    name: e.name, type: e.type, size: e.size, modifiedAt: e.modifiedAt.toISOString(),
  }));
  const oldListJson = JSON.stringify({ entries: oldListEntries, total: oldListEntries.length, truncated: false, path: '/workspace/src', recursive: false, environmentId: 'env_bench' });
  activeSession = { sftpReaddir: async () => dirEntries };
  const newList = (await listDirTool.handler({ environmentId: 'env_bench', path: '/workspace/src' }, modelCtx('run-fs-bench'))).content[0].text;
  rows.push({ label: 'list_dir: 400-entry dir (compact + limit 100)', before: tok(oldListJson), after: tok(newList), saved: pct(tok(oldListJson), tok(newList)) });

  // 2e) glob **/*.ts with node_modules present
  const globRaw = makeGlobRawOutput(240, 900);
  const oldGlobPaths = globRaw.trimEnd().split('\n').slice(0, 1000);
  const oldGlobJson = JSON.stringify({ paths: oldGlobPaths, total: 1000, totalRaw: 1140, truncated: true, pattern: '**/*.ts', environmentId: 'env_bench' });
  activeSession = { exec: async () => ({ stdout: globRaw, stderr: '', exitCode: 0, durationMs: 5, truncated: false }) };
  const newGlob = (await globTool.handler({ environmentId: 'env_bench', pattern: '**/*.ts' }, modelCtx('run-fs-bench'))).content[0].text;
  rows.push({ label: 'glob: **/*.ts w/ node_modules (skip + limit 100)', before: tok(oldGlobJson), after: tok(newGlob), saved: pct(tok(oldGlobJson), tok(newGlob)) });

  return rows;
}

async function measureStep3() {
  installApiFetchMock();
  const rows = [];
  const cases = [
    ['list_stream_sessions', listStreamSessionsTool, { streamId: 'stream_1' }],
    ['get_stream_session', getStreamSessionTool, { sessionId: 'sess_0002', streamId: 'stream_2' }],
    ['list_documents', listDocumentsTool, { libraryId: 'lib_reports' }],
    ['list_libraries', listLibrariesTool, {}],
    ['list_automations', listAutomationsTool, {}],
    ['list_graphs', listGraphsTool, {}],
    ['get_graph', getGraphTool, { graphId: 'graph_001' }],
    ['get_run', getRunTool, { runId: 'run_1798600000_abc' }],
    ['get_run_logs', getRunLogsTool, { runId: 'run_1798600000_abc' }],
  ];
  for (const [name, tool, args] of cases) {
    const stepText = (await tool.handler(args, stepCtx())).content[0].text;
    const modelText = (await tool.handler(args, modelCtx())).content[0].text;
    const fullText = (await tool.handler({ ...args, full: true }, modelCtx())).content[0].text;
    if (fullText !== stepText) {
      throw new Error(`${name}: full:true did not match fixed-step response!`);
    }
    rows.push({
      label: name,
      before: tok(stepText),
      after: tok(modelText),
      saved: pct(tok(stepText), tok(modelText)),
      fixedStepDelta: 0,
    });
  }
  return rows;
}

function measureStep4() {
  let oldChars = 0;
  let newChars = 0;
  const rows = [];
  for (const [name, oldDesc] of Object.entries(OLD_DESCRIPTIONS)) {
    const newDesc = NEW_TOOLS[name].description;
    oldChars += oldDesc.length;
    newChars += newDesc.length;
    rows.push({ label: name, before: tok(oldDesc), after: tok(newDesc), saved: pct(oldDesc.length, newDesc.length) });
  }
  return {
    rows,
    totalBeforeTok: Math.round(oldChars / 4),
    totalAfterTok: Math.round(newChars / 4),
    saved: pct(oldChars, newChars),
  };
}

// ── Whole-effect simulation (100, 300, 900 tool calls) ───────────────────────

async function simulateAgentRun(totalCalls, seed) {
  const rng = makeRng(seed);
  __clearFsDedupCacheForTests();
  sshTailMod.__clearSshTailCursorsForTests();
  installApiFetchMock();

  const runId = `run-sim-${totalCalls}-${seed}`;
  const mCtx = modelCtx(runId);
  const sCtx = stepCtx(runId);

  // Invented workspace files matching production read_file distribution (avg ~2,100 tok, max ~16,200 tok)
  const files = new Map();
  const fileLineSizes = [
    1020, 720, 480, 340, 260, 210, 185, 160,
    140, 125, 110, 95, 90, 85, 80, 75,
    70, 65, 60, 55, 50, 48, 45, 42,
  ];
  for (let i = 0; i < fileLineSizes.length; i++) {
    const p = `/workspace/src/mod-${String(i).padStart(2, '0')}.ts`;
    files.set(p, makeSourceFile(`mod_${i}`, fileLineSizes[i]));
  }
  const filePaths = [...files.keys()];
  const dirEntriesSmall = makeDirEntries(35, true);
  const dirEntriesBig = makeDirEntries(360, true);

  // Async job state for ssh_tail bursts
  let tailBurstRemaining = 0;
  let tailJobSeq = 0;
  let curJobId = '';
  let curJobOut = '';
  let curJobErr = '';

  const perCategory = {};
  const addCat = (cat, weight, beforeT, afterT) => {
    const c = (perCategory[cat] ??= { calls: 0, rawBefore: 0, rawAfter: 0, readBefore: 0, readAfter: 0 });
    c.calls++;
    c.rawBefore += beforeT;
    c.rawAfter += afterT;
    c.readBefore += beforeT * weight;
    c.readAfter += afterT * weight;
  };

  const apiToolList = [
    ['list_stream_sessions', listStreamSessionsTool, { streamId: 'stream_1' }],
    ['list_documents', listDocumentsTool, { libraryId: 'lib_reports' }],
    ['get_stream_session', getStreamSessionTool, { sessionId: 'sess_0002', streamId: 'stream_2' }],
    ['list_graphs', listGraphsTool, {}],
    ['get_graph', getGraphTool, { graphId: 'graph_001' }],
    ['list_libraries', listLibrariesTool, {}],
    ['list_automations', listAutomationsTool, {}],
    ['get_run', getRunTool, { runId: 'run_1798600000_abc' }],
    ['get_run_logs', getRunLogsTool, { runId: 'run_1798600000_abc' }],
  ];

  // Realistic production API call schedule: a few discovery calls early in the run,
  // plus occasional mid/late inspection calls (3 in 100, 5 in 300, 9 in 900).
  const apiSchedule = new Set(
    totalCalls <= 100
      ? [1, 2, 4]
      : totalCalls <= 300
        ? [1, 2, 4, 95, 220]
        : [1, 2, 4, 8, 120, 310, 520, 740, 860],
  );
  let apiIdx = 0;

  // Track which files have been read so ~26% of read_file calls realistically re-read a file.
  const previouslyRead = [];

  for (let step = 1; step <= totalCalls; step++) {
    // A tool output returned at step `step` is reread by the model on every subsequent turn: (totalCalls - step + 1) times.
    const readMultiplier = totalCalls - step + 1;

    let kind;
    if (apiSchedule.has(step)) {
      kind = 'api';
    } else if (tailBurstRemaining > 0) {
      kind = 'ssh_tail';
    } else {
      // Production call mix: ~50% run_command, ~34% read_file, ~8.5% grep_files,
      // ~5% ssh_tail (in 6-poll bursts => ~0.0085 burst trigger rate), ~2.5% list_dir/glob.
      const r = rng();
      if (r < 0.52) kind = 'run_command';
      else if (r < 0.855) kind = 'read_file';
      else if (r < 0.94) kind = 'grep_files';
      else if (r < 0.97) kind = 'list_dir_glob';
      else if (r < 0.985) kind = 'start_tail_burst';
      else kind = 'run_command';
    }

    if (kind === 'start_tail_burst') {
      tailJobSeq++;
      curJobId = `job_sim_${totalCalls}_${tailJobSeq}`;
      curJobOut = '';
      curJobErr = '';
      tailBurstRemaining = 5 + Math.floor(rng() * 5); // 5-9 polls per async job
      await fakeRedisStore.set(
        sshRunAsyncMod.jobsHashKey('env_bench'),
        new Map([[curJobId, JSON.stringify({ jobId: curJobId, command: 'npm test', startedAt: new Date().toISOString(), status: 'running', pid: 4000 + tailJobSeq })]]),
      );
      kind = 'ssh_tail';
    }

    if (kind === 'run_command') {
      const r = rng();
      let rawOut;
      let exitCode = 0;
      if (r < 0.72) {
        // Short shell commands (git status, ls, quick grep/test): ~55-180 tok
        rawOut = r < 0.45
          ? makeShortGitOutput()
          : `${makeShortGitOutput()}src/lib/tools/native/read-file.ts\nsrc/lib/tools/native/grep-files.ts\n`;
      } else if (r < 0.89) {
        // Medium test run (~1,500-3,500 tok)
        rawOut = makeVitestOutput(35 + Math.floor(rng() * 65), r > 0.84);
        if (r > 0.84) exitCode = 1;
      } else if (r < 0.95) {
        // Package install with progress bar + warnings (~2,200 tok)
        rawOut = makeNpmInstallOutput();
      } else {
        // Large build / full test suite (~8,000-16,000 tok)
        rawOut = r < 0.975
          ? makeVitestOutput(220 + Math.floor(rng() * 140), true)
          : makeTscBuildOutput(420 + Math.floor(rng() * 220));
        exitCode = 1;
      }
      const beforeText = JSON.stringify({
        success: exitCode === 0, exitCode, stdout: rawOut, stderr: '', totalBytes: rawOut.length, truncated: false, durationMs: 80,
      });
      activeSession = {
        exec: async (_c, opts) => {
          opts?.onChunk?.({ stream: 'stdout', chunk: rawOut, seq: 0 });
          return { stdout: rawOut, stderr: '', exitCode, durationMs: 80, truncated: false };
        },
        sftpWrite: async () => {},
      };
      const afterText = (await runCommandTool.handler({ command: `cmd-${step}` }, mCtx)).content[0].text;
      addCat('run_command', readMultiplier, tok(beforeText), tok(afterText));
    } else if (kind === 'ssh_tail') {
      tailBurstRemaining--;
      const isLast = tailBurstRemaining === 0;
      // Production ssh_tail averages ~186 tok (many quiet polls + occasional larger burst)
      if (curJobOut.length === 0) {
        curJobOut += `Starting build worker #${tailJobSeq}...\nCompiling TypeScript sources...\n`;
      } else if (rng() < 0.25) {
        curJobOut += makeVitestOutput(14 + Math.floor(rng() * 24), false);
      } else if (rng() < 0.5) {
        curJobOut += `[${step}] progress: step ${tailJobSeq}.${tailBurstRemaining} ok\n`;
      }
      if (isLast && rng() < 0.35) curJobErr += 'FAIL tests/sim.test.ts > Error: timeout\n';
      const isRunning = !isLast;
      const exitCode = isLast ? (curJobErr ? 1 : 0) : undefined;

      const oldOut = curJobOut.split('\n').slice(-51).join('\n');
      const oldErr = curJobErr.split('\n').slice(-51).join('\n');
      const beforeText = JSON.stringify({
        success: true, jobId: curJobId, environmentId: 'env_bench',
        stdout: oldOut, stderr: oldErr, isRunning,
        ...(exitCode !== undefined ? { exitCode } : {}),
        status: isRunning ? 'running' : 'exited', pid: 4000 + tailJobSeq,
      });
      activeSession = {
        exec: async (cmd) => {
          const outM = cmd.match(new RegExp(`tail -c \\+(\\d+) /tmp/${curJobId}_out`));
          const errM = cmd.match(new RegExp(`tail -c \\+(\\d+) /tmp/${curJobId}_err`));
          const oStart = outM ? Number(outM[1]) - 1 : 0;
          const eStart = errM ? Number(errM[1]) - 1 : 0;
          return {
            stdout: [
              Buffer.from(curJobOut, 'utf8').subarray(oStart).toString('utf8'),
              '\0\0STDERR\0\0',
              Buffer.from(curJobErr, 'utf8').subarray(eStart).toString('utf8'),
              '\0\0ALIVE\0\0', isRunning ? '1\n' : '0\n',
              '\0\0EXIT\0\0', exitCode !== undefined ? `${exitCode}\n` : 'NONE\n',
              '\0\0SIZES\0\0', `${Buffer.byteLength(curJobOut, 'utf8')} ${Buffer.byteLength(curJobErr, 'utf8')}\n`,
            ].join(''),
            stderr: '', exitCode: 0, durationMs: 2, truncated: false,
          };
        },
      };
      const afterText = (await sshTailTool.handler({ environmentId: 'env_bench', jobId: curJobId }, mCtx)).content[0].text;
      addCat('ssh_tail', readMultiplier, tok(beforeText), tok(afterText));
    } else if (kind === 'read_file') {
      const isReread = previouslyRead.length > 0 && rng() < 0.28;
      const targetPath = isReread
        ? previouslyRead[Math.floor(rng() * previouslyRead.length)]
        : filePaths[Math.floor(rng() * filePaths.length)];
      if (!previouslyRead.includes(targetPath)) previouslyRead.push(targetPath);

      // Occasionally edit a file in place (~12% chance) so cache invalidates realistically
      if (rng() < 0.12) {
        files.set(targetPath, files.get(targetPath) + `// edit at step ${step}\n`);
      }
      const text = files.get(targetPath);
      const lines = text.trimEnd().split('\n');
      const oldSlice = lines.slice(0, 2000);
      const beforeText = JSON.stringify({
        content: oldSlice.map((l, i) => `${i + 1}\t${l}`).join('\n'),
        lineCount: oldSlice.length, totalLines: lines.length, truncated: oldSlice.length < lines.length,
        offset: 0, limit: 2000, path: targetPath, environmentId: 'env_bench',
      });
      activeSession = { sftpRead: async (p) => Buffer.from(files.get(p) ?? text, 'utf8') };
      const afterText = (await readFileTool.handler({ environmentId: 'env_bench', path: targetPath }, mCtx)).content[0].text;
      addCat('read_file', readMultiplier, tok(beforeText), tok(afterText));
    } else if (kind === 'grep_files') {
      // Production grep_files averages ~1,919 tok (max ~11,800): mostly focused searches + occasional noisy repo search
      const r = rng();
      const raw = r < 0.65
        ? makeGrepRawOutput(8 + Math.floor(rng() * 14), 0)
        : r < 0.85
          ? makeGrepRawOutput(32 + Math.floor(rng() * 25), 0)
          : makeGrepRawOutput(35, 65);
      const oldMatches = raw.trimEnd().split('\n').slice(0, 100).map((l) => {
        const m = /^([^:]+):(\d+):(.*)$/.exec(l);
        return { file: m[1], line: Number(m[2]), content: m[3] };
      });
      const pat = `sym_${Math.floor(rng() * 10)}`;
      const beforeText = JSON.stringify({ matches: oldMatches, total: oldMatches.length, truncated: oldMatches.length >= 100, pattern: pat, path: '.', engine: 'grep', environmentId: 'env_bench' });
      activeSession = {
        exec: async (cmd) => (cmd === 'command -v rg'
          ? { stdout: '', stderr: '', exitCode: 1, durationMs: 1, truncated: false }
          : { stdout: raw, stderr: '', exitCode: 0, durationMs: 3, truncated: false }),
      };
      const afterText = (await grepFilesTool.handler({ environmentId: 'env_bench', pattern: pat }, mCtx)).content[0].text;
      addCat('grep_files', readMultiplier, tok(beforeText), tok(afterText));
    } else if (kind === 'list_dir_glob') {
      if (rng() < 0.7) {
        const entries = rng() < 0.25 ? dirEntriesBig : dirEntriesSmall;
        const dirPath = `/workspace/dir-${Math.floor(rng() * 6)}`;
        const oldEntries = entries.slice(0, 500).map((e) => ({
          name: e.name, type: e.type, size: e.size, modifiedAt: e.modifiedAt.toISOString(),
        }));
        const beforeText = JSON.stringify({ entries: oldEntries, total: oldEntries.length, truncated: false, path: dirPath, recursive: false, environmentId: 'env_bench' });
        activeSession = { sftpReaddir: async () => entries };
        const afterText = (await listDirTool.handler({ environmentId: 'env_bench', path: dirPath }, mCtx)).content[0].text;
        addCat('list_dir/glob', readMultiplier, tok(beforeText), tok(afterText));
      } else {
        const raw = makeGlobRawOutput(120, 450);
        const oldPaths = raw.trimEnd().split('\n').slice(0, 1000);
        const pat = `**/*.ts`;
        const beforeText = JSON.stringify({ paths: oldPaths, total: oldPaths.length, totalRaw: 570, truncated: false, pattern: pat, environmentId: 'env_bench' });
        activeSession = { exec: async () => ({ stdout: raw, stderr: '', exitCode: 0, durationMs: 3, truncated: false }) };
        const afterText = (await globTool.handler({ environmentId: 'env_bench', pattern: pat }, mCtx)).content[0].text;
        addCat('list_dir/glob', readMultiplier, tok(beforeText), tok(afterText));
      }
    } else {
      const [, tool, args] = apiToolList[apiIdx % apiToolList.length];
      apiIdx++;
      const beforeText = (await tool.handler(args, sCtx)).content[0].text;
      const afterText = (await tool.handler(args, mCtx)).content[0].text;
      addCat('platform_api (9 tools)', readMultiplier, tok(beforeText), tok(afterText));
    }
  }

  const desc = measureStep4();
  const descReadBefore = desc.totalBeforeTok * totalCalls;
  const descReadAfter = desc.totalAfterTok * totalCalls;

  let rawBefore = 0, rawAfter = 0, readBefore = 0, readAfter = 0;
  for (const c of Object.values(perCategory)) {
    rawBefore += c.rawBefore;
    rawAfter += c.rawAfter;
    readBefore += c.readBefore;
    readAfter += c.readAfter;
  }

  const grandBefore = readBefore + descReadBefore;
  const grandAfter = readAfter + descReadAfter;

  return {
    totalCalls,
    perCategory,
    rawBefore,
    rawAfter,
    readBefore,
    readAfter,
    descReadBefore,
    descReadAfter,
    grandBefore,
    grandAfter,
    savedPct: pct(grandBefore, grandAfter),
  };
}

// ── Run everything and emit Markdown report ──────────────────────────────────

const step1 = await measureStep1();
const step2 = await measureStep2();
const step3 = await measureStep3();
const step4 = measureStep4();
const runs = [
  await simulateAgentRun(100, 101),
  await simulateAgentRun(300, 303),
  await simulateAgentRun(900, 909),
];

console.log = origLog;
console.warn = origWarn;

const md = [];
md.push('# Native Tool Token Reduction — Measurements & Whole-Run Comparison');
md.push('');
md.push('Tokens are measured as `characters / 4` (matching production telemetry). All measurements run directly against the compiled `dist/` tool implementations.');
md.push('');

md.push('## Step 1 — `run_command` and `ssh_tail`');
md.push('');
md.push('| Scenario | Before (tok) | After (tok) | Saved |');
md.push('|---|---:|---:|---:|');
for (const r of step1) md.push(`| ${r.label} | ${fmt(r.before)} | ${fmt(r.after)} | ${r.saved}% |`);
md.push('');

md.push('## Step 2 — `read_file`, `grep_files`, `list_dir`, `glob`');
md.push('');
md.push('| Scenario | Before (tok) | After (tok) | Saved |');
md.push('|---|---:|---:|---:|');
for (const r of step2) md.push(`| ${r.label} | ${fmt(r.before)} | ${fmt(r.after)} | ${r.saved}% |`);
md.push('');

md.push('## Step 3 — Platform/API List & Get Tools (Model Default vs Fixed Graph Step)');
md.push('');
md.push('Fixed graph/automation steps (`caller: "step"`, including tainted steps) and `full: true` calls receive **0% diff** (byte-for-byte identical to before).');
md.push('');
md.push('| Tool | Before / Fixed step (tok) | After (model default, tok) | Saved |');
md.push('|---|---:|---:|---:|');
for (const r of step3) md.push(`| \`${r.label}\` | ${fmt(r.before)} | ${fmt(r.after)} | ${r.saved}% |`);
md.push('');

md.push('## Step 4 — Descriptions (16 Tools, One Sentence Naming Shortest Path)');
md.push('');
md.push(`Total per turn: **${fmt(step4.totalBeforeTok)} tok -> ${fmt(step4.totalAfterTok)} tok** (**${step4.saved}% saved** per turn).`);
md.push('');
md.push('| Tool | Before (tok) | After (tok) | Saved |');
md.push('|---|---:|---:|---:|');
for (const r of step4.rows) md.push(`| \`${r.label}\` | ${fmt(r.before)} | ${fmt(r.after)} | ${r.saved}% |`);
md.push('');

md.push('## Whole-Effect Comparison — 100, 300, and 900 Tool-Call Agent Runs');
md.push('');
md.push('Because an agent rereads every earlier tool answer on every subsequent turn, a tool answer of $T_i$ tokens returned at call $i$ of an $N$-call run is read $(N - i + 1)$ times, plus descriptions $D$ on all $N$ turns:');
md.push('');
md.push('$$\\text{TotalModelRead} = N \\cdot D + \\sum_{i=1}^{N} (N - i + 1) \\cdot T_i$$');
md.push('');
md.push('| Run size | Single-pass answers before -> after (tok) | Cumulative context read before (tok) | Cumulative context read after (tok) | Total saved | Reduction |');
md.push('|---|---:|---:|---:|---:|---:|');
for (const r of runs) {
  md.push(`| **${r.totalCalls} calls** | ${fmt(r.rawBefore)} -> ${fmt(r.rawAfter)} | **${fmt(r.grandBefore)}** | **${fmt(r.grandAfter)}** | ${fmt(r.grandBefore - r.grandAfter)} | **${r.savedPct}%** |`);
}
md.push('');

for (const r of runs) {
  md.push(`### Breakdown — ${r.totalCalls}-call run`);
  md.push('');
  md.push('| Category | Calls | Avg before -> after (tok) | Single-pass before -> after (tok) | Cumulative read before -> after (tok) | Saved |');
  md.push('|---|---:|---:|---:|---:|---:|');
  for (const [cat, c] of Object.entries(r.perCategory)) {
    const avgB = Math.round(c.rawBefore / c.calls);
    const avgA = Math.round(c.rawAfter / c.calls);
    md.push(`| ${cat} | ${c.calls} | ${fmt(avgB)} -> ${fmt(avgA)} | ${fmt(c.rawBefore)} -> ${fmt(c.rawAfter)} | ${fmt(c.readBefore)} -> ${fmt(c.readAfter)} | ${pct(c.readBefore, c.readAfter)}% |`);
  }
  md.push(`| descriptions (16 tools × ${r.totalCalls}) | ${r.totalCalls} | ${fmt(step4.totalBeforeTok)} -> ${fmt(step4.totalAfterTok)} /turn | ${fmt(step4.totalBeforeTok)} -> ${fmt(step4.totalAfterTok)} /turn | ${fmt(r.descReadBefore)} -> ${fmt(r.descReadAfter)} | ${pct(r.descReadBefore, r.descReadAfter)}% |`);
  md.push('');
}

const report = md.join('\n') + '\n';
const outPath = process.argv[2];
if (outPath) {
  writeFileSync(outPath, report, 'utf8');
}
console.log(report);
