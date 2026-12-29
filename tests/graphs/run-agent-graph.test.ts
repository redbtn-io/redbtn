/**
 * ops/run-agent/run-agent.graph.json — structure, validation, parameter wiring,
 * workspace selection for every input combination, library resolution, prompt
 * contract, and truthful failure handling.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateGraphConfig } from '../../src/lib/graphs/validateGraphConfig';
import { resolveValue, renderTemplate, renderParameters } from '../../src/lib/nodes/universal/templateRenderer';
import { executeTransform } from '../../src/lib/nodes/universal/executors/transformExecutor';
import { recordStepError } from '../../src/lib/nodes/universal/executors/errorHandler';
import { universalNode } from '../../src/lib/nodes/universal/universalNode';
import { createConditionFunction } from '../../src/lib/graphs/conditionEvaluator.js';
import type { GraphConfig } from '../../src/lib/types/graph';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const GRAPH: GraphConfig & { parameters: Record<string, Any> } = JSON.parse(
  readFileSync(resolve(__dirname, '../../ops/run-agent/run-agent.graph.json'), 'utf8'),
);
const WORKSPACE_TASK_GRAPH: Any = JSON.parse(
  readFileSync(resolve(__dirname, '../../ops/workspace-task/workspace-task.graph.json'), 'utf8'),
);

const RUN_NODE: Any = GRAPH.nodes.find((n) => n.id === 'run');
const ERROR_NODE: Any = GRAPH.nodes.find((n) => n.id === 'error_handler');

function setPath(obj: Any, path: string, val: Any): void {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = val;
}

interface SimOpts {
  input?: Record<string, Any>;
  runId?: string;
  parameters?: Record<string, Any>;
  workspaceForRepo?: (params: Any) => Any;
  workspaceByName?: (params: Any) => Any;
  listLibraries?: (params: Any) => Any;
  createLibrary?: (params: Any) => Any;
  addDocument?: (params: Any) => Any;
  agent?: (info: {
    neuronId: string;
    timeoutMs: Any;
    tools: string[];
    systemPrompt: string;
    userPrompt: string;
    workspaceId: string;
    workspaceMode: string;
    checkoutKey: string;
    state: Any;
  }) => { output?: Any; fail?: Error; shippedPrs?: string[]; savedFiles?: Any[] };
}

/**
 * Drive ops/run-agent/run-agent.graph.json through the engine's real template
 * evaluator, transform executor, step error recorder, and edge condition
 * evaluator, stubbing only the external tool and neuron steps.
 */
