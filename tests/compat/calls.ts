/** Every tool in every kind of context a server or a run hands it, with arguments it accepts. */
import type { openWorld } from './world';

type World = ReturnType<typeof openWorld>;
const RESOURCES = ['state', 'knowledge', 'elements', 'exec', 'workspace', 'computer', 'environment', 'graph', 'node', 'tool', 'automation', 'run', 'conversation', 'stream', 'communication', 'web', 'task', 'device', 'browser'];
const ACTIONS = ['read', 'write', 'create', 'delete', 'execute', 'control'];
export const WIDE = { name: 'wide', capabilities: RESOURCES.map((resource) => ({ resource, actions: ACTIONS, selector: '*' })) };
export const NARROW = { name: 'narrow', capabilities: [
  { resource: 'state', actions: ['read'], selector: 'ns-1' }, { resource: 'tool', actions: ['execute'], selector: '*' },
  { resource: 'exec', actions: ['execute'], selector: 'env-ssh' }, { resource: 'conversation', actions: ['read'], selector: '*' },
] };

const VALUES: Record<string, unknown> = {
  namespace: 'ns-1', key: 'k-1', recordId: 'rec-1', conversationId: 'conv-1', libraryId: 'lib-1', documentId: 'doc-1', graphId: 'graph-1', nodeId: 'node-1', neuronId: 'neuron-1',
  streamId: 'stream-1', sessionId: 'session-9', automationId: 'auto-1', runId: 'run_old_1', workspaceId: 'ws_1', taskId: 'task-1', environmentId: 'env-ssh', jobId: 'job_ab12cd34', messageId: 'm1',
  parentMessageId: 'm1', url: 'https://example.com/page', path: '/workspace/a.txt', command: 'echo hi', role: 'member', mimeType: 'text/plain', fileBase64: 'aGVsbG8=', base64: 'aGVsbG8=',
  audioBase64: 'UklGRg==', timeoutMs: 200, limit: 5, data: { a: { b: 1 } }, value: { a: 1 }, config: { name: 'N', nodes: [], edges: [] }, patch: { name: 'N2' }, ms: 1, keys: ['a'], to: 'a@example.com',
  scope: 'run', pattern: 'a', text: 'some text', op: undefined, action: undefined, ops: [{ op: 'set', path: 'name', value: 'x' }],
};
/** Where the generic values do not make sense to a tool. */
const ARGS: Record<string, object> = {
  elements_find: { q: 'x' }, elements_read: { what: 'kind', id: 'chart' }, elements_events: { host: 'answer', after: 0, waitMs: 0 }, elements_save: { host: 'answer', base: 0, key: 'k', name: 'N', roots: ['a'] }, elements_apply: { host: 'answer', base: 0, key: 'k', ops: [{ op: 'remove', id: 'x' }] },
  search_tools: { query: 'state' }, call_tool: { name: 'get_global_state', args: { namespace: 'ns-2', key: 'k' } }, invoke_tool: { toolName: 'get_global_state', args: { namespace: 'ns-2', key: 'k' } },
  get_tool_schema: { toolName: 'now' }, ssh_copy: { environmentId: 'env-ssh', remotePath: '/workspace/b.txt', content: 'hey' }, get_context_history: { conversationId: 'conv-1', format: 'raw' },
  store_message: { conversationId: 'conv-1', role: 'user', content: 'hello' }, add_document: { libraryId: 'lib-1', content: 'body', title: 'T' }, push_message: { content: 'hello' },
  alert_desktop: { environmentId: 'env-desk', title: 'T', body: 'B' }, private_desktop: { action: 'start' }, desktop_settings: { op: 'get' }, desktop_find_text: { text: 'found' }, desktop_click_text: { text: 'found' }, desktop_click: { x: 5, y: 5 }, desktop_move: { x: 5, y: 5 }, desktop_hover: { x: 5, y: 5, dwellMs: 1 },
  desktop_scroll: { dy: 10 }, desktop_wait_for: { text: 'found', intervalMs: 1 }, desktop_find_image: { templateBase64: 'PNG' }, desktop_drag: { from: { x: 1, y: 1 }, to: { x: 5, y: 5 } }, desktop_batch: { steps: [{ action: 'click', x: 1, y: 1 }] },
  browser_navigate: { url: 'https://example.com' }, browser_click: { ref: 'e1' }, browser_drag: { from: { x: 1, y: 1 }, to: { x: 5, y: 5 } }, browser_mouse: { op: 'move', x: 1, y: 1 }, browser_gamepad: { op: 'status' }, browser_input_script: { op: 'status' }, browser_resize: { preset: 'tablet' },
  browser_press_key: { key: 'a' }, browser_hover: { ref: 'e1' }, browser_scroll: { dy: 10 }, browser_select: { ref: 'e1', value: 'v' }, browser_fill_form: { fields: [{ ref: 'e1', value: 'v' }] }, browser_wait_for: { text: 'x' }, browser_dialog: { op: 'accept' }, browser_evaluate: { expression: '1' },
  browser_upload: { ref: 'e1', fileName: 'a.txt', contentBase64: 'aGVsbG8=' }, browser_network_body: { requestId: 'r1' }, device_key: { keys: ['ENTER'] }, device_install: { function: 'nope' }, device_run: { command: 'sys.status' }, search_documents: { query: 'x', libraryId: 'lib-1' }, get_recent_runs: { graphId: 'graph-1' }, query_logs: { runId: 'run_old_1' }, restore_document: { wait: false }, reprocess_document: { wait: false }, push_stream_event: { sessionId: 'session-9', type: 'note', payload: { a: 1 } },
  upload_attachment: { base64: 'aGVsbG8=', filename: 'a.txt', mimeType: 'text/plain' }, synthesize_speech: { text: 'hi', provider: 'kokoro' }, tts_synthesize: { text: 'hi' }, transcribe_audio: { audioBase64: 'UklGRg==', mimeType: 'audio/wav', provider: 'whisper' },
  state_atomic: { op: 'increment', by: 1 }, state_patch: { ops: [{ op: 'set', path: 'a', value: 1 }] }, json_query: { data: { a: { b: 1 } }, path: '$.a.b' }, strip_formatting: { text: '**x**', format: 'markdown' }, invoke_graph: { graphId: 'graph-1', input: { a: 1 }, wait: false },
  update_automation: { name: 'N' }, emit_component: { type: 'info-panel', config: { title: 'T', items: [{ label: 'a', value: 'b' }] } }, workspace_for_repo: { repo: 'acme/app', branch: 'beta' }, workspace_by_name: { name: 'scratch' }, workspace_ship: { branch: 'x', title: 'T', environmentId: 'ws_env' },
  workspace_merge: { prUrl: 'https://github.com/acme/app/pull/1', timeoutMs: 1 }, workspace_task: { workspaceId: 'ws_1', brief: 'Do it' }, send_email: { to: 'a@example.com', subject: 'S', body: 'B' }, send_webhook: { url: 'https://example.com/hook', body: { a: 1 } }, invoke_function: { url: 'https://example.com', functionName: 'f', body: {} },
  write_log: { level: 'info', message: 'm' }, view_image: { environmentId: 'env-ssh', path: '/workspace/a.png' }, edit_file: { environmentId: 'env-ssh', path: '/workspace/a.txt', oldString: 'alpha', newString: 'gamma' }, save_file_to_library: { path: '/workspace/a.txt', libraryId: 'lib-1' },
  redrun_deploy: { timeoutSeconds: 1 }, redrun_set_env: { env: { A: '1' } }, create_library: { name: 'L' }, update_library: { name: 'L2' }, update_document: { title: 'T2' }, parse_document: { fileBase64: 'aGVsbG8=', mimeType: 'text/plain' }, generate_id: { format: 'uuid' }, list_available_tools: { filter: 'state' }, ssh_shell: { environmentId: 'env-ssh', command: 'echo hi' },
  task_list: { scope: 'conversation' }, task_get: { scope: 'conversation' }, task_update: { status: 'completed' }, task_complete: { result: 'r' }, scrape_url: { url: 'https://example.com/page' }, web_search: { query: 'x', provider: 'duckduckgo' }, now: { format: 'unix' }, create_state_record: { data: { a: 1 } }, regex_match: { text: 'aba', pattern: 'a' },
  read_file: { path: '/workspace/a.txt' }, list_dir: { path: '/workspace/a.txt' }, grep_files: { pattern: 'a' }, glob: { pattern: 'a' },
};

