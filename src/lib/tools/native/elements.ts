import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { tools, partsGuide, type ToolName } from '@redbtn/elements/agent';
import { reads, changes, destroys, type ToolAnnotations } from '../tool-annotations';
import { worked } from './elements-examples';
import { fits, fittingKinds, fields, validId, credentialLike } from '@redbtn/elements';
import { redactSensitive } from '../../utils/redact-sensitive';
import { getBaseUrl } from '../state-records-http';
import { elementsAccess, elementsAvailable, hubRequest, type ElementsAccess } from '../elements-access';
import type { NativeToolContext, NativeToolRegistry, NativeMcpResult } from '../native-registry';

type Data = Record<string, any>;
const MAX_BYTES = 16384;
const unavailable = 'Elements is unavailable here, so reply in plain text.';
const unknownId = 'Nothing changed because this edit names an id that does not exist. For data.ref use an id returned by elements_find or elements_read, or the "as" of a source in the same call. For other ids read the host again. Then send the edit again.';
const retry = 'Try the same request again later without changing its key.';
const denied = 'Use only Elements hosts and sources granted to this conversation.';
class Advice extends Error {}

function failure(text: string): NativeMcpResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

const hubHost = () => '//' + new URL(getBaseUrl()).host;

// The hub writes one safe sentence on what to change. Without it the agent can only guess.
function hint(error?: Data): string | undefined {
  const text = error?.message;
  if (typeof text === 'string' && text.length > 0 && text.length <= 512 && !credentialLike(text) && !text.includes(hubHost())) return text;
}

function advice(status: number, error?: Data): string {
  if (status === 409 && error?.code === 'STALE' && Number.isSafeInteger(error.currentRev)) {
    return `The current revision is ${error.currentRev}, so read it and retry your edit against that revision.`;
  }
  switch (status) {
    case 400: return hint(error) ?? 'Check the tool fields and correct the request before retrying.';
    case 401:
    case 403: return denied;
    case 404: return unavailable;
    case 409: return 'Read the current host and use a new key for a changed request.';
    case 413: return hint(error) ?? 'Reduce the request size and try again.';
    case 423: return 'Ask the owner to unlock the canvas before editing it.';
    default: return retry;
  }
}

function result(value: unknown, secrets: unknown[]): NativeMcpResult {
  const hidden = secrets.filter((s): s is string => typeof s === 'string' && s.length > 0);
  const hub = hubHost();
  const privateText = (s: string) => credentialLike(s) || s.includes(hub) ||
    hidden.some(v => s === v || (v.length > 5 && s.includes(v)));
  // Agents edit what they read here, so links and fields such as a column's key must survive.
  let text = JSON.stringify(redactSensitive(value), (k, v) => {
    if (privateText(k)) return undefined;
    if (typeof v === 'string' && privateText(v)) return '[redacted]';
    return v;
  });
  if (Buffer.byteLength(text) > MAX_BYTES) {
    const note = '\n[Cut to 16384 UTF-8 bytes. Request a smaller page.]';
    const bytes = Buffer.from(text).subarray(0, MAX_BYTES - Buffer.byteLength(note));
    text = bytes.toString().replace(/\uFFFD$/, '') + note;
  }
  return { content: [{ type: 'text', text }] };
}

function stepKey(context: NativeToolContext, name: ToolName) {
  const call = context.callId || context.toolId;
  if (!call) throw new Advice('Provide a unique key for this edit.');
  const node = context.nodeId || context.state.nodeConfig?.graphNodeId || context.state.nodeId;
  const id = JSON.stringify([context.runId, node, name, call]);
  return 'op_' + createHash('sha256').update(id).digest('hex').slice(0, 26);
}

