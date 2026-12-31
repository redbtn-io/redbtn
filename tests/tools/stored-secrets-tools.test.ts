import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SECRET_SET_MARK } from '../../src/lib/utils/stored-secrets';
import type { NativeToolContext } from '../../src/lib/tools/native-registry';

import listAutomationsTool from '../../src/lib/tools/native/list-automations';
import getAutomationTool from '../../src/lib/tools/native/get-automation';
import updateAutomationTool from '../../src/lib/tools/native/update-automation';
import triggerAutomationTool from '../../src/lib/tools/native/trigger-automation';
import listGraphsTool from '../../src/lib/tools/native/list-graphs';
import getGraphTool from '../../src/lib/tools/native/get-graph';
import getGraphCompileLogTool from '../../src/lib/tools/native/get-graph-compile-log';
import updateGraphTool from '../../src/lib/tools/native/update-graph';
import graphPatchTool from '../../src/lib/tools/native/graph-patch';
import listNodesTool from '../../src/lib/tools/native/list-nodes';
import getNodeTool from '../../src/lib/tools/native/get-node';
import updateNodeTool from '../../src/lib/tools/native/update-node';
import nodePatchTool from '../../src/lib/tools/native/node-patch';
import updateNeuronTool from '../../src/lib/tools/native/update-neuron';
import updateStreamTool from '../../src/lib/tools/native/update-stream';
import getStreamSessionTool from '../../src/lib/tools/native/get-stream-session';
import listStreamSessionsTool from '../../src/lib/tools/native/list-stream-sessions';
import redrunGetEnvTool from '../../src/lib/tools/native/redrun-get-env';
import redrunSetEnvTool from '../../src/lib/tools/native/redrun-set-env';
import redrunDeployTool from '../../src/lib/tools/native/redrun-deploy';
import getGlobalStateTool from '../../src/lib/tools/native/get-global-state';
import listGlobalStateTool from '../../src/lib/tools/native/list-global-state';
import getGlobalSchemaTool from '../../src/lib/tools/native/get-global-schema';
import setGlobalStateTool from '../../src/lib/tools/native/set-global-state';
import statePatchTool from '../../src/lib/tools/native/state-patch';
import stateAtomicTool from '../../src/lib/tools/native/state-atomic';
import getStateRecordTool from '../../src/lib/tools/native/get-state-record';
import queryStateRecordsTool from '../../src/lib/tools/native/query-state-records';
import createStateRecordTool from '../../src/lib/tools/native/create-state-record';
import updateStateRecordTool from '../../src/lib/tools/native/update-state-record';
import taskGetTool from '../../src/lib/tools/native/task-get';
import taskListTool from '../../src/lib/tools/native/task-list';
import taskUpdateTool from '../../src/lib/tools/native/task-update';
import taskCompleteTool from '../../src/lib/tools/native/task-complete';
import getRunTool from '../../src/lib/tools/native/get-run';
import getRunLogsTool from '../../src/lib/tools/native/get-run-logs';
import getConversationTool from '../../src/lib/tools/native/get-conversation';
import listConversationsTool from '../../src/lib/tools/native/list-conversations';
import getConversationMetadataTool from '../../src/lib/tools/native/get-conversation-metadata';
import getConversationSummaryTool from '../../src/lib/tools/native/get-conversation-summary';
import getMessagesTool from '../../src/lib/tools/native/get-messages';
import getDocumentTool from '../../src/lib/tools/native/get-document';
import listDocumentsTool from '../../src/lib/tools/native/list-documents';
import listLibrariesTool from '../../src/lib/tools/native/list-libraries';
import searchDocumentsTool from '../../src/lib/tools/native/search-documents';
import searchAllLibrariesTool from '../../src/lib/tools/native/search-all-libraries';
import updateDocumentTool from '../../src/lib/tools/native/update-document';
import updateLibraryTool from '../../src/lib/tools/native/update-library';
import readComponentEventsTool from '../../src/lib/tools/native/read-component-events';
import workspaceGetTool from '../../src/lib/tools/native/workspace-get';
import workspaceByNameTool from '../../src/lib/tools/native/workspace-by-name';
import workspaceForRepoTool from '../../src/lib/tools/native/workspace-for-repo';
import getWorkspaceTaskTool from '../../src/lib/tools/native/get-workspace-task';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;

const S = {
  webhookSecret: 'whsec-unique-val-101',
  webhookRot: 'whrot-unique-val-102',
  token: 'tok-unique-val-103',
  apiKey: 'key-unique-val-104',
  headerAuth: 'hdr-bearer-val-105',
  headerKey: 'hdr-apikey-val-106',
  headerPass: 'hdr-pass-val-107',
  urlPass: 'url-pass-val-108',
  urlQueryToken: 'url-qtok-val-109',
  envSecret: 'env-secret-val-110',
  envNormal: 'env-plain-val-111',
  schemaSecret: 'schema-pass-val-112',
  pemBody: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwUniquePemVal113',
};

const ALL_SECRET_STRINGS = Object.values(S);

function makeAllSecretsFixture(): AnyObj {
  return {
    triggers: [
      {
        id: 'trg_wh',
        type: 'webhook',
        config: {
          path: '/hooks/in',
          secret: S.webhookSecret,
          secrets: [
            S.webhookRot,
            { id: 'rot_a', value: S.webhookRot, active: true, createdAt: '2026-01-01T00:00:00Z' },
          ],
          headers: {
            Authorization: `Bearer ${S.headerAuth}`,
            'X-Api-Key': S.headerKey,
            'X-Password': S.headerPass,
            'Content-Type': 'application/json',
          },
          callbackUrl: `https://svc:${S.urlPass}@api.example.test/hook?token=${S.urlQueryToken}&mode=sync`,
        },
      },
    ],
    token: S.token,
    apiKey: S.apiKey,
    privateKey: `-----BEGIN PRIVATE KEY-----\n${S.pemBody}\n-----END PRIVATE KEY-----`,
    env: {
      SERVICE_SECRET: S.envSecret,
      APP_STAGE: S.envNormal,
    },
    inputSchema: [
      { key: 'opaqueSlot', type: 'password' },
      { key: 'label', type: 'string' },
    ],
    defaultInput: {
      opaqueSlot: S.schemaSecret,
      label: 'safe-label',
    },
  };
}

