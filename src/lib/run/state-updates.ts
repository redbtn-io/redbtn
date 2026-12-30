import { currentInvocation } from './identity';

type Fields = Record<string, any>;

// Root-level infrastructure is read by contextLookup. Workspace clients
// also support direct injection in neuronExecutor and workspace-common.
// data.memory, data.logger etc. are ordinary application values.
const services = new Set([
  'runPublisher', 'publisher', 'graphPublisher', 'logger', 'neuronRegistry', 'graphRegistry',
  'mcpRegistry', 'mcpClient', 'memory', 'meteringClient', 'connectionManager', 'connectionFetcher',
  'workspaceRepository', 'workspaceDb', 'workspaceQueue',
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
const unsafe = new Set(['__proto__', 'constructor', 'prototype']);
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

function blocked(parts: string[]): boolean {
  if (parts.some(p => unsafe.has(p))) return true;
  const [root, child] = parts[0] === 'data' ? parts.slice(1) : parts;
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
  if (blocked(path) || (path[0] === 'data' && records.has(path[1]))) {
    throw new ReservedFieldError(field);
  }
}

function validateKeys(value: unknown, path: string[], seen: WeakSet<object>) {
  if ((!object(value) && !Array.isArray(value)) || seen.has(value) || ArrayBuffer.isView(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (unsafe.has(key)) throw new ReservedFieldError([...path, key].join('.'));
    validateKeys(child, [...path, key], seen);
  }
}

/** Validate the entire update before expanding dotted paths or merging any fields. */
export function stepUpdates(update: Fields, prefix: string[] = []): Fields {
  return validateUpdate(update, prefix, false);
}

/** A validated destination plus the executor's own accounting records. */
export function executorUpdates(update: Fields): Fields {
  return validateUpdate(update, [], true);
}

function validateUpdate(update: Fields, prefix: string[], includeRecords: boolean): Fields {
  for (const [key, value] of Object.entries(update ?? {})) {
    const path = [...prefix, ...key.split('.')];
    if (blocked(path) || (!includeRecords && path[0] === 'data' && records.has(path[1]))) {
      throw new ReservedFieldError(path.join('.'));
    }
    if (object(value) && ['data', 'input', 'data.input', 'parameters', 'data.parameters'].includes(path.join('.'))) {
      validateUpdate(value, path, includeRecords);
    } else {
      validateKeys(value, path, new WeakSet());
    }
  }
  return update;
}

/** Loops, child graphs and snapshots include engine fields they inherited.
 * Their actual step writes were validated separately, before merging. */
export function applicationFields(fields: Fields, prefix: string[] = []): Fields {
  return restoreFields(fields, {}, prefix);
}

// A checkpoint can predate the write filter. Retain application fields,
// replacing protected slots (including absent slots) from this invocation.
function restoreFields(fields: Fields, initial: Fields, prefix: string[]): Fields {
  const restored = { ...fields };
  for (const key of new Set([...Object.keys(fields), ...Object.keys(initial)])) {
    const path = [...prefix, ...key.split('.')];
    if (blocked(path)) {
      if (Object.prototype.hasOwnProperty.call(initial, key) && !unsafe.has(key)) restored[key] = initial[key];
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