export function argumentsFor(tool: any, png: string): any {
  const props = tool.inputSchema.properties ?? {};
  const args: any = {};
  for (const name of tool.inputSchema.required ?? []) {
    const type = props[name]?.type;
    args[name] = VALUES[name] ?? props[name]?.enum?.[0] ?? (type === 'number' || type === 'integer' ? 1 : type === 'object' ? { a: 1 } : type === 'array' ? ['a'] : type === 'boolean' ? false : 'x');
  }
  if (tool.name.startsWith('desktop_') && 'environmentId' in props) args.environmentId = 'env-desk';
  if (tool.name.startsWith('browser_') && 'environmentId' in props) args.environmentId = 'env-web';
  if ('timeoutMs' in props) args.timeoutMs = 200;
  Object.assign(args, ARGS[tool.name]);
  if (args.templateBase64) args.templateBase64 = png;
  return args;
}

interface Kind { acts: string; run?: { identity: any; profile?: object; active: boolean }; context: () => any }
const base = (userId: string | undefined, dataUserId: string | undefined, data: object = {}, state: object = {}) => ({
  ...(userId ? { userId } : {}), ...state, data: { ...(dataUserId ? { userId: dataUserId } : {}), environmentId: 'ws_env', ...data },
});
const inRun = (extra: object = {}) => ({ runId: 'run-1', nodeId: 'n1', toolId: 'tool-1', ...extra });
const outside = (extra: object = {}) => ({ runId: null, nodeId: null, toolId: null, ...extra });
const runData = { runId: 'run-1', conversationId: 'conv-1', options: { runId: 'run-1', userId: 'u-1', graphId: 'graph-0', conversationId: 'conv-1' }, input: { message: 'hi' } };
const voiceHooks = { meta: { mintGatewayToken: () => 'rbt_session', allow: () => true, prepareNative: async (_n: string, a: any) => a }, listComputers: async () => [{ environmentId: 'env-desk', name: 'desk', online: true }], untrustedCaller: true };
const voice = (capabilityProfile: object, dataUserId?: string) => outside({ ...voiceHooks, privateDesktopStream: { streamId: 'stream-1', sessionId: 'session-1', agentId: 'voice' },
  state: base('u-1', dataUserId, {}, { capabilityProfile, streamId: 'stream-1', sessionId: 'session-1', agentId: 'voice' }) });