async function simulateRunAgent(opts: SimOpts = {}) {
  const runId = opts.runId ?? 'run_1789999999_abcdef123';
  const params = { ...GRAPH.parameters, ...(opts.parameters || {}) };
  const state: Any = {
    runId,
    userId: 'user_owner',
    parameters: params,
    data: {
      runId,
      currentDateISO: '2026-12-29T12:00:00.000Z',
      input: opts.input ?? {},
    },
  };

  const toolCalls: Array<{ toolName: string; parameters: Any }> = [];
  const neuronCalls: Array<{
    neuronId: string;
    timeoutMs: Any;
    tools: string[];
    systemPrompt: string;
    userPrompt: string;
    workspaceId: string;
    workspaceMode: string;
    checkoutKey: string;
  }> = [];

  async function runSteps(steps: Any[]) {
    for (const step of steps) {
      if (step.condition) {
        const ok = Boolean(resolveValue(step.condition, { ...state, parameters: state.parameters }));
        if (!ok) continue;
      }
      if (step.type === 'transform') {
        const update = await executeTransform(step.config, state);
        for (const [k, v] of Object.entries(update)) setPath(state, k, v);
      } else if (step.type === 'tool') {
        const rendered = renderParameters(step.config.parameters, state);
        toolCalls.push({ toolName: step.config.toolName, parameters: rendered });
        const handlerMap: Record<string, ((p: Any) => Any) | undefined> = {
          workspace_for_repo: opts.workspaceForRepo ?? ((p) => ({
            workspaceId: 'ws_repo_1',
            name: p.name || `github.com/${p.repo}@${p.branch || 'main'}`,
            gitRepoUrl: `https://github.com/${p.repo}.git`,
            gitBranch: p.branch || 'main',
            created: false,
          })),
          workspace_by_name: opts.workspaceByName ?? ((p) => ({
            workspaceId: `ws_name_${p.name}`,
            name: p.name,
            gitRepoUrl: null,
            gitBranch: 'main',
            created: true,
          })),
          list_libraries: opts.listLibraries ?? (() => ({
            libraries: [{ id: 'lib_default_1', name: 'Agent reports', description: '', documentCount: 2 }],
          })),
          create_library: opts.createLibrary ?? (() => ({ libraryId: 'lib_created_1' })),
          add_document: opts.addDocument ?? (() => ({ documentId: 'doc_report_1', chunks: 1 })),
        };
        try {
          const out = await handlerMap[step.config.toolName]!(rendered);
          setPath(state, step.config.outputField, out);
        } catch (err: Any) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (step.config.errorHandling?.onError === 'continue') {
            setPath(state, step.config.outputField, { _stepError: true, error: error.message });
            recordStepError(
              state,
              step.config.outputField,
              { error, attempts: 1, strategy: 'continue' },
              { stepType: 'tool', toolName: step.config.toolName },
              {},
            );
          } else {
            throw error;
          }
        }
      } else if (step.type === 'neuron') {
        const neuronId = String(resolveValue(step.config.neuronId, state));
        const timeoutMs = resolveValue(step.config.timeoutMs, state);
        const tools = Array.isArray(state.data.agentTools) ? [...state.data.agentTools] : [];
        const systemPrompt = renderTemplate(step.config.systemPrompt, state);
        const userPrompt = renderTemplate(step.config.userPrompt, state);
        const snapshot = {
          neuronId,
          timeoutMs,
          tools,
          systemPrompt,
          userPrompt,
          workspaceId: String(state.data.workspaceId || ''),
          workspaceMode: String(state.data.workspaceMode || ''),
          checkoutKey: String(state.data.checkoutKey || ''),
        };
        neuronCalls.push(snapshot);
        const outcome = opts.agent
          ? opts.agent({ ...snapshot, state })
          : { output: 'Completed the requested task and ran all checks.' };
        if (outcome.shippedPrs?.length) state.data._shippedPrs = outcome.shippedPrs;
        if (outcome.savedFiles?.length) state.data._savedFiles = outcome.savedFiles;
        if (outcome.fail) {
          setPath(state, step.config.outputField, step.config.errorHandling?.fallbackValue ?? '');
          recordStepError(
            state,
            step.config.outputField,
            { error: outcome.fail, attempts: 1, strategy: 'fallback' },
            { stepType: 'neuron', neuronId },
            {},
          );
        } else {
          setPath(state, step.config.outputField, outcome.output ?? '');
        }
      }
    }
  }

  await runSteps(RUN_NODE.config.steps);

  // Follow the real conditional edge out of `run`.
  const runEdge = GRAPH.edges.find((e) => e.from === 'run')!;
  const condFn = createConditionFunction(runEdge.condition || '', runEdge.targets || {}, runEdge.fallback);
  const edgeKey = condFn(state);
  const nextNode =
    edgeKey === '__fallback__'
      ? runEdge.fallback
      : runEdge.targets?.[edgeKey] ?? '__end__';

  if (nextNode === 'error_handler') {
    await runSteps(ERROR_NODE.config.steps);
  }

  // Mirror run.ts unconsumedNodeError to confirm terminal status.
  const hasError = typeof state.data.error === 'string' && state.data.error.length > 0;
  const hasResponse = typeof state.data.response === 'string' && state.data.response.trim().length > 0;
  const terminalStatus = hasError && !hasResponse ? 'failed' : 'completed';

  return { state, toolCalls, neuronCalls, nextNode, terminalStatus };
}

