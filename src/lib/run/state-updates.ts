import { currentInvocation } from './identity';

type Fields = Record<string, any>;

// Protect run mirrors at the state root and data root. A userId inside
// ordinary application data (e.g. a returned document) is still legitimate.
const reserved = new Set([
  'userId', 'callerUserId', 'ownerUserId', 'accountId', 'accountTier', 'identity', 'identityId',
  'connectionIdentityUserId', 'secretsIdentityUserId', 'executionIdentity', 'secretsIdentity',
  'connectionOrgId', 'secretsOrgId', 'runsAsIdentityId', 'orgId', 'organizationId', 'actingOrgId', 'orgStamp',
  'runId', 'threadId', 'conversationId', 'graphId', 'agentId', 'automationId', 'automationRunId',
  'environmentId', 'workspaceId', 'checkoutId', 'ws', 'workspaceCheckout',
  'token', 'tokens', 'authToken', 'accessToken', 'refreshToken', 'apiKey', 'internalKey', 'credentials',
  'authorization', 'bearerToken', 'sessionToken', 'serviceToken', 'internalServiceKey', 'impersonateUserId',
  'sessionId', 'streamId', 'messageId', 'generationId', 'resumeFromRunId', 'connectionFetcher',
  'options', 'runPublisher', 'publisher', 'connectionManager', 'mcpClient', 'mcpRegistry',
  'neuronRegistry', '_graphRegistry', 'memory', 'meteringClient', 'graphPublisher', 'logger',
  '_capabilityScope', 'capabilityProfile', 'capabilityProfileOverride', 'authorizedAttachmentIds',
  '_abortController', '_subgraphDepth', '_subgraph', '_parallelContext', '_nodeExecToken',
  'previousRun', 'defaultNeuronId', 'defaultWorkerNeuronId',
]);
const inputSlots = new Set([
  '_configOverrides', '_secrets', '_automation', '_trigger', '_state', '_modelDrivenArgs', '_invokeGraphDepth',
]);
const unsafe = new Set(['__proto__', 'constructor', 'prototype']);
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

function blocked(parts: string[]): boolean {
  if (parts.some(p => unsafe.has(p))) return true;
  const [root, child] = parts[0] === 'data' ? parts.slice(1) : parts;
  return reserved.has(root) || inputSlots.has(root) ||
    (root === 'input' && inputSlots.has(child)) ||
    (root === 'parameters' && reserved.has(child));
}

/** Filter before expansion of dotted paths and before any merge, including
 * multi-field transforms, entire data objects and parallel Redis overlays. */
export function stepUpdates(update: Fields, prefix: string[] = []): Fields {
  const clean: Fields = {};
  for (const [key, value] of Object.entries(update ?? {})) {
    const path = [...prefix, ...key.split('.')];
    const container = ['data', 'input', 'data.input', 'parameters', 'data.parameters'].includes(path.join('.'));
    if (blocked(path) || (container && !object(value))) {
      console.warn('[run] Ignoring write to reserved field', path.join('.'));
      continue;
    }
    clean[key] = container ? stepUpdates(value, path) : value;
  }
  return clean;
}

// A checkpoint can predate the write filter. Retain application fields,
// replacing protected slots (including absent slots) from this invocation.
function restoreFields(fields: Fields, initial: Fields, prefix: string[]): Fields {
  const restored = { ...fields };
  for (const key of new Set([...Object.keys(fields), ...Object.keys(initial)])) {
    const path = [...prefix, ...key.split('.')];
    if (blocked(path)) {
      if (Object.prototype.hasOwnProperty.call(fields, key) && JSON.stringify(fields[key]) !== JSON.stringify(initial[key])) {
        console.warn('[run] Ignoring restored reserved field', path.join('.'));
      }
      if (Object.prototype.hasOwnProperty.call(initial, key) && !unsafe.has(key)) restored[key] = initial[key];
      else delete restored[key];
    } else if (['data', 'input', 'data.input', 'parameters', 'data.parameters'].includes(path.join('.'))) {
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
  if (channel === 'data' && object(value)) return stepUpdates(value, ['data']);
  if (channel === 'data' || blocked(channel.split('.'))) {
    console.warn('[run] Ignoring pending write to reserved field', channel);
    return channel === 'data' ? {} : initial[channel];
  }
  return value;
}