export const KINDS: Record<string, Kind> = {
  'a run': { acts: 'u-1', run: { identity: { userId: 'u-1', accountTier: 4 }, profile: WIDE, active: true },
    context: () => inRun({ state: base('u-1', 'u-1', runData, { runId: 'run-1' }) }) },
  'a run for a caller': { acts: 'u-2', run: { identity: { userId: 'u-1', callerUserId: 'u-2', secretsIdentity: 'caller', accountTier: 4 }, profile: WIDE, active: true },
    context: () => inRun({ state: base('u-1', 'u-1', { ...runData, callerUserId: 'u-2', secretsIdentity: 'caller' }, { runId: 'run-1', callerUserId: 'u-2' }) }) },
  'a run whose steps wrote other ids': { acts: 'u-1', run: { identity: { userId: 'u-1', accountTier: 4 }, profile: WIDE, active: true },
    context: () => inRun({ state: base('u-1', 'u-2', { ...runData, runId: 'card-7' }) }) },
  'a command line agent of a run': { acts: 'u-1', run: { identity: { userId: 'u-1', accountTier: 4 }, profile: WIDE, active: true },
    context: () => inRun({ publisher: null, untrustedCaller: true, privateDesktopAgentId: 'agent-1', listedTools: ['get_global_state'], callId: '["s",1]', state: base('u-1', 'u-1', runData, { runId: 'run-1' }) }) },
  'a registered run, called from outside': { acts: 'u-1', run: { identity: { userId: 'u-1' }, profile: NARROW, active: false },
    context: () => inRun({ state: base('u-1', 'u-2', { ...runData, runId: 'card-7' }, { runId: 'run-1' }) }) },
  'a hub route with a token': { acts: 'u-1', context: () => outside({ state: base('u-1', 'u-2', {}, { authToken: 'rbt_user' }) }) },
  'a hub route, only data': { acts: 'u-2', context: () => outside({ state: base(undefined, 'u-2', { authToken: 'rbt_data', conversationId: 'conv-1' }, { capabilityProfile: WIDE }) }) },
  'a server without a token': { acts: 'u-2', context: () => outside({ state: base('u-1', 'u-2', { conversationId: 'conv-1' }, { capabilityProfile: WIDE }) }) },
  'a voice session': { acts: 'u-1', context: () => voice(WIDE) },
  'a voice session with few rights': { acts: 'u-1', context: () => voice(NARROW, 'u-2') },
};

