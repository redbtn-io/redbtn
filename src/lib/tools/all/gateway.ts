import { createHash } from 'node:crypto';
import { activeRunContext, activeSubgraphs, isCurrentRun } from '../../run/private-desktops';
import type { NativeMcpResult, NativeToolContext } from '../native-registry';
import { resolveRunOwnerUserId, resolveRunUserId } from '../native/_run-identity';
import type { ToolAnnotations } from '../tool-annotations';
import { toolEffect, type ToolEffect } from './effect';

export type Tool = {
  name: string;
  source: 'native' | 'gateway';
  namespace: string;
  effect: ToolEffect;
  description: string;
  inputSchema: Record<string, any>;
};

type GatewayTool = Pick<Tool, 'name' | 'description' | 'inputSchema'> & {
  annotations?: Partial<ToolAnnotations>;
};

export interface Catalog {
  tools: Tool[];
  unavailable?: string;
}

/**
 * `subgraphs` names every subgraph the call is made from, outermost first. The
 * host decides from who wrote them whether they may act as the run's owner.
 */
export type GatewaySigner = (run: { userId: string; runId: string; subgraphs: readonly string[] }) => Promise<string>;

let signRun: GatewaySigner | undefined;

/** Installed by the host at startup. Neither the signer nor its result is a tool context field. */
export function setGatewaySigner(signer: GatewaySigner): void {
  if (signRun && signRun !== signer) throw new Error('Gateway signer already registered.');
  signRun = signer;
}

async function bearer(context: NativeToolContext) {
  const run = activeRunContext();
  const headers = context.credentials?.headers ?? {};
  const auth = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
  let token: unknown;
  if (!run && context.meta?.mintGatewayToken) {
    token = context.meta.mintGatewayToken();
  } else if (auth !== undefined) {
    token = /^Bearer +([^\s]+)$/i.exec(auth)?.[1];
  } else if (context.requireToolAuthorization || resolveRunUserId(context) !== resolveRunOwnerUserId(context)) {
    throw new Error('Gateway caller sign-in unavailable.');
  } else if (run) {
    // Only the invocation pinned by run(), even if state names a different
    // run or the registry has since reused the id. Never replace a credential.
    const owner = run.identity;
    if (!owner?.userId || (owner.callerUserId && owner.callerUserId !== owner.userId) ||
        context.credentials || !signRun || !isCurrentRun(run) || run.controller.signal.aborted || context.abortSignal?.aborted) {
      throw new Error('Gateway sign-in unavailable.');
    }
    token = await signRun({ userId: owner.userId, runId: run.runId, subgraphs: activeSubgraphs() });
    if (!isCurrentRun(run) || run.controller.signal.aborted || context.abortSignal?.aborted) {
      throw new Error('Gateway sign-in unavailable.');
    }
  } else {
    token = context.state.authToken ?? context.state.data?.authToken;
  }
  if (typeof token !== 'string' || !/^(?:r(?:bt|pat)_[^\s{}]+|[\w-]+\.[\w-]+\.[\w-]+)$/.test(token)) throw new Error('Gateway sign-in unavailable.');
  return token;
}

const namespacePattern = /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;
// redbtn/default is the engine's reflection endpoint. Other namespaces
// also contain distinct tools, e.g. desktop_window, so dedupe those by name.
const desktopAliases = new Set(['desktop_alert', 'desktop_get_settings', 'desktop_set_settings']);

// An aborted fetch can still wait forever. Once the garbage collector has
// dropped the response, undici no longer cancels a body that stalled halfway.
// Settle on our own timer too, or a stuck list stays cached for every search.
async function rpc(token: string, target: string, params: object, ms: number, outer?: AbortSignal | null) {
  const controller = new AbortController();
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => {
      controller.abort();
      reject(new Error('Gateway request stopped.'));
    };
  });
  const timer = setTimeout(stop, Math.max(0, ms));
  outer?.addEventListener('abort', stop, { once: true });
  if (outer?.aborted) stop();
  try {
    return await Promise.race([request(token, target, params, controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', stop);
  }
}

async function request(token: string, target: string, params: object, signal: AbortSignal) {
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

const unavailableMessage = 'Gateway unavailable. Native tools still work.';
const unavailable: Catalog = { tools: [], unavailable: unavailableMessage };

async function load(token: string): Promise<Catalog> {
  // /all tools/list only includes pins. Its search caps hits at 25, without
  // paging. Use its ordered directory, then each service's full tools/list.
  const end = Date.now() + 5000;
  const summary = await rpc(token, 'all', { name: 'search_tools', arguments: {} }, end - Date.now());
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
        const { tools } = await rpc(token, namespace, {}, end - Date.now());
        groups[index] = tools.filter((t: GatewayTool) => typeof t.name === 'string' && /^[\w.-]+$/.test(t.name) &&
          !(namespace === 'desktop/default' && desktopAliases.has(t.name))).map((t: GatewayTool): Tool => ({
          name: t.name, namespace, source: 'gateway',
          effect: toolEffect(t.annotations),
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

export async function gatewayCatalog(context: NativeToolContext): Promise<Catalog> {
  try {
    const user = resolveRunUserId(context);
    if (!user) return unavailable;
    // Separate graph credentials, including different grants for the same user.
    const token = !activeRunContext() && context.meta?.mintGatewayToken ? undefined : await bearer(context);
    const key = JSON.stringify([user, token ? createHash('sha256').update(token).digest('hex') : 'voice']);
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expires > now) return hit.value;
    for (const [id, entry] of cache) if (entry.expires <= now || cache.size >= 24) cache.delete(id);
    const entry = { expires: now + 180_000, value: (token ? load(token) : bearer(context).then(load)).catch(() => unavailable) };
    cache.set(key, entry);
    entry.value.then(catalog => {
      if (catalog.unavailable) entry.expires = now + 10_000;
    });
    return entry.value;
  } catch {
    return unavailable;
  }
}

export async function callGateway(context: NativeToolContext, tool: Tool, args: object): Promise<NativeMcpResult> {
  // A session can expire between discovery and dispatch. No action has
  // reached the gateway if renewal fails.
  const token = await bearer(context).catch(() => undefined);
  if (!token) return { isError: true, content: [{ type: 'text', text: unavailableMessage }] };
  try {
    const result = await rpc(token, 'all', {
      name: 'call_tool', arguments: { name: tool.name, namespace: tool.namespace, arguments: args },
    }, 120_000, context.abortSignal);
    if (!Array.isArray(result.content)) throw new Error('Invalid response.');
    return { content: result.content, isError: !!result.isError };
  } catch {
    // Never forward HTTP errors, headers, provider exceptions, or an echoed credential.
    return { isError: true, content: [{ type: 'text', text: 'Gateway unavailable. Outcome unknown. Check before retrying.' }] };
  }
}
