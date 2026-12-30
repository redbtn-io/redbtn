import { createHash } from 'node:crypto';
import type { NativeMcpResult, NativeToolContext } from '../native-registry';
import { resolveRunOwnerUserId, resolveRunUserId, runIdentity } from '../../run/identity';

export type Tool = {
  name: string;
  source: 'native' | 'gateway';
  namespace: string;
  description: string;
  inputSchema: Record<string, any>;
};

export interface Catalog {
  tools: Tool[];
  unavailable?: string;
}

// The hub supplies a signer, never a token in session or graph state.
// Graph neurons already resolve toolCredentials per invocation.
function bearer(context: NativeToolContext) {
  const headers = context.credentials?.headers ?? {};
  const auth = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
  // A delegated run can carry the owner's authToken alongside a different
  // callerUserId. Only a per-call bearer can select the caller's connections
  // in that case. Check before cache lookup as well as before dispatch.
  const delegated = !context.meta?.mintGatewayToken && resolveRunUserId(context) !== resolveRunOwnerUserId(context);
  if (!auth && (delegated || context.requireToolAuthorization)) {
    throw new Error('Gateway caller sign-in unavailable.');
  }
  const token = context.meta?.mintGatewayToken
    ? context.meta.mintGatewayToken()
    : auth !== undefined ? /^Bearer +([^\s]+)$/i.exec(auth)?.[1]
      : runIdentity(context)?.authToken ?? context.state.authToken ?? context.state.data?.authToken;
  if (typeof token !== 'string' || !/^(?:r(?:bt|pat)_[^\s{}]+|[\w-]+\.[\w-]+\.[\w-]+)$/.test(token)) throw new Error('Gateway sign-in unavailable.');
  return token;
}

const namespacePattern = /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;
// redbtn/default is the engine's reflection endpoint. Other namespaces
// also contain distinct tools, e.g. desktop_window, so dedupe those by name.
const desktopAliases = new Set(['desktop_alert', 'desktop_get_settings', 'desktop_set_settings']);

async function rpc(token: string, target: string, params: object, signal: AbortSignal) {
  // Never accept a URL, other origin, port, path traversal, or a redirect.
  if (target !== 'all' && !namespacePattern.test(target)) throw new Error('Invalid gateway namespace.');
  const response = await fetch('https://mcp.redbtn.io/' + target, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: target === 'all' ? 'tools/call' : 'tools/list', params }),
    redirect: 'error',
    signal,
  });
  if (!response.ok || response.redirected) throw new Error('Gateway request failed.');
  const body = await response.json() as { result?: any; error?: unknown };
  if (!body.result || body.error) throw new Error('Gateway request failed.');
  // Check the envelope and the JSON encoded inside MCP text. Both consumers
  // parse that second layer, where an escaped character can hide an echo.
  if (JSON.stringify(body.result).includes(token)) throw new Error('Unsafe gateway response.');
  if (Array.isArray(body.result.content)) {
    const text = body.result.content
      .filter((part: { type: string }) => part.type === 'text')
      .map((part: { text: string }) => part.text).join('\n');
    if (text.includes('\\')) {
      let decoded: unknown;
      try { decoded = JSON.parse(text); } catch { /* Plain text stays as sent. */ }
      if (decoded !== undefined && JSON.stringify(decoded).includes(token)) throw new Error('Unsafe gateway response.');
    }
  }
  return body.result;
}

const unavailable: Catalog = { tools: [], unavailable: 'Gateway unavailable. Native tools still work.' };

async function load(token: string): Promise<Catalog> {
  // /all tools/list only includes pins. Its search caps hits at 25, without
  // paging. Use its ordered directory, then each service's full tools/list.
  const signal = AbortSignal.timeout(5000);
  const summary = await rpc(token, 'all', { name: 'search_tools', arguments: {} }, signal);
  const directory = JSON.parse(summary.content[0].text);
  const namespaces: string[] = directory.namespaces.map((n: { namespace: string }) => n.namespace)
    .filter((ns: string) => typeof ns === 'string' && namespacePattern.test(ns) && ns !== 'redbtn/default');
  const groups: Tool[][] = [];
  // The directory can itself report a failed dynamic service. Never return
  // that service's raw errors to the model or store them with the catalog.
  let partial = Array.isArray(directory.unavailable) && directory.unavailable.length > 0;
  let next = 0;
  async function worker() {
    while (next < namespaces.length) {
      const index = next++;
      const namespace = namespaces[index];
      try {
        const { tools } = await rpc(token, namespace, {}, signal);
        groups[index] = tools.filter((t: Tool) => typeof t.name === 'string' && /^[\w.-]+$/.test(t.name) &&
          !(namespace === 'desktop/default' && desktopAliases.has(t.name))).map((t: Tool): Tool => ({
          name: t.name, namespace, source: 'gateway',
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: t.inputSchema ?? { type: 'object' },
        }));
      } catch {
        partial = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, namespaces.length) }, worker));
  // /all keeps the first re-export within a provider, e.g. google_accounts_list.
  const seen = new Set<string>();
  const tools = groups.flat().filter(t => {
    const key = t.namespace.split('/')[0] + '/' + t.name;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { tools, unavailable: partial ? 'Some gateway services are unavailable.' : undefined };
}

type CacheEntry = { expires: number; value: Promise<Catalog> };
const cache = new Map<string, CacheEntry>();

export function gatewayCatalog(context: NativeToolContext): Promise<Catalog> {
  try {
    const user = resolveRunUserId(context);
    if (!user) return Promise.resolve(unavailable);
    // Separate graph credentials, including different grants for the same user.
    const token = context.meta?.mintGatewayToken ? undefined : bearer(context);
    const key = JSON.stringify([user, token ? createHash('sha256').update(token).digest('hex') : 'voice']);
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expires > now) return hit.value;
    for (const [id, entry] of cache) if (entry.expires <= now || cache.size >= 24) cache.delete(id);
    const entry = { expires: now + 180_000, value: load(token ?? bearer(context)).catch(() => unavailable) };
    cache.set(key, entry);
    entry.value.then(catalog => {
      if (catalog.unavailable) entry.expires = now + 10_000;
    });
    return entry.value;
  } catch {
    return Promise.resolve(unavailable);
  }
}

export async function callGateway(context: NativeToolContext, tool: Tool, args: object): Promise<NativeMcpResult> {
  try {
    const deadline = AbortSignal.timeout(120_000);
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline;
    const result = await rpc(bearer(context), 'all', {
      name: 'call_tool', arguments: { name: tool.name, namespace: tool.namespace, arguments: args },
    }, signal);
    if (!Array.isArray(result.content)) throw new Error('Invalid response.');
    return { content: result.content, isError: !!result.isError };
  } catch {
    // Never forward HTTP errors, headers, provider exceptions, or an echoed credential.
    return { isError: true, content: [{ type: 'text', text: 'Gateway unavailable. Outcome unknown. Check before retrying.' }] };
  }
}