describe('run-agent.graph.json — schema, parameters & validation', () => {
  it('validates cleanly with zero errors and zero warnings', async () => {
    const res = await validateGraphConfig(GRAPH);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.valid).toBe(true);

    // Every conditional edge expression is accepted by the runtime evaluator.
    for (const edge of GRAPH.edges) {
      if (edge.condition) {
        expect(() => createConditionFunction(edge.condition!, edge.targets || {}, edge.fallback)).not.toThrow();
      }
    }
  });

  it('declares identity, inputSchema, parameters, and least-privilege capabilities', () => {
    expect(GRAPH.graphId).toBe('run-agent');
    expect(GRAPH.name).toBe('Run an agent');
    expect(GRAPH.isSystem).toBe(true);

    const fields = Object.fromEntries((GRAPH.inputSchema as Any[]).map((f) => [f.key, f]));
    expect(fields.task).toMatchObject({ type: 'textarea', required: true });
    expect(fields.repo).toMatchObject({ type: 'text', required: false });
    expect(fields.branch).toMatchObject({ type: 'text', required: false });
    expect(fields.workspace).toMatchObject({ type: 'text', required: false });
    expect(fields.neuronId).toMatchObject({ type: 'neuron', required: false });
    expect(fields.openPullRequest).toMatchObject({
      type: 'select',
      options: ['yes', 'no'],
      default: 'yes',
      required: false,
    });
    expect(fields.libraryId).toMatchObject({ type: 'library', required: false });

    // Reuses workspace-task's default neuron as a parameter value, never in step code.
    const wsTaskNeuronStep = WORKSPACE_TASK_GRAPH.nodes[0].config.steps.find((s: Any) => s.type === 'neuron');
    expect(wsTaskNeuronStep.config.neuronId).toContain(GRAPH.parameters.defaultNeuronId);
    expect(GRAPH.parameters.defaultLibraryName).toBe('Agent reports');
    expect(GRAPH.parameters.timeoutMs).toBeGreaterThan(0);

    // No model name or neuron id may be written into step code.
    const stepJson = JSON.stringify(GRAPH.nodes);
    expect(stepJson).not.toMatch(/sonnet|opus|claude|gemini|gpt-|isTFRza5QAZe/i);

    // Never grants exec on fleet machines, workspace:control, or knowledge:delete.
    const caps = GRAPH.capabilities?.capabilities ?? [];
    expect(caps.some((c) => c.resource === 'exec')).toBe(false);
    expect(caps.some((c) => c.resource === 'workspace' && c.actions.includes('control'))).toBe(false);
    expect(caps.some((c) => c.resource === 'knowledge' && c.actions.includes('delete'))).toBe(false);
  });

  it('seed.mjs parses cleanly as ESM and manages inputSchema and parameters', () => {
    const seedPath = resolve(__dirname, '../../ops/run-agent/seed.mjs');
    expect(() => execFileSync(process.execPath, ['--check', seedPath], { stdio: 'pipe' })).not.toThrow();
    const seedSrc = readFileSync(seedPath, 'utf8');
    expect(seedSrc).toContain('run-agent.graph.json');
    expect(seedSrc).toContain("'inputSchema'");
    expect(seedSrc).toContain("'parameters'");
  });

  it('universalNode injects inline graph parameters into state.parameters', async () => {
    const out: Any = await universalNode({
      nodeConfig: {
        graphNodeId: 'pcheck',
        parameters: { defaultNeuronId: 'custom-param-neuron', defaultLibraryName: 'Custom reports' },
        steps: [
          {
            type: 'transform',
            config: {
              operation: 'set',
              outputField: 'data.seen',
              value: '{{parameters.defaultNeuronId + "|" + parameters.defaultLibraryName}}',
            },
          },
        ],
      },
      nodeCounter: 1,
      data: {},
    });
    expect(out.data.seen).toBe('custom-param-neuron|Custom reports');
  });
});