function client(access: ElementsAccess, signal: AbortSignal | null) {
  async function request(path: string, body?: unknown): Promise<Data> {
    const response = await hubRequest(access, path, body, signal);
    const data = await response.json().catch(() => null) as Data | null;
    if (!response.ok) {
      throw new Advice(advice(response.status, data?.error));
    }
    if (!data || typeof data !== 'object') throw new Advice(retry);
    return data;
  }

  async function host(input: unknown): Promise<string> {
    const answer = 'cn_' + access.conversationId;
    if (input === 'answer' || input === answer) return answer;
    if (access.mode !== 'canvas') throw new Advice('Use host "answer" because this run is limited to chat.');
    // The hub resolves this alias inside the transaction, including on first edit.
    if (input === 'canvas' || input === 'cv_default') return 'cv_default';
    if (!validId(input) || !/^(cv|cn|db)_/.test(input)) throw new Advice(denied);
    const target = await request('elements/hosts/' + encodeURIComponent(input));
    if (target.host !== input || (target.role !== 'owner' && target.role !== 'member')) throw new Advice(denied);
    return input;
  }

  async function directory(q = '', limit = 20, cursor?: string, shape?: string, kind?: string) {
    const query = new URLSearchParams({ q, limit: String(limit) });
    if (cursor) query.set('cursor', cursor);
    if (shape) query.set('shape', shape);
    if (kind) query.set('kind', kind);
    return request('elements/sources?' + query);
  }

  // Keep hub descriptors, including ownership and generation, out of model input.
  function remember(plan: Data) {
    const id = 'data_' + createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 20);
    const { plans } = access;
    plans.set(id, plan);
    if (plans.size > 128) plans.delete(plans.keys().next().value!);
    return id;
  }

  async function source(id: string, of?: string, q?: string) {
    if (!access.sources.length) throw new Advice(denied);
    if (id.startsWith('src_')) return request('elements/resolve', { ref: id });
    let plan = access.plans.get(id);
    if (!plan && of && access.sources.some(g => g === id || g.startsWith(id + ':'))) {
      // By name first, since the unfiltered page holds only 20.
      for (const name of [of.slice(0, 128), '']) {
        const { sources } = await directory(name, 20, undefined, undefined, id);
        const selected = sources.filter((s: Data) => s.id === of || s.title === of);
        if (selected.length === 1) plan = selected[0].descriptor;
        if (selected.length) break;
      }
    }
    if (!plan) throw new Advice('Find an available source first and read it by the returned id.');
    return request('elements/resolve', plan.kind === 'librarySearch' && q ? { ...plan, q } : plan);
  }

  // An edit may name a source by the id find returned. The hub only knows opened ones, so open it once and reuse
  // the result: a repeated edit must send the same body.
  async function opened(id: unknown): Promise<unknown> {
    if (typeof id !== 'string' || !id.startsWith('data_')) return id;
    const known = access.plans.get('ref:' + id);
    if (known) return known.ref;
    const { ref } = await source(id);
    access.plans.set('ref:' + id, { ref });
    return ref;
  }

  async function openSources(ops: Data[]): Promise<Data[]> {
    const own = new Set(ops.map(op => op.as));
    const swap = async (id: unknown) => own.has(id) ? id : opened(id);
    const ready: Data[] = [];
    for (const op of ops) {
      const next = structuredClone(op);
      const data = op.op === 'put' ? next.doc?.data : op.op === 'patch' ? next.set?.data : undefined;
      if (data) data.ref = await swap(data.ref);
      if (op.op === 'use' && next.slots) for (const [slot, id] of Object.entries(next.slots)) next.slots[slot] = await swap(id);
      ready.push(next);
    }
    return ready;
  }

  async function apply(path: string, body: Data) {
    const ops = await openSources(body.ops);
    try {
      return await request(path, { ...body, ops });
    } catch (err) {
      // The hub answers the same way for a wrong id and for Elements being off. Only one of them is worth another try.
      if (err instanceof Advice && err.message === unavailable && await elementsAvailable(access)) throw new Advice(unknownId);
      throw err;
    }
  }

  async function find(args: Data): Promise<Data> {
    const scope = args.scope ?? (args.forRef ? 'kinds' : args.forKind ? 'sources' : 'all');
    const limit = Math.min(20, Number(args.limit) || 20);
    const withSources = (scope === 'all' || scope === 'sources') && access.sources.length;
    const cursor = String(args.cursor ?? '');
    const q = String(args.q ?? '');
    const matches: Data[] = [];
    if (withSources && (scope === 'sources' || cursor.startsWith('sources:'))) {
      const page = await directory(q, limit, cursor.replace(/^sources:/, ''), args.shape);
      for (const s of page.sources) {
        const { descriptor, title, kind, shape, fields, fieldTypes } = s;
        if (args.forKind && !fits(args.forKind, { ...s, real: true })) continue;
        matches.push({ what: 'source', id: remember(descriptor), title, kind, shape, fields, fieldTypes });
      }
      return { matches, cursor: page.cursor && 'sources:' + page.cursor };
    }
    if (scope === 'all' && access.mode === 'canvas' && !args.shape && !args.forRef && !args.forKind) {
      const { canvases } = await request('canvases?conversationId=' + encodeURIComponent(access.conversationId));
      for (const canvas of canvases) matches.push({ what: 'host', id: canvas.canvasId, ...canvas });
    }
    if (scope === 'all' || scope === 'kinds') {
      const { catalog } = await request('elements/catalog');
      const fit = args.forRef ? (await source(args.forRef)).source : undefined;
      for (const [id, shapes] of Object.entries(catalog) as [string, string[]][]) {
        if ((!args.shape || shapes.includes(args.shape)) && (!fit || fits(id, fit))) {
          matches.push({ what: 'kind', id, shapes });
        }
      }
    }
    if (scope === 'all' || scope === 'saved') {
      const { saves } = await request('elements/saves');
      for (const save of saves) matches.push({ what: 'saved', id: save.save, ...save });
    }
    const filtered = matches.filter(m => [m.id, m.name, ...(m.shapes ?? [])].some(s => s?.toLowerCase().includes(q.toLowerCase())));
    const start = Math.max(0, Number(cursor) || 0);
    const end = start + limit;
    const next = end < filtered.length ? String(end) : withSources ? 'sources:' : undefined;
    if (withSources && !filtered.length) return find({ ...args, scope: 'sources', cursor: '' });
    return { matches: filtered.slice(start, end), cursor: next };
  }

  async function read(args: Data) {
    const { what, id, version } = args;
    if (what === 'host') {
      return request('elements/hosts/' + encodeURIComponent(await host(id)));
    }
    if (!validId(id)) throw new Advice(denied);
    switch (what) {
      case 'kind': {
        const { catalog } = await request('elements/catalog');
        if (!Object.prototype.hasOwnProperty.call(catalog, id)) throw new Advice('Find a supported kind before trying again.');
        const example = worked(id) ?? { v: 1, kind: id, title: 'Title', data: { ref: 'source' } };
        return { id, shapes: catalog[id], example, ...(id === 'compose' && { partsGuide }) };
      }
      case 'element':
      case 'render': {
        const rev = version == null ? '' : '?rev=' + encodeURIComponent(version);
        const item = await request('elements/items/' + encodeURIComponent(id) + rev);
        if (item.host !== 'cn_' + access.conversationId) await host(item.host);
        return item;
      }
      case 'saved': {
        const saved = await request('elements/saves/' + encodeURIComponent(id));
        if (version != null && version !== saved.version) throw new Advice('Read the latest saved version.');
        return saved;
      }
      case 'source':
      case 'page': {
        const resolved = await source(id, args.of, args.q);
        const s = resolved.source;
        const kind = fittingKinds(s)[0];
        const doc = kind && { v: 1, kind, title: 'Title', data: { ref: resolved.ref } };
        const info = { id: resolved.ref, fields: fields(s), doc };
        const start = Math.max(0, Number(args.cursor) || 0);
        const end = start + Math.min(100, Number(args.limit) || 20);
        if (!Array.isArray(s.value)) return { ...info, source: s };
        const rows = s.value.filter((row: unknown) => !args.q || (access.plans.get(id)?.kind ?? id) === 'librarySearch' ||
          JSON.stringify(row).toLowerCase().includes(String(args.q).toLowerCase()));
        const value = rows.slice(start, end).map((row: Data) => Array.isArray(args.fields) && row && typeof row === 'object'
          ? Object.fromEntries(Object.entries(row).filter(([k]) => args.fields.includes(k))) : row);
        return { ...info, source: { ...s, value }, cursor: end < rows.length ? String(end) : undefined };
      }
      default: throw new Advice('Set what to kind, source, page, saved, host, element or render.');
    }
  }

  return { request, host, find, read, apply };
}

