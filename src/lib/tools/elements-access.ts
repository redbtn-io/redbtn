import { tools, buildGuidance, type ToolName } from '@redbtn/elements/agent';
import type { CapabilityProfile, CapabilityResource } from '../permissions/types';
import { RUN_SCOPE } from '../permissions/workspace-grants';
import { decide } from '../permissions/matcher';
import { getCapabilityProfile, getCapabilityScopeKey } from '../run/contextLookup';
import { runControlRegistry } from '../run/RunControlRegistry';
import { buildHeaders, getBaseUrl } from './state-records-http';
import type { NativeToolContext } from './native-registry';

type State = NativeToolContext['state'];
export const isElementsTool = (name: string): name is ToolName => tools.some(t => t.name === name);

export function toolLogInput(name: string, args: unknown) {
  // Meta dispatch can wrap an entire Elements request in args.
  const nested = (args as State)?.toolName;
  return isElementsTool(name) || (name === 'invoke_tool' && typeof nested === 'string' && isElementsTool(nested.trim()))
    ? undefined : args;
}

// A source must already have both a reader on the node and a read grant.
const readers: [CapabilityResource, string, string][] = [
  ['state', 'get_global_state', 'globalState'],
  ['state', 'query_state_records', 'stateRecords'],
  ['knowledge', 'list_documents', 'library'],
  ['knowledge', 'get_document', 'document'],
  ['knowledge', 'search_documents', 'librarySearch'],
  ['workspace', 'workspace_get', 'workspace'],
  ['graph', 'get_graph', 'graph'],
  ['automation', 'get_automation', 'automation'],
  ['conversation', 'get_messages', 'conversation'],
  ['run', 'get_run', 'run'],
];

function dataGrants(profile: CapabilityProfile | undefined, names: readonly string[], userId: string) {
  const grants = new Set<string>();
  for (const grant of profile?.capabilities ?? []) {
    if (!grant.actions.includes('read')) continue;
    const id = grant.selector;
    // The hub cannot represent a prefix. Never round it up to a wildcard.
    if (id === 'none' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,130}$/.test(id)) continue;
    for (const [resource, reader, kind] of readers) {
      if (grant.resource !== resource || !names.includes(reader)) continue;
      if (resource === 'state' && !/^[a-zA-Z0-9_.-]+$/.test(userId)) continue;
      const address = resource === 'state' ? userId + '/' + id : id;
      grants.add(kind + ':' + address);
    }
  }
  const entries = [...grants];
  if (entries.length > 64 || Buffer.byteLength(entries.join(',')) > 8192) return [];
  return entries;
}

export function elementsAccess(state: State, listed: boolean, toolId?: string | null, names: readonly string[] = []) {
  const runId = state.runId || state.data?.runId;
  const run = runControlRegistry.get(runId);
  const identity = run?.elements;
  if (!run || !identity?.userId || !identity.conversationId || identity.mode === 'off') return;
  const messageId = run.runPublisher?.messageForTool?.(toolId);
  if (!messageId) return;

  // Never accept a profile from writable state as an attachment.
  const scope = getCapabilityScopeKey(state);
  const profile = scope !== RUN_SCOPE || run.capabilityProfile ? getCapabilityProfile(state) : undefined;
  if (profile ? !decide(profile, 'elements', 'execute', 'chat').allowed : !listed) return;
  const canvas = identity.mode !== 'chat' && (!profile || decide(profile, 'elements', 'execute', 'canvas').allowed);
  const mode = canvas ? 'canvas' : 'chat';
  const sources = dataGrants(profile, names, identity.userId);

  const headers = buildHeaders({ state });
  // Never elevate a bearer or fall back after a rejected request.
  if (headers.Authorization) delete headers['X-Internal-Key'];
  else if (!headers['X-Internal-Key']) return;
  headers['X-User-Id'] = identity.userId;
  headers['X-Run-Id'] = run.runId;
  headers['X-Message-Id'] = messageId;
  headers['X-Elements-Mode'] = mode;
  if (identity.agentId) headers['X-Agent-Id'] = identity.agentId;
  if (sources.length && !headers.Authorization) headers['X-Elements-Data'] = sources.join(',');
  const input = state.data?.input;
  const width = identity.innerWidth ?? input?.innerWidth ?? input?.width;
  return {
    headers, mode, sources, plans: identity.sourcePlans ??= new Map<string, Record<string, unknown>>(),
    runId: run.runId, conversationId: identity.conversationId,
    width: Number.isSafeInteger(width) && width > 0 ? width : 390,
    signal: run.controller.signal,
  };
}

export type ElementsAccess = NonNullable<ReturnType<typeof elementsAccess>>;

export function hubRequest(access: ElementsAccess, path: string, body?: unknown, signal?: AbortSignal | null) {
  return fetch(getBaseUrl().replace(/\/$/, '') + '/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: access.headers,
    redirect: 'error',
    signal: AbortSignal.any([access.signal, ...(signal ? [signal] : []), AbortSignal.timeout(20000)]),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export async function elementsAvailable(access: ElementsAccess | undefined) {
  if (!access) return false;
  try {
    const response = await hubRequest(access, 'elements/catalog', undefined, AbortSignal.timeout(3000));
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export function elementsPrompt(access: ElementsAccess): string {
  const guidance = buildGuidance(access.width);
  return access.mode === 'chat'
    ? guidance + '\nThis run allows only host "answer" in chat. Do not use a canvas.'
    : guidance;
}