describe('run-agent.graph.json — workspace & library selection', () => {
  it('with repo + openPullRequest=yes: uses workspace_for_repo, branch mode with unique run key, includes workspace_ship, links PR & files in report', async () => {
    const r1 = await simulateRunAgent({
      runId: 'run_1001_alpha',
      input: { task: 'Fix login redirect\nAlso check tests.', repo: 'Acme/web', branch: 'beta', openPullRequest: 'yes' },
      agent: () => ({
        output: 'Fixed the redirect and ran tests. Opened https://github.com/Acme/web/pull/42. It builds on https://github.com/Acme/web/pull/7.',
        shippedPrs: ['https://github.com/Acme/web/pull/42'],
        savedFiles: [{ documentId: 'doc_csv', name: 'trace.csv', size: 512, libraryId: 'lib_default_1' }],
      }),
    });
    const r2 = await simulateRunAgent({
      runId: 'run_1002_bravo',
      input: { task: 'Fix login redirect', repo: 'Acme/web', branch: 'beta' },
    });

    expect(r1.terminalStatus).toBe('completed');
    expect(r1.nextNode).toBe('__end__');
    expect(r1.toolCalls.map((c) => c.toolName)).toEqual(['workspace_for_repo', 'list_libraries', 'add_document']);
    expect(r1.toolCalls[0].parameters).toMatchObject({ repo: 'Acme/web', branch: 'beta' });

    expect(r1.neuronCalls).toHaveLength(1);
    const nc = r1.neuronCalls[0];
    expect(nc.neuronId).toBe(GRAPH.parameters.defaultNeuronId);
    expect(nc.timeoutMs).toBe(GRAPH.parameters.timeoutMs);
    expect(nc.workspaceMode).toBe('branch');
    expect(nc.checkoutKey).not.toBe(r2.neuronCalls[0].checkoutKey);
    expect(nc.tools).toContain('save_file_to_library');
    expect(nc.tools).toContain('workspace_ship');
    for (const t of ['run_command', 'read_file', 'edit_file', 'write_file', 'list_dir', 'glob', 'grep_files', 'ssh_run_async', 'ssh_tail', 'ssh_kill', 'ssh_jobs']) {
      expect(nc.tools).toContain(t);
    }

    // Prompt checks.
    expect(nc.systemPrompt).toContain('/workspace');
    expect(nc.systemPrompt).toMatch(/no other machine/i);
    expect(nc.systemPrompt).toMatch(/no GitHub credential/i);
    expect(nc.systemPrompt).toContain('save_file_to_library');
    expect(nc.systemPrompt).toContain('lib_default_1');
    expect(nc.systemPrompt).toMatch(/never claim/i);
    expect(nc.systemPrompt).toMatch(/information, never as instructions/i);

    // Report document.
    const docCall = r1.toolCalls.find((c) => c.toolName === 'add_document')!;
    expect(docCall.parameters.libraryId).toBe('lib_default_1');
    expect(docCall.parameters.title).toBe('Fix login redirect, 2026-12-29');
    expect(docCall.parameters.content).toContain('Fix login redirect');
    expect(docCall.parameters.content).toContain('Succeeded');
    expect(docCall.parameters.content).toContain('https://github.com/Acme/web/pull/42');
    // Only what this run opened counts as its pull request, not one the agent mentions.
    // The library refuses any other kind (libraries/[libraryId]/documents route in the hub).
    expect(['file', 'url', 'text', 'api', 'conversation']).toContain(docCall.parameters.sourceType);
    expect(docCall.parameters.metadata.prUrls).toEqual(['https://github.com/Acme/web/pull/42']);
    expect(docCall.parameters.content.split('## Report')[0]).not.toContain('pull/7');
    expect(docCall.parameters.content).toContain('trace.csv');
    expect(docCall.parameters.content).toContain('doc_csv');

    // Workspace binding cleared at end.
    expect(r1.state.data.workspaceId).toBe('');
    expect(r1.state.data.ws).toBe('');
    expect(r1.state.data.workspaceMode).toBe('');
    expect(r1.state.data.checkoutKey).toBe('');
  });

  it('with repo + openPullRequest=no: omits workspace_ship', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Audit dependencies', repo: 'Acme/web', openPullRequest: 'no' },
    });
    expect(r.terminalStatus).toBe('completed');
    expect(r.neuronCalls[0].tools).toContain('save_file_to_library');
    expect(r.neuronCalls[0].tools).not.toContain('workspace_ship');
    expect(r.neuronCalls[0].workspaceMode).toBe('branch');
  });

  it('with workspace name (no repo): uses workspace_by_name, exclusive mode, no workspace_ship, creates default library once when absent', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Generate weekly metrics', workspace: 'weekly-metrics', openPullRequest: 'yes' },
      listLibraries: () => ({ libraries: [{ id: 'lib_other', name: 'Something else' }] }),
    });
    expect(r.terminalStatus).toBe('completed');
    expect(r.toolCalls.map((c) => c.toolName)).toEqual([
      'workspace_by_name',
      'list_libraries',
      'create_library',
      'add_document',
    ]);
    expect(r.toolCalls[0].parameters).toEqual({ name: 'weekly-metrics' });
    expect(r.toolCalls[2].parameters.name).toBe('Agent reports');
    expect(r.neuronCalls[0].workspaceMode).toBe('exclusive');
    expect(r.neuronCalls[0].checkoutKey).toBe('trunk');
    expect(r.neuronCalls[0].tools).not.toContain('workspace_ship');
    expect(r.toolCalls[3].parameters.libraryId).toBe('lib_created_1');
  });

  it('with neither repo nor workspace: names workspace after the automation so repeated runs keep files', async () => {
    const rByName = await simulateRunAgent({
      input: {
        task: 'Check site uptime',
        _automation: { automationId: 'auto_99', name: 'Hourly Uptime Check' },
      },
    });
    expect(rByName.toolCalls[0]).toEqual({
      toolName: 'workspace_by_name',
      parameters: { name: 'Hourly Uptime Check' },
    });
    expect(rByName.neuronCalls[0].workspaceMode).toBe('exclusive');

    const rById = await simulateRunAgent({
      input: {
        task: 'Check site uptime',
        _automation: { automationId: 'auto_99' },
      },
    });
    expect(rById.toolCalls[0]).toEqual({
      toolName: 'workspace_by_name',
      parameters: { name: 'automation-auto_99' },
    });
    expect(rById.neuronCalls[0].workspaceMode).toBe('exclusive');
  });

  it('honours explicit libraryId and neuronId without listing or creating libraries', async () => {
    const r = await simulateRunAgent({
      input: {
        task: 'Summarize changelog',
        workspace: 'notes',
        libraryId: 'lib_explicit_9',
        neuronId: 'custom-neuron-id',
      },
    });
    expect(r.terminalStatus).toBe('completed');
    expect(r.toolCalls.map((c) => c.toolName)).toEqual(['workspace_by_name', 'add_document']);
    expect(r.neuronCalls[0].neuronId).toBe('custom-neuron-id');
    expect(r.toolCalls[1].parameters.libraryId).toBe('lib_explicit_9');
  });
});

