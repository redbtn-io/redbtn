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
          workspaceId: String(resolveValue(step.config.workspaceId, state) || ''),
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

    const schema = GRAPH.inputSchema as Any[];
    expect(schema.map((f) => f.key)).toEqual([
      'task',
      'where',
      'use',
      'neuronId',
      'openPullRequest',
      'libraryId',
    ]);
    const fields = Object.fromEntries(schema.map((f) => [f.key, f]));
    expect(fields.task).toMatchObject({ type: 'textarea', required: true });
    expect(fields.where).toMatchObject({
      type: 'workspace',
      label: 'Where should it work?',
      required: false,
    });
    expect(fields.use).toMatchObject({ type: 'environments', required: false });
    expect(fields.repo).toBeUndefined();
    expect(fields.branch).toBeUndefined();
    expect(fields.workspace).toBeUndefined();
    expect(fields.neuronId).toMatchObject({ type: 'neuron', required: false });
    expect(fields.openPullRequest).toMatchObject({
      type: 'select',
      options: ['yes', 'no'],
      default: 'yes',
      required: false,
      advanced: true,
    });
    expect(fields.libraryId).toMatchObject({ type: 'library', required: false, advanced: true });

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
  it('keeps no-use reports unchanged and includes actual usage beside the agent’s change summary', async () => {
    const input = { task: 'Playtest' };
    const normal = await simulateRunAgent({ input });
    expect(normal.state.data.outcome.body).not.toContain('Environments used');
    expect(normal.state.data.outcome.metadata.environments).toBeUndefined();
    const used = [{ environment: 'PC [env_a]', operations: ['desktop_click', 'write_file game.log'] }];
    const result = await simulateRunAgent({ input, agent: ({ state }) => {
      state.data._environmentUsage = used;
      return { output: 'PC — removed the test folder.' };
    } });
    expect(result.state.data.outcome.body).toContain('PC [env_a] — attempted desktop_click, write_file game.log');
    expect(result.state.data.outcome.body).toContain('removed the test folder');
    expect(result.state.data.outcome.metadata.environments).toEqual(used);
  });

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
    expect(docCall.parameters.metadata).not.toHaveProperty('prUrl');
    expect(docCall.parameters.metadata.prUrls).toEqual(['https://github.com/Acme/web/pull/42']);
    expect(docCall.parameters.content.split('## Report')[0]).not.toContain('pull/7');
    expect(docCall.parameters.content).toContain('trace.csv');
    expect(docCall.parameters.content).toContain('doc_csv');

    // Workspace binding cleared at end.
    expect(r1.state.data.workspaceId).toBeUndefined();
    expect(r1.state.data.ws).toBeUndefined();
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

  it('with empty where (or no where and no legacy keys): starts fresh in Fresh runs with branch mode and unique key per run', async () => {
    const r1 = await simulateRunAgent({
      runId: 'run_2001_fresh_a',
      input: {
        task: 'Check site uptime',
        _automation: { automationId: 'auto_99', name: 'Hourly Uptime Check' },
      },
    });
    const r2 = await simulateRunAgent({
      runId: 'run_2002_fresh_b',
      input: {
        task: 'Check site uptime',
        where: '   ',
        _automation: { automationId: 'auto_99', name: 'Hourly Uptime Check' },
      },
    });

    for (const r of [r1, r2]) {
      expect(r.terminalStatus).toBe('completed');
      expect(r.toolCalls[0]).toEqual({
        toolName: 'workspace_by_name',
        parameters: { name: 'Fresh runs' },
      });
      expect(r.neuronCalls[0].workspaceMode).toBe('branch');
      expect(r.neuronCalls[0].tools).not.toContain('workspace_ship');
      expect(r.neuronCalls[0].systemPrompt).toContain('Fresh runs');
      expect(r.neuronCalls[0].systemPrompt).toMatch(/not kept/i);
      expect(r.neuronCalls[0].systemPrompt).toMatch(/no repository/i);
    }
    expect(r1.neuronCalls[0].checkoutKey).not.toBe(r2.neuronCalls[0].checkoutKey);
    expect(r1.neuronCalls[0].checkoutKey).toMatch(/^run-/);
  });

  it('where = new:<name>: creates or reuses repo-less workspace in exclusive mode and keeps files', async () => {
    const r = await simulateRunAgent({
      input: { task: 'Keep research notes', where: 'new:research-notes', openPullRequest: 'yes' },
    });
    expect(r.terminalStatus).toBe('completed');
    expect(r.toolCalls[0]).toEqual({
      toolName: 'workspace_by_name',
      parameters: { name: 'research-notes' },
    });
    expect(r.neuronCalls[0].workspaceMode).toBe('exclusive');
    expect(r.neuronCalls[0].checkoutKey).toBe('trunk');
    expect(r.neuronCalls[0].tools).not.toContain('workspace_ship');
    expect(r.neuronCalls[0].systemPrompt).toContain('research-notes');
    expect(r.neuronCalls[0].systemPrompt).toMatch(/saved for the next run/i);
  });

  it('where = repo:<owner>/<name>@<branch> and repo:<owner>/<name> (default main): uses workspace_for_repo in branch mode', async () => {
    const withBranch = await simulateRunAgent({
      runId: 'run_3001_repo_a',
      input: { task: 'Fix bug', where: 'repo:redbtn-io/redbtn@release/v2', openPullRequest: 'yes' },
    });
    expect(withBranch.terminalStatus).toBe('completed');
    expect(withBranch.toolCalls[0]).toEqual({
      toolName: 'workspace_for_repo',
      parameters: { repo: 'redbtn-io/redbtn', branch: 'release/v2', name: '' },
    });
    expect(withBranch.neuronCalls[0].workspaceMode).toBe('branch');
    expect(withBranch.neuronCalls[0].checkoutKey).toMatch(/^run-/);
    expect(withBranch.neuronCalls[0].tools).toContain('workspace_ship');
    expect(withBranch.neuronCalls[0].systemPrompt).toContain('https://github.com/redbtn-io/redbtn.git');
    expect(withBranch.neuronCalls[0].systemPrompt).toContain('release/v2');

    const defaultMain = await simulateRunAgent({
      runId: 'run_3002_repo_b',
      input: { task: 'Audit code', where: 'repo:redbtn-io/rednote', openPullRequest: 'no' },
    });
    expect(defaultMain.terminalStatus).toBe('completed');
    expect(defaultMain.toolCalls[0]).toEqual({
      toolName: 'workspace_for_repo',
      parameters: { repo: 'redbtn-io/rednote', branch: 'main', name: '' },
    });
    expect(defaultMain.neuronCalls[0].workspaceMode).toBe('branch');
    expect(defaultMain.neuronCalls[0].checkoutKey).not.toBe(withBranch.neuronCalls[0].checkoutKey);
    expect(defaultMain.neuronCalls[0].tools).not.toContain('workspace_ship');
    expect(defaultMain.neuronCalls[0].systemPrompt).toContain('base branch main');
    expect(defaultMain.neuronCalls[0].systemPrompt).toMatch(/does not open a pull request/i);
  });

  it('where = workspace:<name>: never creates, keeps files when repo-less, and runs as a repo run when it has a repository', async () => {
    // Existing workspace without a repository.
    const noRepo = await simulateRunAgent({
      input: { task: 'Append metrics', where: 'workspace:team-notes' },
      workspaceByName: (p) => ({
        workspaceId: 'ws_notes_1',
        name: p.name,
        gitRepoUrl: null,
        gitBranch: 'main',
        created: false,
      }),
    });
    expect(noRepo.terminalStatus).toBe('completed');
    expect(noRepo.toolCalls[0]).toEqual({
      toolName: 'workspace_by_name',
      parameters: { name: 'team-notes', create: false },
    });
    expect(noRepo.neuronCalls[0].workspaceMode).toBe('exclusive');
    expect(noRepo.neuronCalls[0].checkoutKey).toBe('trunk');
    expect(noRepo.neuronCalls[0].tools).not.toContain('workspace_ship');
    expect(noRepo.neuronCalls[0].systemPrompt).toMatch(/saved for the next run/i);

    // Existing workspace WITH a repository: branch mode, unique key, PR allowed,
    // and agent prompt reflects the opened workspace's real repo and base branch.
    const withRepoA = await simulateRunAgent({
      runId: 'run_4001_ws_repo_a',
      input: { task: 'Ship fix', where: 'workspace:my-tv-copy', openPullRequest: 'yes' },
      workspaceByName: () => ({
        workspaceId: 'ws_tv_1',
        name: 'my-tv-copy',
        gitRepoUrl: 'https://github.com/redbtn-io/redtv.git',
        gitBranch: 'beta',
        created: false,
      }),
    });
    const withRepoB = await simulateRunAgent({
      runId: 'run_4002_ws_repo_b',
      input: { task: 'Ship fix', where: 'workspace:my-tv-copy', openPullRequest: 'no' },
      workspaceByName: () => ({
        workspaceId: 'ws_tv_1',
        name: 'my-tv-copy',
        gitRepoUrl: 'https://github.com/redbtn-io/redtv.git',
        gitBranch: 'beta',
        created: false,
      }),
    });
    expect(withRepoA.terminalStatus).toBe('completed');
    expect(withRepoA.toolCalls[0]).toEqual({
      toolName: 'workspace_by_name',
      parameters: { name: 'my-tv-copy', create: false },
    });
    expect(withRepoA.neuronCalls[0].workspaceMode).toBe('branch');
    expect(withRepoA.neuronCalls[0].checkoutKey).not.toBe(withRepoB.neuronCalls[0].checkoutKey);
    expect(withRepoA.neuronCalls[0].tools).toContain('workspace_ship');
    expect(withRepoA.neuronCalls[0].systemPrompt).toContain('https://github.com/redbtn-io/redtv.git');
    expect(withRepoA.neuronCalls[0].systemPrompt).toContain('beta');
    expect(withRepoA.neuronCalls[0].systemPrompt).toContain('workspace_ship');
    expect(withRepoB.neuronCalls[0].tools).not.toContain('workspace_ship');
    expect(withRepoB.neuronCalls[0].systemPrompt).toMatch(/does not open a pull request/i);

    const docCall = withRepoA.toolCalls.find((c) => c.toolName === 'add_document')!;
    expect(docCall.parameters.metadata.repo).toBe('https://github.com/redbtn-io/redtv.git');

    // Missing workspace returns NOT_FOUND and fails without running the agent.
    const missing = await simulateRunAgent({
      input: { task: 'Inspect workspace', where: 'workspace:missing-ws' },
      workspaceByName: () => {
        throw new Error("There is no workspace named 'missing-ws'.");
      },
    });
    expect(missing.terminalStatus).toBe('failed');
    expect(missing.nextNode).toBe('error_handler');
    expect(missing.neuronCalls).toHaveLength(0);
    expect(missing.state.data.error).toContain("There is no workspace named 'missing-ws'.");
  });

  it('tells the agent what was really opened, never contradicting the opened workspace', async () => {
    // Even with new:<name>, if that name already belongs to a repo workspace,
    // the agent is told the real repo, branch, mode, and PR rules.
    const r = await simulateRunAgent({
      input: { task: 'Check status', where: 'new:existing-repo-ws', openPullRequest: 'yes' },
      workspaceByName: () => ({
        workspaceId: 'ws_real_repo',
        name: 'existing-repo-ws',
        gitRepoUrl: 'https://github.com/redbtn-io/redbtn.git',
        gitBranch: 'beta',
        created: false,
      }),
    });
    expect(r.terminalStatus).toBe('completed');
    expect(r.neuronCalls[0].workspaceMode).toBe('branch');
    expect(r.neuronCalls[0].tools).toContain('workspace_ship');
    expect(r.neuronCalls[0].systemPrompt).toContain('https://github.com/redbtn-io/redbtn.git');
    expect(r.neuronCalls[0].systemPrompt).toContain('base branch beta');

    // If an explicit empty where is supplied alongside stale legacy keys,
    // where wins and starts fresh.
    const explicitFresh = await simulateRunAgent({
      input: { task: 'Fresh task', where: '', repo: 'stale/repo', workspace: 'stale-ws' },
    });
    expect(explicitFresh.toolCalls[0]).toEqual({
      toolName: 'workspace_by_name',
      parameters: { name: 'Fresh runs' },
    });
    expect(explicitFresh.neuronCalls[0].workspaceMode).toBe('branch');
  });

  it('rejects invalid where values as input errors without opening any workspace', async () => {
    const badValues: Any[] = [
      'redbtn-io/redbtn',
      'my-workspace',
      'unknown:thing',
      'new:',
      'new:   ',
      `new:${'a'.repeat(101)}`,
      'workspace:',
      'workspace:   ',
      `workspace:${'a'.repeat(101)}`,
      'repo:',
      'repo:justname',
      'repo:a/b/c',
      'repo:https://github.com/a/b',
      'repo:../etc',
      'repo:acme/web@',
      'repo:acme/web@bad branch',
      'repo:acme/web@a..b',
      123,
      { repo: 'acme/web' },
    ];
    for (const bad of badValues) {
      const r = await simulateRunAgent({ input: { task: 'Do something', where: bad } });
      expect(r.terminalStatus, String(bad)).toBe('failed');
      expect(r.nextNode, String(bad)).toBe('error_handler');
      expect(r.toolCalls, String(bad)).toHaveLength(0);
      expect(r.neuronCalls, String(bad)).toHaveLength(0);
      expect(r.state.data.error, String(bad)).toMatch(/Invalid 'where' value/i);
    }
  });

  it('keeps legacy saved inputs with repo + workspace working and refuses a mismatch cleanly', async () => {
    const ok = await simulateRunAgent({
      input: { task: 'Run tests', repo: 'redbtn-io/redtv', branch: 'beta', workspace: 'x' },
    });
    expect(ok.terminalStatus).toBe('completed');
    expect(ok.toolCalls[0]).toEqual({
      toolName: 'workspace_for_repo',
      parameters: { repo: 'redbtn-io/redtv', branch: 'beta', name: 'x' },
    });

    const mismatch = await simulateRunAgent({
      input: { task: 'Run tests', repo: 'redbtn-io/rednote', branch: 'main', workspace: 'x' },
      workspaceForRepo: () => {
        throw new Error(
          "The workspace 'x' belongs to redbtn-io/redtv (beta), not redbtn-io/rednote (main). Choose one of them.",
        );
      },
    });
    expect(mismatch.terminalStatus).toBe('failed');
    expect(mismatch.nextNode).toBe('error_handler');
    expect(mismatch.neuronCalls).toHaveLength(0);
    expect(mismatch.state.data.error).toContain(
      "The workspace 'x' belongs to redbtn-io/redtv (beta), not redbtn-io/rednote (main). Choose one of them.",
    );
    const docCall = mismatch.toolCalls.find((c) => c.toolName === 'add_document')!;
    expect(docCall.parameters.metadata.repo).toBeNull();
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
    expect(r.state.data.workspaceId).toBeUndefined();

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
    expect(r.state.data.workspaceId).toBeUndefined();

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

it('opens a named multi-repository workspace in branch mode and reports PRs in ship order', async () => {
  const repos = [
    { url: 'https://github.com/a/app', branch: 'dev', path: 'app' },
    { url: 'https://github.com/b/api', branch: 'main', path: 'api' },
  ];
  const prUrls = ['https://github.com/b/api/pull/2', 'https://github.com/a/app/pull/8'];
  const result = await simulateRunAgent({
    input: { where: 'workspace:team', task: 'Update both', openPullRequest: 'yes' },
    workspaceByName: () => ({ workspaceId: 'ws_team', name: 'team', repos }),
    agent: () => ({ output: 'Done', shippedPrs: prUrls }),
  });
  expect(result.neuronCalls[0].workspaceMode).toBe('branch');
  expect(result.neuronCalls[0].tools).toContain('workspace_ship');
  expect(result.neuronCalls[0].systemPrompt).toContain('mergeOrder');
  expect(result.state.data.outcome).toMatchObject({ prUrls, prUrl: prUrls[0] });
});

it('keeps the original singleton task prompt and refers to the list only for multiple repositories', () => {
  const prompt = WORKSPACE_TASK_GRAPH.nodes[0].config.steps.find((s: Any) => s.type === 'neuron').config.systemPrompt;
  const input = { repo: 'https://github.com/a/app.git', baseBranch: 'beta' };
  const single = renderTemplate(prompt, { data: { input } });
  expect(single).toContain('Repository: https://github.com/a/app.git (base branch beta), checked out at /workspace on your own branch.');
  expect(single).not.toContain('repository list');
  expect(renderTemplate(prompt, { data: { input: { repos: [{}, {}] } } })).toContain('repository list');
});
