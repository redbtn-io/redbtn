import { isDeepStrictEqual } from 'node:util';
import { currentInvocation } from './identity';

type Fields = Record<string, any>;

// Root-level infrastructure is read by contextLookup. Workspace clients
// also support direct injection in neuronExecutor and workspace-common.
// data.memory, data.logger etc. are ordinary application values.
const services = new Set([
  'runPublisher', 'publisher', 'graphPublisher', 'logger', 'neuronRegistry', 'graphRegistry',
  'mcpRegistry', 'mcpClient', 'memory', 'meteringClient', 'connectionManager', 'connectionFetcher',
  'parameters', 'toolToolsConfig', 'capabilityProfile', 'workspaceRepository', 'workspaceDb', 'workspaceQueue',
]);
const engine = new Set([
  '_graphRegistry', '_capabilityScope', '_abortController', '_subgraphDepth', '_subgraph',
  '_parallelContext', '_nodeExecToken', '_currentGraphNodeId', '_currentStepIndex', '_currentStepStreamToUser',
]);
const inputSlots = new Set([
  '_configOverrides', '_secrets', '_automation', '_trigger', '_state', '_modelDrivenArgs', '_invokeGraphDepth',
]);
// Executors append these records to their own results. They can be copied
// through a loop or checkpoint but cannot be selected as an output field.
const records = new Set(['_cli', '_stepErrors', '_fallback', '_shippedPrs', '_savedFiles']);
const aliases = new Set(['memory', 'publisher', 'logger']);
const containers = new Set(['data', 'input', 'data.input', 'parameters', 'data.parameters']);
const own = (obj: any, key: string) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