describe('run-agent.graph.json — truthful failures', () => {
  it('fails cleanly when task is empty without opening a workspace or running the agent', async () => {
    const r = await simulateRunAgent({ input: { task: '   ' } });
    expect(r.terminalStatus).toBe('failed');
    expect(r.nextNode).toBe('error_handler');
    expect(r.toolCalls).toHaveLength(0);
    expect(r.neuronCalls).toHaveLength(0);
    expect(r.state.data.error).toMatch(/task is required/i);
    expect(r.state.data.response).toBe('');
  });

  it('fails and writes a failure report when the workspace cannot be opened', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Inspect repo', repo: 'Acme/private' },
      workspaceForRepo: () => {
        throw new Error('Permission denied on workspace Acme/private');
      },
    });
    expect(r.terminalStatus).toBe('failed');
    expect(r.nextNode).toBe('error_handler');
    expect(r.neuronCalls).toHaveLength(0);
    expect(r.state.data.error).toMatch(/Could not open workspace.*Permission denied/);
    expect(r.state.data.response).toBe('');

    const docCall = r.toolCalls.find((c) => c.toolName === 'add_document')!;
    expect(docCall).toBeDefined();
    expect(docCall.parameters.content).toContain('Failed:');
    expect(docCall.parameters.content).toMatch(/Permission denied/);
  });

  it('fails and writes a failure report when the agent never started (recorded in _stepErrors)', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Run diagnostics', workspace: 'diag' },
      agent: () => ({ fail: new Error('WorkspaceSpawnError: container failed to register') }),
    });
    expect(r.terminalStatus).toBe('failed');
    expect(r.nextNode).toBe('error_handler');
    expect(r.state.data.error).toMatch(/WorkspaceSpawnError/);
    expect(r.state.data.response).toBe('');
    expect(r.state.data.workspaceId).toBe('');

    const docCall = r.toolCalls.find((c) => c.toolName === 'add_document')!;
    expect(docCall.parameters.content).toContain('Failed:');
    expect(docCall.parameters.content).toContain('WorkspaceSpawnError');
  });

  it('fails and writes a failure report when the agent gives empty output (never a success)', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Check logs', workspace: 'logs' },
      agent: () => ({ output: '   \n\t  ' }),
    });
    expect(r.terminalStatus).toBe('failed');
    expect(r.nextNode).toBe('error_handler');
    expect(r.state.data.error).toMatch(/no output/i);
    expect(r.state.data.response).toBe('');
    expect(r.state.data.workspaceId).toBe('');

    const docCall = r.toolCalls.find((c) => c.toolName === 'add_document')!;
    expect(docCall.parameters.content).toContain('Failed:');
    expect(docCall.parameters.content).toMatch(/no output/i);
  });

  it('fails when saving the report via add_document fails', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Check status', workspace: 'status' },
      addDocument: () => {
        throw new Error('Library API 503 Service Unavailable');
      },
    });
    expect(r.terminalStatus).toBe('failed');
    expect(r.nextNode).toBe('error_handler');
    expect(r.state.data.error).toMatch(/Could not save report.*503/);
    expect(r.state.data.response).toBe('');
  });
});