/** The other ways to a tool: a model's tool loop and a step of a graph. */
export const WAYS: Record<string, (engine: World['engine'], name: string, args: any, context: any) => Promise<unknown>> = {
  'a model loop': async (engine, name, args, { state, runId, toolId, abortSignal }) => {
    const [found] = await engine.load('lib/tools/tool-resolver.js').resolveTools([name], state);
    return found.invoke(args, { state, runId, toolId, abortSignal, credentials: null });
  },
  'a graph step': (engine, name, args, { state }) => engine.load('lib/nodes/universal/executors/toolExecutor.js').executeTool({ toolName: name, parameters: args, outputField: 'data.out' }, state),
};
export const WAY_CALLS: Array<[string, object]> = [
  ['get_global_state', { namespace: 'ns-1', key: 'k' }], ['get_global_state', { namespace: 'ns-2', key: 'k' }], ['run_command', { command: 'id', environmentId: 'env-ssh' }], ['desktop_screenshot', { environmentId: 'env-desk' }],
];

/** One call in a context of this kind: through the registry, or the given way. */
export async function callTool(world: World, tool: any, kind: Kind, way?: (context: any) => Promise<unknown>) {
  const { engine } = world;
  const context = { abortSignal: null, ...kind.context() };
  if (!kind.run) context.publisher = null;
  const call = () => way ? way(context) : engine.native.callTool(tool.name, argumentsFor(tool, world.PNG), context);
  return world.watch(kind.acts, async () => {
    if (!kind.run) return call();
    const { withPrivateDesktopRun } = engine.load('lib/run/private-desktops.js');
    const infra = { redis: null, user: 'u-1', id: 'run-1', runId: 'run-1', getRedisClient: () => null, messageForTool: () => 'm1', publishComponent: async () => {}, emit() {},
      toolStart: async () => {}, toolComplete: async () => {}, toolError: async () => {}, toolProgress: async () => {} };
    if (context.publisher === undefined) context.publisher = infra;
    const run = engine.runControlRegistry.register('run-1', 'w', {
      identity: kind.run.identity, capabilityProfile: kind.run.profile, runPublisher: infra,
      privateDesktop: { userId: kind.acts, graphId: 'graph-0', agents: new Set() },
      elements: { userId: kind.acts, conversationId: 'conv-1' },
    });
    try { return await (kind.run.active ? withPrivateDesktopRun(run, call) : call()); } finally { engine.runControlRegistry.unregister('run-1'); }
  }, ['device_install', 'redrun_deploy'].includes(tool.name));
}