function makeRichTextWithSecrets(): string {
  return [
    `Webhook secret=${S.webhookSecret}`,
    `Authorization: Bearer ${S.headerAuth}`,
    `api_key=${S.apiKey}`,
    `https://svc:${S.urlPass}@api.example.test/path?token=${S.urlQueryToken}`,
    `-----BEGIN PRIVATE KEY-----\n${S.pemBody}\n-----END PRIVATE KEY-----`,
  ].join('\n');
}

function assertNoSecretLeaks(text: string, secrets: string[] = ALL_SECRET_STRINGS): void {
  for (const secret of secrets) {
    expect(text).not.toContain(secret);
  }
  expect(text).toContain(SECRET_SET_MARK);
}

function makeCtx(extraState: AnyObj = {}): NativeToolContext {
  return {
    runId: 'run_test_1',
    nodeId: 'node_test_1',
    state: {
      userId: 'user_1',
      authToken: 'ctx-auth-tok',
      conversationId: 'conv_test_1',
      ...extraState,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Native tools — masking all secret kinds across every stored-document read tool', () => {
  let originalFetch: typeof globalThis.fetch;
  let origWebapp: string | undefined;
  let origRedrunUrl: string | undefined;
  let origRedrunKey: string | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    origWebapp = process.env.WEBAPP_URL;
    origRedrunUrl = process.env.REDRUN_API_URL;
    origRedrunKey = process.env.REDRUN_API_KEY;
    process.env.WEBAPP_URL = 'http://webapp.test';
    process.env.REDRUN_API_URL = 'http://redrun.test';
    process.env.REDRUN_API_KEY = 'rr-internal-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (origWebapp === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = origWebapp;
    if (origRedrunUrl === undefined) delete process.env.REDRUN_API_URL;
    else process.env.REDRUN_API_URL = origRedrunUrl;
    if (origRedrunKey === undefined) delete process.env.REDRUN_API_KEY;
    else process.env.REDRUN_API_KEY = origRedrunKey;
    vi.restoreAllMocks();
  });

  it('list_automations returns only chooser summary fields and hides trigger configs/secrets; get_automation returns masked details', async () => {
    const rich = makeAllSecretsFixture();
    const fullDoc = {
      automationId: 'auto_1',
      name: 'Webhook Runner',
      description: `Calls https://svc:${S.urlPass}@api.example.test/hook?token=${S.urlQueryToken}`,
      status: 'active',
      isEnabled: true,
      lastRunAt: '2026-06-01T10:00:00Z',
      secretNames: ['SERVICE_SECRET'],
      ...rich,
      triggers: [
        ...rich.triggers,
        { id: 'trg_cron', type: 'schedule', config: { cron: '0 * * * *' } },
        { id: 'trg_wh2', type: 'webhook', config: { secret: S.webhookSecret } },
      ],
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/automations/auto_1')) {
        return jsonResponse({ automation: fullDoc });
      }
      return jsonResponse({ automations: [fullDoc] });
    }) as unknown as typeof globalThis.fetch;

    const listRes = await listAutomationsTool.handler({}, makeCtx());
    expect(listRes.isError).toBeFalsy();
    const listText = listRes.content[0].text;
    assertNoSecretLeaks(listText, [S.urlPass, S.urlQueryToken, S.webhookSecret, S.headerAuth, S.apiKey]);
    const listBody = JSON.parse(listText);
    expect(listBody.automations).toEqual([
      {
        automationId: 'auto_1',
        name: 'Webhook Runner',
        description: `Calls https://${SECRET_SET_MARK}@api.example.test/hook?token=${SECRET_SET_MARK}`,
        status: 'active',
        triggerTypes: ['webhook', 'schedule'],
        lastRunAt: '2026-06-01T10:00:00Z',
      },
    ]);
    // Full details are NOT returned by list_automations
    expect(listBody.automations[0].triggers).toBeUndefined();
    expect(listBody.automations[0].defaultInput).toBeUndefined();
    expect(listBody.automations[0].env).toBeUndefined();

    // Details are returned by get_automation, with every secret kind replaced by '[set]'
    const getRes = await getAutomationTool.handler({ automationId: 'auto_1' }, makeCtx());
    expect(getRes.isError).toBeFalsy();
    const getText = getRes.content[0].text;
    assertNoSecretLeaks(getText);
    const getBody = JSON.parse(getText);
    expect(getBody.automation.secretNames).toEqual(['SERVICE_SECRET']);
    expect(getBody.automation.triggers[0].config.secret).toBe(SECRET_SET_MARK);
    expect(getBody.automation.triggers[0].config.headers.Authorization).toBe(SECRET_SET_MARK);
    expect(getBody.automation.triggers[0].config.headers['Content-Type']).toBe('application/json');
    expect(getBody.automation.defaultInput).toEqual({
      opaqueSlot: SECRET_SET_MARK,
      label: 'safe-label',
    });
    expect(getBody.automation.env).toEqual({
      SERVICE_SECRET: SECRET_SET_MARK,
      APP_STAGE: SECRET_SET_MARK,
    });
  });

  it('masks all secret kinds in trigger_automation, list_graphs, get_graph, get_graph_compile_log, list_nodes, get_node', async () => {
    const rich = makeAllSecretsFixture();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/trigger')) {
        return jsonResponse({
          mode: 'stream',
          sessionId: 'sess_t1',
          streamId: 'st_1',
          wsUrl: `wss://svc:${S.urlPass}@stream.example.test/ws?token=${S.urlQueryToken}`,
          session: rich,
        });
      }
      if (url.includes('/compile-log')) {
        return jsonResponse({
          logs: [{ level: 'info', message: makeRichTextWithSecrets(), detail: rich }],
          lastCompiledAt: '2026-06-01T00:00:00Z',
        });
      }
      if (url.includes('/api/v1/graphs/g1')) {
        return jsonResponse({ graph: { graphId: 'g1', name: 'G1', nodes: [{ id: 'n1', config: rich }], ...rich } });
      }
      if (url.includes('/api/v1/graphs')) {
        return jsonResponse({
          graphs: [
            {
              graphId: 'g1',
              name: 'G1',
              description: makeRichTextWithSecrets(),
              ...rich,
            },
          ],
        });
      }
      if (url.includes('/api/nodes/n1')) {
        return jsonResponse({ nodeId: 'n1', name: 'N1', steps: [{ type: 'tool', config: rich }], ...rich });
      }
      if (url.includes('/api/nodes')) {
        return jsonResponse({
          nodes: [{ nodeId: 'n1', name: 'N1', description: makeRichTextWithSecrets(), ...rich }],
          total: 1,
        });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof globalThis.fetch;

    const results: Array<{ res: Awaited<ReturnType<typeof getGraphTool.handler>>; subset?: string[] }> = [
      { res: await triggerAutomationTool.handler({ automationId: 'auto_1', wait: false }, makeCtx()) },
      {
        res: await listGraphsTool.handler({}, makeCtx()),
        subset: [S.webhookSecret, S.headerAuth, S.apiKey, S.urlPass, S.urlQueryToken, S.pemBody],
      },
      { res: await getGraphTool.handler({ graphId: 'g1' }, makeCtx()) },
      { res: await getGraphCompileLogTool.handler({ graphId: 'g1' }, makeCtx()) },
      { res: await listNodesTool.handler({}, makeCtx()) },
      { res: await getNodeTool.handler({ nodeId: 'n1' }, makeCtx()) },
    ];

    for (const { res, subset } of results) {
      expect(res.isError).toBeFalsy();
      assertNoSecretLeaks(res.content[0].text, subset);
    }
  });

  it('masks all secret kinds in get_stream_session, list_stream_sessions, redrun_get_env, redrun_deploy', async () => {
    const rich = makeAllSecretsFixture();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/streams/s1/sessions/sess_1')) {
        return jsonResponse({ session: { sessionId: 'sess_1', streamId: 's1', status: 'active', ...rich } });
      }
      if (url.includes('/api/v1/streams/s1/sessions')) {
        return jsonResponse({ sessions: [{ sessionId: 'sess_1', streamId: 's1', status: 'active', ...rich }] });
      }
      if (url.includes('http://redrun.test/api/workspaces/ws_env')) {
        return jsonResponse({
          name: 'App Workspace',
          buildState: 'built',
          appRuntime: {
            status: 'running',
            exposedUrl: `https://svc:${S.urlPass}@app.example.test/?token=${S.urlQueryToken}`,
          },
          appConfig: {
            env: {
              WEBHOOK_SECRET: S.webhookSecret,
              API_TOKEN: S.token,
              PORT: S.envNormal,
              EMPTY: '',
            },
          },
        });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof globalThis.fetch;

    const sessOne = await getStreamSessionTool.handler({ sessionId: 'sess_1', streamId: 's1' }, makeCtx());
    expect(sessOne.isError).toBeFalsy();
    assertNoSecretLeaks(sessOne.content[0].text);

    const sessList = await listStreamSessionsTool.handler({ streamId: 's1' }, makeCtx());
    expect(sessList.isError).toBeFalsy();
    assertNoSecretLeaks(sessList.content[0].text);

    const envRes = await redrunGetEnvTool.handler({ workspaceId: 'ws_env' }, makeCtx());
    expect(envRes.isError).toBeFalsy();
    assertNoSecretLeaks(envRes.content[0].text, [S.webhookSecret, S.token, S.envNormal]);
    expect(JSON.parse(envRes.content[0].text)).toEqual({
      workspaceId: 'ws_env',
      name: 'App Workspace',
      env: {
        WEBHOOK_SECRET: SECRET_SET_MARK,
        API_TOKEN: SECRET_SET_MARK,
        PORT: SECRET_SET_MARK,
        EMPTY: '',
      },
      keyCount: 4,
    });
  });

  it('masks all secret kinds in get_global_state, list_global_state, get_global_schema, get_state_record, query_state_records, create_state_record, state_atomic(read)', async () => {
    const rich = makeAllSecretsFixture();
    const schema = {
      type: 'object',
      properties: {
        customField: { type: 'string', format: 'password', default: S.schemaSecret, examples: [S.token] },
        title: { type: 'string' },
      },
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('?details=schema')) {
        return jsonResponse({
          schemaId: 'sch_1',
          schemaMode: 'strict',
          schemaByKey: { cfg: 'sch_1' },
          schemaCatalog: { sch_1: { name: 'Cfg', description: 'Config', schema } },
        });
      }
      if (url.includes('/values/cfg/atomic')) {
        return jsonResponse({
          found: true,
          value: { customField: S.schemaSecret, ...rich },
          schema,
          version: 2,
          holder: 'lease-holder-1',
        });
      }
      if (url.includes('/values/cfg')) {
        return jsonResponse({ value: { customField: S.schemaSecret, ...rich }, schema });
      }
      if (url.includes('/values')) {
        return jsonResponse({ values: { cfg: { customField: S.schemaSecret, ...rich } }, schema });
      }
      if (url.includes('/records/query')) {
        return jsonResponse({ records: [{ recordId: 'rec_1', data: rich }], count: 1, hasMore: false });
      }
      if (url.includes('/records/rec_1')) {
        return jsonResponse({ record: { recordId: 'rec_1', data: rich } });
      }
      if (url.includes('/records')) {
        return jsonResponse({ record: { recordId: 'rec_2', data: rich } });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof globalThis.fetch;

    const getState = await getGlobalStateTool.handler({ namespace: 'ns', key: 'cfg' }, makeCtx());
    expect(getState.isError).toBeFalsy();
    assertNoSecretLeaks(getState.content[0].text);
    expect(JSON.parse(getState.content[0].text).value.customField).toBe(SECRET_SET_MARK);

    const listState = await listGlobalStateTool.handler({ namespace: 'ns', maxValueBytes: 0, maxTotalBytes: 0 }, makeCtx());
    expect(listState.isError).toBeFalsy();
    assertNoSecretLeaks(listState.content[0].text);

    const getSch = await getGlobalSchemaTool.handler({ namespace: 'ns', key: 'cfg' }, makeCtx());
    expect(getSch.isError).toBeFalsy();
    assertNoSecretLeaks(getSch.content[0].text, [S.schemaSecret, S.token]);

    const atomicRead = await stateAtomicTool.handler({ namespace: 'ns', key: 'cfg', op: 'read' }, makeCtx());
    expect(atomicRead.isError).toBeFalsy();
    assertNoSecretLeaks(atomicRead.content[0].text);
    expect(JSON.parse(atomicRead.content[0].text).holder).toBe('lease-holder-1');

    const getRec = await getStateRecordTool.handler({ namespace: 'ns', recordId: 'rec_1' }, makeCtx());
    expect(getRec.isError).toBeFalsy();
    assertNoSecretLeaks(getRec.content[0].text);

    const queryRec = await queryStateRecordsTool.handler({ namespace: 'ns' }, makeCtx());
    expect(queryRec.isError).toBeFalsy();
    assertNoSecretLeaks(queryRec.content[0].text);

    const createRec = await createStateRecordTool.handler({ namespace: 'ns', data: rich }, makeCtx());
    expect(createRec.isError).toBeFalsy();
    assertNoSecretLeaks(createRec.content[0].text);
  });

  it('masks all secret kinds in task_get, task_list, get_run, get_run_logs, conversations, libraries/documents, read_component_events', async () => {
    const rich = makeAllSecretsFixture();
    const richText = makeRichTextWithSecrets();
    const tasks = [
      {
        taskId: 'task_1',
        status: 'in_progress',
        subject: `Check https://svc:${S.urlPass}@api.example.test/check?token=${S.urlQueryToken}`,
        description: richText,
        result: rich,
        createdAt: '2026-06-01T00:00:00Z',
      },
    ];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/state/namespaces/')) {
        return jsonResponse({ value: { tasks } });
      }
      if (url.includes('/api/v1/runs/run_1/logs')) {
        return jsonResponse({ logs: [{ level: 'info', message: richText, metadata: rich }] });
      }
      if (url.includes('/api/v1/runs/run_1/component-event')) {
        return jsonResponse({ events: [{ componentId: 'c1', payload: rich }] });
      }
      if (url.includes('/api/v1/runs/run_1')) {
        return jsonResponse({ runId: 'run_1', status: 'completed', input: rich, output: rich });
      }
      if (url.includes('/conversations/conv_1/summary')) {
        return jsonResponse({ summary: richText, executiveSummary: richText, trailingSummary: richText });
      }
      if (url.includes('/conversations/conv_1/messages')) {
        return jsonResponse({ messages: [{ id: 'm1', role: 'user', content: richText, metadata: rich }], hasMore: false });
      }
      if (url.includes('/conversations/conv_1')) {
        return jsonResponse({
          conversation: {
            id: 'conv_1',
            title: `Chat https://svc:${S.urlPass}@api.example.test/?token=${S.urlQueryToken}`,
            metadata: rich,
            messages: [{ id: 'm1', content: richText }],
          },
        });
      }
      if (url.includes('/conversations?')) {
        return jsonResponse({
          conversations: [{ id: 'conv_1', title: richText, metadata: rich }],
          total: 1,
        });
      }
      if (url.includes('/libraries/lib_1/documents/doc_1/full')) {
        return jsonResponse({ content: richText, metadata: rich });
      }
      if (url.includes('/libraries/lib_1/documents/doc_1')) {
        return jsonResponse({ document: { documentId: 'doc_1', title: richText, metadata: rich } });
      }
      if (url.includes('/libraries/lib_1/search')) {
        return jsonResponse({
          results: [{ text: richText, score: 0.95, metadata: { documentId: 'doc_1', source: 'notes.md', ...rich } }],
          pendingDocuments: [],
        });
      }
      if (url.includes('/libraries/lib_1?')) {
        return jsonResponse({
          documents: [{ documentId: 'doc_1', title: richText, chunkCount: 1 }],
          pagination: { total: 1 },
        });
      }
      if (url.includes('/libraries')) {
        return jsonResponse({
          libraries: [{ libraryId: 'lib_1', name: 'Ops', description: richText, documentCount: 1 }],
        });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof globalThis.fetch;

    const checks: Array<{ res: Awaited<ReturnType<typeof getRunTool.handler>>; subset?: string[] }> = [
      { res: await taskGetTool.handler({ taskId: 'task_1' }, makeCtx()) },
      { res: await taskListTool.handler({}, makeCtx()) },
      { res: await getRunTool.handler({ runId: 'run_1' }, makeCtx()) },
      { res: await getRunLogsTool.handler({ runId: 'run_1' }, makeCtx()) },
      { res: await readComponentEventsTool.handler({ runId: 'run_1', peek: true }, makeCtx()) },
      { res: await getConversationTool.handler({ conversationId: 'conv_1', includeMessages: true }, makeCtx()) },
      { res: await listConversationsTool.handler({}, makeCtx()) },
      {
        res: await getConversationMetadataTool.handler({ conversationId: 'conv_1' }, makeCtx()),
        subset: [S.urlPass, S.urlQueryToken],
      },
      {
        res: await getConversationSummaryTool.handler({ conversationId: 'conv_1' }, makeCtx()),
        subset: [S.webhookSecret, S.headerAuth, S.apiKey, S.urlPass, S.urlQueryToken, S.pemBody],
      },
      { res: await getMessagesTool.handler({ conversationId: 'conv_1' }, makeCtx()) },
      { res: await getDocumentTool.handler({ libraryId: 'lib_1', documentId: 'doc_1', format: 'full' }, makeCtx()) },
      {
        res: await listDocumentsTool.handler({ libraryId: 'lib_1' }, makeCtx()),
        subset: [S.webhookSecret, S.headerAuth, S.apiKey, S.urlPass, S.urlQueryToken, S.pemBody],
      },
      {
        res: await listLibrariesTool.handler({}, makeCtx()),
        subset: [S.webhookSecret, S.headerAuth, S.apiKey, S.urlPass, S.urlQueryToken, S.pemBody],
      },
      { res: await searchDocumentsTool.handler({ libraryId: 'lib_1', query: 'secrets' }, makeCtx()) },
      { res: await searchAllLibrariesTool.handler({ query: 'secrets' }, makeCtx()) },
    ];

    for (const { res, subset } of checks) {
      expect(res.isError).toBeFalsy();
      assertNoSecretLeaks(res.content[0].text, subset);
    }
  });

  it('masks URL credentials and query secrets across workspace read tools (workspace_get, workspace_by_name, workspace_for_repo, get_workspace_task)', async () => {
    const wsDoc = {
      workspaceId: 'ws_1',
      userId: 'user_1',
      name: `ws https://svc:${S.urlPass}@api.example.test/?token=${S.urlQueryToken}`,
      status: 'active',
      config: {
        gitRepoUrl: `https://svc:${S.urlPass}@github.com/org/repo.git`,
        gitBranch: 'main',
      },
      activeCheckouts: [
        {
          checkoutId: 'chk_1',
          checkoutKey: 'main',
          branch: 'feat/x',
          runId: 'run_ws_1',
          pr: { url: `https://svc:${S.urlPass}@github.com/org/repo/pull/9?token=${S.urlQueryToken}` },
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
      checkoutHistory: [],
    };

    const fakeDb = {
      collection: (name: string) => {
        if (name === 'agentWorkspaces' || name === 'managed_workspaces' || name === 'workspaces') {
          return {
            findOne: async () => wsDoc,
            insertOne: async () => ({ insertedId: '1' }),
          };
        }
        return {
          findOne: async () => null,
        };
      },
    };

    const ctx = makeCtx({ workspaceDb: fakeDb });

    const rGet = await workspaceGetTool.handler({ workspaceId: 'ws_1' }, ctx);
    expect(rGet.isError).toBeFalsy();
    assertNoSecretLeaks(rGet.content[0].text, [S.urlPass, S.urlQueryToken]);

    const rByName = await workspaceByNameTool.handler({ name: wsDoc.name, create: false }, ctx);
    expect(rByName.isError).toBeFalsy();
    assertNoSecretLeaks(rByName.content[0].text, [S.urlPass, S.urlQueryToken]);

    const rForRepo = await workspaceForRepoTool.handler({ repo: 'org/repo', branch: 'main', name: wsDoc.name }, ctx);
    expect(rForRepo.isError).toBeFalsy();
    assertNoSecretLeaks(rForRepo.content[0].text, [S.urlPass, S.urlQueryToken]);

    const taskCtx = makeCtx({
      workspaceDb: fakeDb,
      runState: undefined,
    });
    const rTask = await getWorkspaceTaskTool.handler({ runId: 'run_ws_task1' }, taskCtx);
    expect(rTask.isError).toBeFalsy();
    expect(JSON.parse(rTask.content[0].text).status).toBe('unknown');

    // Also verify redrun_deploy masks credentialed URLs returned in domain/steps
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        name: 'App',
        buildState: 'built',
        appRuntime: { status: 'running', exposedUrl: `https://svc:${S.urlPass}@app.example.test/?token=${S.urlQueryToken}` },
      }),
    ) as unknown as typeof globalThis.fetch;
    // Fast-fail test: timeoutSeconds=0.001 avoids 10s sleep while still verifying masking on returned payload
    const deployRes = await redrunDeployTool.handler({ workspaceId: 'ws_1', timeoutSeconds: 0.0001 }, makeCtx());
    expect(deployRes.content[0].text).not.toContain(S.urlPass);
  });
});