async function execute(name: ToolName, args: Data, context: NativeToolContext): Promise<NativeMcpResult> {
  try {
    const access = elementsAccess(context.state, context.listedTools?.includes(name) === true, context.toolId, context.listedTools);
    if (!access || context.runId !== access.runId) return failure('Attach Elements to this conversation before using it.');
    const hub = client(access, context.abortSignal);
    let data: Data;
    let key: unknown;
    if (name === 'elements_find') data = await hub.find(args);
    else if (name === 'elements_read') data = await hub.read(args);
    else {
      const host = await hub.host(args.host);
      const path = 'elements/hosts/' + encodeURIComponent(host);
      if (name === 'elements_events') {
        const query = new URLSearchParams({ after: String(args.after), limit: String(args.limit ?? 50) });
        const deadline = Date.now() + Math.min(Number(args.waitMs) || 0, 15000);
        for (;;) {
          data = await hub.request(path + '/events?' + query);
          data.events = data.events.filter((e: Data) =>
            (!args.ids || args.ids.includes(e.id)) && (!args.types || args.types.includes(e.type)));
          const remaining = deadline - Date.now();
          if (data.events.length || data.more || remaining <= 0) break;
          query.set('after', String(data.through));
          await delay(Math.min(1000, remaining), undefined, { signal: context.abortSignal ?? access.signal });
        }
      } else {
        key = args.key ?? stepKey(context, name);
        const base = args.base;
        if (name === 'elements_apply') {
          data = await hub.apply(path + '/ops', { base, key, ops: args.ops });
        } else {
          const { roots, tags, slots, save, expectVersion } = args;
          data = await hub.request('elements/saves', {
            host, base, key, name: args.name, roots, tags, slots, save, expectVersion,
          });
        }
      }
    }
    return result(data, [key, access.headers['X-Internal-Key'], access.headers.Authorization?.slice(7)]);
  } catch (err) {
    return failure(err instanceof Advice ? err.message : retry);
  }
}

export function registerElements(registry: NativeToolRegistry) {
  // Schemas and descriptions come from @redbtn/elements. Cover every
  // handler here so a new upstream tool also requires an effect decision.
  const annotations: Record<ToolName, ToolAnnotations> = {
    elements_find: reads(),
    elements_read: reads(),
    elements_events: reads(),
    elements_apply: destroys(), // Operations can remove elements.
    elements_save: changes(), // Saves are versioned.
  };
  for (const { name, description, inputSchema } of tools) {
    registry.register(name, {
      server: 'elements', description, annotations: annotations[name], inputSchema,
      handler: (args, context) => execute(name, args, context),
    });
  }
}