// VM expressions and null-prototype dictionaries can copy the same JSON fields.
export function plainRecord(value: unknown): boolean {
  if (!object(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function blocked(parts: string[]): boolean {
  if (parts.includes('__proto__')) return true;
  const offset = parts[0] === 'data' ? 1 : 0;
  const root = parts[offset], child = parts[offset + 1];
  // `data._trigger` is an ordinary value: the engine reads the slot in `input` only,
  // and redScan's nodes write their dispatcher's answer to it.
  return services.has(parts[0]) || engine.has(root) || (inputSlots.has(root) && root !== '_trigger') ||
    (['input', 'parameters'].includes(root) && (engine.has(child) || inputSlots.has(child)));
}

export class ReservedFieldError extends Error {
  constructor(path: string) {
    super(`A step cannot write to the reserved field "${path}".`);
  }
}

export function checkOutputField(field: string): void {
  const path = field.split('.');
  if (aliases.has(path[0])) return;
  if (blocked(path) || (path[0] === 'data' && records.has(path[1]))) {
    throw new ReservedFieldError(field);
  }
}

// Keep the original reference on the common path. Copy only the branches
// containing a dropped key, including objects nested in arrays.
export function cleanValue<T>(value: T, seen?: WeakSet<object>): T {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
  if (seen?.has(value)) return value;
  seen ??= new WeakSet();
  seen.add(value);
  const source = value as Fields;
  let result = source;
  for (const key of Object.keys(source)) {
    const child = source[key];
    if (key !== '__proto__' && (!child || typeof child !== 'object')) continue;
    const clean = key === '__proto__' ? undefined : cleanValue(child, seen);
    if (key !== '__proto__' && child === clean) continue;
    if (result === source) result = Array.isArray(source) ? source.slice() : Object.fromEntries(Object.entries(source));
    if (key === '__proto__') delete result[key];
    else result[key] = clean;
  }
  seen.delete(value);
  return result as T;
}

export function stepUpdates(update: Fields, prefix: string[] = [], state?: Fields): Fields {
  return validateUpdate(update, prefix, false, state ?? currentInvocation()?.initial);
}

export function executorUpdates(update: Fields, state?: Fields): Fields {
  return validateUpdate(update, [], true, state ?? currentInvocation()?.initial);
}

function validateUpdate(update: Fields, prefix: string[], includeRecords: boolean, state?: Fields): Fields {
  const result: Fields = {};
  for (const key of Object.keys(update ?? {})) {
    if (key === '__proto__') continue;
    const value = update[key];
    const parts = key.split('.');
    const alias = !prefix.length && aliases.has(parts[0]);
    const path = alias ? ['data', ...parts] : prefix.length ? prefix.concat(parts) : parts;
    const field = path === parts ? key : path.join('.');
    if (blocked(path) || (!includeRecords && path[0] === 'data' && records.has(path[1]))) {
      let prior = state;
      for (const part of path) {
        if (!own(prior, part)) throw new ReservedFieldError(field);
        prior = prior![part];
      }
      if (isDeepStrictEqual(prior, value, { skipPrototype: true })) continue;
      throw new ReservedFieldError(field);
    }
    result[alias ? 'data.' + key : key] = object(value) && containers.has(field)
      ? validateUpdate(value, path, includeRecords, state) : cleanValue(value);
  }
  return result;
}

// Fields of `state.data` before a step, and of the objects in it that were
// merged for this step alone. All others are shared with the state itself.
interface DataRecord { fields: Fields; merged: Map<string, DataRecord> }

/** `updates` are the values earlier steps of the node returned, by field. */
export function recordData(data: Fields = {}, live?: Fields, updates: Fields = {}, seen = new WeakSet<object>()): DataRecord {
  const merged: DataRecord['merged'] = new Map();
  if (data !== live) for (const key of Object.keys(data)) {
    const value = data[key];
    if (!object(value) || value === live?.[key] || value === updates['data.' + key] || seen.has(value) ||
        !plainRecord(value)) continue;
    seen.add(value);
    merged.set(key, recordData(value, object(live?.[key]) ? live![key] : undefined, {}, seen));
  }
  return { fields: { ...data }, merged };
}

/**
 * Steps may write straight into `state.data`. When a step ran on a copy of it,
 * bring those writes back to `live`, so the next step and node see them. What
 * the step also returned is left to the normal update, and engine fields stay
 * as they were. Gives the changed fields as updates.
 */
export function keepDirectWrites(
  live: Fields | undefined, before: DataRecord, after: Fields, returned: Fields = {}, path: string[] = ['data'],
): Array<[string, unknown]> {
  const changed: Array<[string, unknown]> = [];
  for (const key of new Set([...Object.keys(before.fields), ...Object.keys(after)])) {
    const parts = [...path, key], field = parts.join('.');
    if (blocked(parts) || own(returned, field) || (path.length === 1 && own(returned.data, key))) continue;
    if (own(before.fields, key) === own(after, key) && Object.is(before.fields[key], after[key])) {
      const inner = before.merged.get(key);
      if (inner) changed.push(...keepDirectWrites(object(live?.[key]) ? live![key] : undefined, inner, after[key], returned, parts));
      continue;
    }
    if (live && own(after, key)) live[key] = after[key];
    else if (live) delete live[key];
    if (!key.includes('.')) changed.push([field, after[key]]); // a dotted name is no path
  }
  return changed;
}

/** Loops, child graphs and snapshots include engine fields they inherited.
 * Their actual step writes were validated separately, before merging. */
export function applicationFields(fields: Fields, prefix: string[] = []): Fields {
  return restoreFields(fields, {}, prefix);
}

// A checkpoint can predate the write filter. Retain application fields,
// replacing protected slots (including absent slots) from this invocation.
function restoreFields(fields: Fields, initial: Fields, prefix: string[]): Fields {
  const restored = Object.fromEntries(Object.entries(fields));
  for (const key of new Set([...Object.keys(fields), ...Object.keys(initial)])) {
    const path = [...prefix, ...key.split('.')];
    if (blocked(path)) {
      if (Object.prototype.hasOwnProperty.call(initial, key) && key !== '__proto__') restored[key] = initial[key];
      else delete restored[key];
    } else if ((object(fields[key]) || object(initial[key])) && ['data', 'input', 'data.input', 'parameters', 'data.parameters'].includes(path.join('.'))) {
      restored[key] = restoreFields(object(fields[key]) ? fields[key] : {}, initial[key] ?? {}, path);
    }
  }
  return restored;
}

export function restoreRunChannels(channels: Fields): Fields {
  const initial = currentInvocation()?.initial;
  if (!initial || !object(channels)) return channels;
  // Do not introduce infrastructure or top-level channels that LangGraph
  // did not serialize. Only data is always present on a running graph.
  const seed = Object.fromEntries(Object.entries(initial).filter(([key]) =>
    key !== '_abortController' && Object.prototype.hasOwnProperty.call(channels, key)));
  const result = restoreFields(channels, seed, []);
  if (object(result.__start__)) result.__start__ = restoreRunChannels(result.__start__);
  return result;
}

export function restoreRunWrite(channel: string, value: unknown) {
  const initial = currentInvocation()?.initial;
  if (!initial) return value;
  if (channel === '__start__' && object(value)) return restoreRunChannels(value);
  if (channel === 'data' && object(value)) return applicationFields(value, ['data']);
  if (channel === 'data' || blocked(channel.split('.'))) {
    return channel === 'data' ? {} : initial[channel];
  }
  return value;
}