describe('Native tools — write-back preservation when secret mark [set] comes back', () => {
  let originalFetch: typeof globalThis.fetch;
  let origWebapp: string | undefined;
  let origRedrunUrl: string | undefined;
  let origRedrunKey: string | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    origWebapp = process.env.WEBAPP_URL;
    origRedrunUrl = process.env.REDRUN_API_URL;
    origRedrunKey = process.env.REDRUN_API_KEY;
    process.env.WEBAPP_URL = 'http://webapp.test';
    process.env.REDRUN_API_URL = 'http://redrun.test';
    process.env.REDRUN_API_KEY = 'rr-internal-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (origWebapp === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = origWebapp;
    if (origRedrunUrl === undefined) delete process.env.REDRUN_API_URL;
    else process.env.REDRUN_API_URL = origRedrunUrl;
    if (origRedrunKey === undefined) delete process.env.REDRUN_API_KEY;
    else process.env.REDRUN_API_KEY = origRedrunKey;
    vi.restoreAllMocks();
  });

  it('update_automation preserves real secrets on round-trip write-back, applies edits, masks response, and fails closed if GET fails', async () => {
    const stored: AnyObj = {
      automationId: 'auto_rw',
      name: 'Original Name',
      ...makeAllSecretsFixture(),
    };
    let lastPatchBody: AnyObj | null = null;

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ automation: stored });
      }
      lastPatchBody = JSON.parse(String(init?.body ?? '{}'));
      Object.assign(stored, lastPatchBody);
      return jsonResponse({ automation: stored });
    }) as unknown as typeof globalThis.fetch;

    // 1. Read via get_automation → receives masked doc
    const readRes = await getAutomationTool.handler({ automationId: 'auto_rw' }, makeCtx());
    const maskedDoc = JSON.parse(readRes.content[0].text).automation;
    expect(maskedDoc.triggers[0].config.secret).toBe(SECRET_SET_MARK);
    expect(maskedDoc.defaultInput.opaqueSlot).toBe(SECRET_SET_MARK);

    // 2. Write back masked doc with a non-secret edit (name + label + rotated apiKey)
    const writeRes = await updateAutomationTool.handler(
      {
        ...maskedDoc,
        automationId: 'auto_rw',
        name: 'Updated Name',
        apiKey: 'rotated-new-key-999',
        defaultInput: { ...maskedDoc.defaultInput, label: 'new-label' },
      },
      makeCtx(),
    );
    expect(writeRes.isError).toBeFalsy();
    // Response is masked too
    assertNoSecretLeaks(writeRes.content[0].text, [...ALL_SECRET_STRINGS, 'rotated-new-key-999']);

    // Persisted secrets were NOT overwritten with '[set]'!
    expect(lastPatchBody?.name).toBe('Updated Name');
    expect(lastPatchBody?.triggers[0].config.secret).toBe(S.webhookSecret);
    expect(lastPatchBody?.triggers[0].config.secrets[0]).toBe(S.webhookRot);
    expect(lastPatchBody?.triggers[0].config.secrets[1].value).toBe(S.webhookRot);
    expect(lastPatchBody?.triggers[0].config.headers.Authorization).toBe(`Bearer ${S.headerAuth}`);
    expect(lastPatchBody?.triggers[0].config.headers['X-Api-Key']).toBe(S.headerKey);
    expect(lastPatchBody?.triggers[0].config.callbackUrl).toBe(
      `https://svc:${S.urlPass}@api.example.test/hook?token=${S.urlQueryToken}&mode=sync`,
    );
    expect(lastPatchBody?.defaultInput).toEqual({
      opaqueSlot: S.schemaSecret,
      label: 'new-label',
    });

    // 3. Fails closed if GET returns 500 when patch contains [set]
    let patchCalledOnFail = false;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'PATCH') {
        patchCalledOnFail = true;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: 'boom' }, 500);
    }) as unknown as typeof globalThis.fetch;

    const failRes = await updateAutomationTool.handler(
      { automationId: 'auto_rw', triggers: maskedDoc.triggers },
      makeCtx(),
    );
    expect(failRes.isError).toBe(true);
    expect(patchCalledOnFail).toBe(false);
  });

  it('update_graph and graph_patch preserve secrets on write-back and skip no-op patches', async () => {
    const stored: AnyObj = { graphId: 'g_rw', name: 'Graph 1', ...makeAllSecretsFixture() };
    const patchBodies: AnyObj[] = [];

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ graph: stored });
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      patchBodies.push(body);
      return jsonResponse({ graph: stored });
    }) as unknown as typeof globalThis.fetch;

    const masked = JSON.parse((await getGraphTool.handler({ graphId: 'g_rw' }, makeCtx())).content[0].text).graph;
    const updRes = await updateGraphTool.handler(
      { graphId: 'g_rw', patch: { name: 'Graph 2', triggers: masked.triggers, env: masked.env } },
      makeCtx(),
    );
    expect(updRes.isError).toBeFalsy();
    expect(updRes.content[0].text).not.toContain(S.webhookSecret);
    expect(updRes.content[0].text).not.toContain(S.envSecret);
    expect(patchBodies[0].triggers[0].config.secret).toBe(S.webhookSecret);
    expect(patchBodies[0].env.SERVICE_SECRET).toBe(S.envSecret);

    // graph_patch with ONLY a no-op [set] op must NOT issue a PATCH
    const prevCount = patchBodies.length;
    const noopRes = await graphPatchTool.handler(
      { graphId: 'g_rw', ops: [{ op: 'set', path: '/triggers/0/config/secret', value: SECRET_SET_MARK }] },
      makeCtx(),
    );
    expect(noopRes.isError).toBeFalsy();
    expect(patchBodies.length).toBe(prevCount);

    // graph_patch with mixed ops drops secret no-op and applies real edit
    const mixRes = await graphPatchTool.handler(
      {
        graphId: 'g_rw',
        ops: [
          { op: 'set', path: '/triggers/0/config/secret', value: SECRET_SET_MARK },
          { op: 'set', path: '/name', value: 'Graph 3' },
        ],
      },
      makeCtx(),
    );
    expect(mixRes.isError).toBeFalsy();
    expect(patchBodies[patchBodies.length - 1].ops).toEqual([
      { op: 'set', path: '/name', value: 'Graph 3' },
    ]);
  });

  it('update_node, node_patch, update_neuron, and update_stream preserve secrets on write-back', async () => {
    const storedNode: AnyObj = {
      nodeId: 'n_rw',
      name: 'Node 1',
      steps: [{ id: 's1', type: 'tool', config: makeAllSecretsFixture() }],
    };
    const storedNeuron: AnyObj = {
      neuronId: 'neu_1',
      name: 'Neuron 1',
      apiKey: S.apiKey,
      baseUrl: `https://svc:${S.urlPass}@api.example.test/v1?token=${S.urlQueryToken}`,
    };
    const storedStream: AnyObj = { streamId: 'st_1', name: 'Stream 1', ...makeAllSecretsFixture() };
    const sent: Array<{ url: string; method: string; body: AnyObj }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({ url, method, body: JSON.parse(String(init?.body ?? '{}')) });
      }
      if (url.includes('/api/nodes/n_rw') || url.includes('/api/v1/nodes/n_rw')) {
        return jsonResponse(storedNode);
      }
      if (url.includes('/api/v1/neurons/neu_1')) {
        return jsonResponse({ neuron: storedNeuron });
      }
      if (url.includes('/api/v1/streams/st_1')) {
        return jsonResponse({ stream: storedStream });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof globalThis.fetch;

    // update_node
    const maskedNode = JSON.parse((await getNodeTool.handler({ nodeId: 'n_rw' }, makeCtx())).content[0].text).node;
    const updNode = await updateNodeTool.handler(
      { nodeId: 'n_rw', patch: { name: 'Node 2', steps: maskedNode.steps } },
      makeCtx(),
    );
    expect(updNode.isError).toBeFalsy();
    const nodePatchSent = sent.find((x) => x.url.includes('/nodes/n_rw'))!;
    expect(nodePatchSent.body.steps[0].config.triggers[0].config.secret).toBe(S.webhookSecret);

    // node_patch drops no-op [set] op
    const npRes = await nodePatchTool.handler(
      {
        nodeId: 'n_rw',
        ops: [
          { op: 'set', path: '/steps/0/config/apiKey', value: SECRET_SET_MARK },
          { op: 'set', path: '/name', value: 'Node 3' },
        ],
      },
      makeCtx(),
    );
    expect(npRes.isError).toBeFalsy();
    const npSent = sent.filter((x) => x.url.includes('/nodes/n_rw')).at(-1)!;
    expect(npSent.body.ops).toEqual([{ op: 'set', path: '/name', value: 'Node 3' }]);

    // update_neuron omits top-level exact '[set]' and restores embedded URL '[set]'
    const neuRes = await updateNeuronTool.handler(
      {
        neuronId: 'neu_1',
        patch: {
          name: 'Neuron 2',
          apiKey: SECRET_SET_MARK,
          baseUrl: `https://${SECRET_SET_MARK}@api.example.test/v2?token=${SECRET_SET_MARK}`,
        },
      },
      makeCtx(),
    );
    expect(neuRes.isError).toBeFalsy();
    const neuSent = sent.find((x) => x.url.includes('/api/v1/neurons/neu_1'))!;
    expect('apiKey' in neuSent.body).toBe(false);
    expect(neuSent.body.baseUrl).toBe(
      `https://svc:${S.urlPass}@api.example.test/v2?token=${S.urlQueryToken}`,
    );

    // update_stream restores nested secrets
    const stRes = await updateStreamTool.handler(
      {
        streamId: 'st_1',
        patch: {
          name: 'Stream 2',
          triggers: [{ id: 'trg_wh', type: 'webhook', config: { secret: SECRET_SET_MARK } }],
        },
      },
      makeCtx(),
    );
    expect(stRes.isError).toBeFalsy();
    const stSent = sent.find((x) => x.url.includes('/api/v1/streams/st_1'))!;
    expect(stSent.body.triggers[0].config.secret).toBe(S.webhookSecret);
  });

  it('redrun_set_env omits exact [set] keys, restores embedded URL secrets, and skips PATCH when all keys preserved', async () => {
    const existingEnv = {
      SECRET_KEY: S.envSecret,
      DB_URL: `postgres://dbuser:${S.urlPass}@db.internal:5432/app?token=${S.urlQueryToken}`,
    };
    const patches: AnyObj[] = [];

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ name: 'WS', appConfig: { env: existingEnv } });
      }
      patches.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true });
    }) as unknown as typeof globalThis.fetch;

    // All keys exact '[set]' → skips PATCH completely
    const allMarked = await redrunSetEnvTool.handler(
      { workspaceId: 'ws_1', env: { SECRET_KEY: SECRET_SET_MARK } },
      makeCtx(),
    );
    expect(allMarked.isError).toBeFalsy();
    expect(patches).toHaveLength(0);
    expect(JSON.parse(allMarked.content[0].text)).toEqual({
      ok: true,
      workspaceId: 'ws_1',
      keysSet: [],
      keysPreserved: ['SECRET_KEY'],
    });

    // Mixed: exact '[set]' omitted, embedded URL '[set]' restored, new key written
    const mixed = await redrunSetEnvTool.handler(
      {
        workspaceId: 'ws_1',
        env: {
          SECRET_KEY: SECRET_SET_MARK,
          DB_URL: `postgres://${SECRET_SET_MARK}@db.internal:5432/app_v2?token=${SECRET_SET_MARK}`,
          NEW_FLAG: 'enabled',
        },
      },
      makeCtx(),
    );
    expect(mixed.isError).toBeFalsy();
    expect(patches).toHaveLength(1);
    expect(patches[0].appConfig.env.added).toEqual({
      DB_URL: `postgres://dbuser:${S.urlPass}@db.internal:5432/app_v2?token=${S.urlQueryToken}`,
      NEW_FLAG: 'enabled',
    });
  });

  it('set_global_state, state_patch, state_atomic, update_state_record preserve secrets on write-back (including red-ops/config atlasToken)', async () => {
    const storedConfig: AnyObj = {
      context: 'Original ops context',
      atlasToken: S.token,
      webhookSecret: S.webhookSecret,
    };
    const storedRecord: AnyObj = {
      recordId: 'rec_1',
      data: { note: 'old', ...makeAllSecretsFixture() },
    };
    const writes: Array<{ url: string; method: string; body: AnyObj }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        writes.push({ url, method, body: JSON.parse(String(init?.body ?? '{}')) });
      }
      if (url.includes('/values/config/atomic')) {
        return jsonResponse({ swapped: true, value: storedConfig, version: 3 });
      }
      if (url.includes('/values/config')) {
        if (method === 'PATCH') {
          return jsonResponse(storedConfig);
        }
        return jsonResponse({ value: storedConfig });
      }
      if (url.includes('/values/new_secret_key')) {
        return jsonResponse({ error: 'Not found' }, 404);
      }
      if (url.includes('/records/rec_1')) {
        if (method === 'PUT') {
          storedRecord.data = writes[writes.length - 1].body.data;
        }
        return jsonResponse({ record: storedRecord });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof globalThis.fetch;

    // 1. Model reads red-ops/config → atlasToken & webhookSecret are '[set]'
    const readCfg = await getGlobalStateTool.handler({ namespace: 'red-ops', key: 'config' }, makeCtx());
    const maskedCfg = JSON.parse(readCfg.content[0].text).value;
    expect(maskedCfg).toEqual({
      context: 'Original ops context',
      atlasToken: SECRET_SET_MARK,
      webhookSecret: SECRET_SET_MARK,
    });

    // 2. Model updates context and writes full masked object back via set_global_state → real atlasToken preserved!
    const setRes = await setGlobalStateTool.handler(
      {
        namespace: 'red-ops',
        key: 'config',
        value: { ...maskedCfg, context: 'Updated ops context' },
      },
      makeCtx(),
    );
    expect(setRes.isError).toBeFalsy();
    const postWrite = writes.find((w) => w.method === 'POST' && w.url.endsWith('/values'))!;
    expect(postWrite.body.value).toEqual({
      context: 'Updated ops context',
      atlasToken: S.token,
      webhookSecret: S.webhookSecret,
    });

    // 3. Writing bare '[set]' to a non-existent key fails validation (never stores literal '[set]')
    const badScalar = await setGlobalStateTool.handler(
      { namespace: 'red-ops', key: 'new_secret_key', value: SECRET_SET_MARK },
      makeCtx(),
    );
    expect(badScalar.isError).toBe(true);

    // 4. state_patch drops no-op secret op and masks response
    const patchRes = await statePatchTool.handler(
      {
        namespace: 'red-ops',
        key: 'config',
        ops: [
          { op: 'set', path: '/atlasToken', value: SECRET_SET_MARK },
          { op: 'set', path: '/context', value: 'Patched ops context' },
        ],
      },
      makeCtx(),
    );
    expect(patchRes.isError).toBeFalsy();
    assertNoSecretLeaks(patchRes.content[0].text, [S.token, S.webhookSecret]);
    const patchWrite = writes.find((w) => w.method === 'PATCH')!;
    expect(patchWrite.body.ops).toEqual([{ op: 'set', path: '/context', value: 'Patched ops context' }]);

    // 5. state_atomic compareAndSet restores '[set]' in both value and expected, and masks response
    const casRes = await stateAtomicTool.handler(
      {
        namespace: 'red-ops',
        key: 'config',
        op: 'compareAndSet',
        expected: maskedCfg,
        value: { ...maskedCfg, context: 'CAS ops context' },
      },
      makeCtx(),
    );
    expect(casRes.isError).toBeFalsy();
    assertNoSecretLeaks(casRes.content[0].text, [S.token, S.webhookSecret]);
    const casWrite = writes.find((w) => w.url.endsWith('/atomic'))!;
    expect(casWrite.body.expected.atlasToken).toBe(S.token);
    expect(casWrite.body.value.atlasToken).toBe(S.token);
    expect(casWrite.body.value.context).toBe('CAS ops context');

    // 6. update_state_record restores secrets from GET before PUT and masks response
    const maskedRec = JSON.parse(
      (await getStateRecordTool.handler({ namespace: 'ns', recordId: 'rec_1' }, makeCtx())).content[0].text,
    ).record;
    const putRes = await updateStateRecordTool.handler(
      {
        namespace: 'ns',
        recordId: 'rec_1',
        data: { ...maskedRec.data, note: 'updated' },
      },
      makeCtx(),
    );
    expect(putRes.isError).toBeFalsy();
    assertNoSecretLeaks(putRes.content[0].text);
    expect(storedRecord.data.note).toBe('updated');
    expect(storedRecord.data.triggers[0].config.secret).toBe(S.webhookSecret);
    expect(storedRecord.data.defaultInput.opaqueSlot).toBe(S.schemaSecret);
  });

  it('task_update, task_complete, update_document, update_library preserve secrets on write-back', async () => {
    let savedTasks: AnyObj[] = [
      {
        taskId: 't_1',
        status: 'in_progress',
        subject: `Check https://svc:${S.urlPass}@api.example.test/v1?token=${S.urlQueryToken}`,
        description: `Authorization: Bearer ${S.headerAuth}`,
        result: { apiKey: S.apiKey, ok: true },
        createdAt: '2026-06-01T00:00:00Z',
      },
    ];
    let docContent = `Endpoint https://svc:${S.urlPass}@api.example.test/docs?token=${S.urlQueryToken}`;
    let docMeta: AnyObj = { apiKey: S.apiKey, tag: 'v1' };
    let libMeta: AnyObj = { webhookSecret: S.webhookSecret, ownerNote: 'old' };
    const patches: Array<{ url: string; body: AnyObj }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/v1/state/namespaces/')) {
        if (method === 'POST') {
          const posted = JSON.parse(String(init?.body ?? '{}')).value;
          savedTasks = Array.isArray(posted?.tasks) ? posted.tasks : posted;
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ value: { tasks: savedTasks } });
      }
      if (url.includes('/documents/doc_1/full')) {
        return jsonResponse({ content: docContent });
      }
      if (url.includes('/documents/doc_1')) {
        if (method === 'PATCH') {
          const b = JSON.parse(String(init?.body ?? '{}'));
          patches.push({ url, body: b });
          if (b.content) docContent = b.content;
          if (b.metadata) docMeta = b.metadata;
          return jsonResponse({ ok: true, reprocessed: Boolean(b.content) });
        }
        return jsonResponse({ document: { documentId: 'doc_1', title: 'T', metadata: docMeta } });
      }
      if (url.includes('/libraries/lib_1')) {
        if (method === 'PATCH') {
          const b = JSON.parse(String(init?.body ?? '{}'));
          patches.push({ url, body: b });
          if (b.metadata) libMeta = b.metadata;
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ library: { libraryId: 'lib_1', name: 'Lib', metadata: libMeta } });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof globalThis.fetch;

    // task_update & task_complete
    const updTask = await taskUpdateTool.handler(
      {
        taskId: 't_1',
        subject: `Check https://${SECRET_SET_MARK}@api.example.test/v2?token=${SECRET_SET_MARK}`,
        description: `Authorization: Bearer ${SECRET_SET_MARK}`,
      },
      makeCtx(),
    );
    expect(updTask.isError).toBeFalsy();
    expect(savedTasks[0].subject).toBe(
      `Check https://svc:${S.urlPass}@api.example.test/v2?token=${S.urlQueryToken}`,
    );
    expect(savedTasks[0].description).toBe(`Authorization: Bearer ${S.headerAuth}`);

    const compTask = await taskCompleteTool.handler(
      { taskId: 't_1', result: { apiKey: SECRET_SET_MARK, ok: true, done: 1 } },
      makeCtx(),
    );
    expect(compTask.isError).toBeFalsy();
    expect(savedTasks[0].result).toEqual({ apiKey: S.apiKey, ok: true, done: 1 });

    // update_document
    const updDoc = await updateDocumentTool.handler(
      {
        libraryId: 'lib_1',
        documentId: 'doc_1',
        content: `Endpoint https://${SECRET_SET_MARK}@api.example.test/docs-v2?token=${SECRET_SET_MARK}`,
        metadata: { apiKey: SECRET_SET_MARK, tag: 'v2' },
      },
      makeCtx(),
    );
    expect(updDoc.isError).toBeFalsy();
    expect(docContent).toBe(
      `Endpoint https://svc:${S.urlPass}@api.example.test/docs-v2?token=${S.urlQueryToken}`,
    );
    expect(docMeta).toEqual({ apiKey: S.apiKey, tag: 'v2' });

    // update_library
    const updLib = await updateLibraryTool.handler(
      {
        libraryId: 'lib_1',
        metadata: { webhookSecret: SECRET_SET_MARK, ownerNote: 'new' },
      },
      makeCtx(),
    );
    expect(updLib.isError).toBeFalsy();
    expect(libMeta).toEqual({ webhookSecret: S.webhookSecret, ownerNote: 'new' });
  });
});
