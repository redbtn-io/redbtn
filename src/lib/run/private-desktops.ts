import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import type { NativeToolContext } from '../tools/native-registry';
import { resolveWebappBase } from '../permissions/persist-denial';
import { getCapabilityScopeKey } from './contextLookup';
import { runControlRegistry, type RunControlContext } from './RunControlRegistry';

export interface PrivateDesktopStream {
  streamId: string;
  sessionId: string;
  agentId: string;
}

interface RunIdentity {
  kind: 'run';
  runId: string;
  graphId: string;
  agentId: string;
}
type Identity = RunIdentity | (PrivateDesktopStream & { kind: 'stream' });
export type DesktopOperation = 'start' | 'status' | 'request' | 'end';

interface Caller {
  userId: string;
  identity: Identity;
  run?: RunControlContext;
}

// State is checkpointed and writable by graph steps. Correlate its run ID
// with the *actual* invocation, including concurrent steps and nested runs.
// A stale task cannot inherit a later registration with the same ID.
// `profile` is the capability scope the running graph was entered with.
// `subgraphs` lists the subgraphs entered on the way here, outermost first.
const activeRun = new AsyncLocalStorage<{ run: RunControlContext; owner: RunControlContext['privateDesktop']; scope?: string; profile?: string; subgraphs?: readonly string[] }>();

export function withPrivateDesktopRun<T>(run: RunControlContext, execute: () => T): T {
  return activeRun.run({ run, owner: run.privateDesktop }, execute);
}

// Only graphExecutor can enter a trusted subgraph scope. A model-written
// state field cannot borrow another invocation's grant or drop a restriction.
export function withPrivateDesktopScope<T>(scope: string | undefined, execute: () => T, profile = scope, graphId?: string): T {
  const current = activeRun.getStore();
  if (!current) return execute();
  const subgraphs = graphId === undefined ? current.subgraphs : [...(current.subgraphs ?? []), graphId];
  return activeRun.run({ ...current, scope: scope ?? current.scope, profile, subgraphs }, execute);
}

/** Undefined in the run's own graph, and outside a run. */
export function activeCapabilityScope(): string | undefined {
  return activeRun.getStore()?.profile;
}

/** Trusted enclosing scope even when an input mapping starts with empty data. */
export function enclosingGrantScope(): string | undefined {
  return activeRun.getStore()?.scope;
}

/** The subgraphs this code runs inside, outermost first. Empty in the run's own graph. */
export function activeSubgraphs(): readonly string[] {
  return activeRun.getStore()?.subgraphs ?? [];
}

/** The run this code executes for, whatever its state says. Undefined outside a run. */
export function activeRunContext(): RunControlContext | undefined {
  return activeRun.getStore()?.run;
}

export function isCurrentRun(run: RunControlContext): boolean {
  const active = activeRun.getStore();
  return active?.run === run && active.owner === run.privateDesktop && runControlRegistry.get(run.runId) === run;
}

// No state, arguments or credentials provided by a graph are forwarded to
// the privileged endpoint. Only the registry creates the dispatch object.
const callers = new WeakMap<NativeToolContext, Caller>();
const valid = (v: unknown): v is string =>
  typeof v === 'string' && !!v && v.length <= 256 && v === v.trim() && !/\p{Cc}/u.test(v);

export function privateDesktopContext(context: NativeToolContext): NativeToolContext | null {
  if (!context?.state || context.abortSignal?.aborted || !process.env.INTERNAL_SERVICE_KEY?.trim()) return null;
  const { state, privateDesktopStream: stream, runId } = context;
  let caller: Caller;
  if (stream) {
    // dispatchNativeTool stamps the session on the context, outside the state
    // the model can influence. No ordinary graph or token-only call qualifies.
    if (activeRun.getStore() || runId !== null || state.runId || state.data?.runId || context.privateDesktopAgentId ||
        !valid(state.userId) || !valid(stream.streamId) || !valid(stream.sessionId) || !valid(stream.agentId) ||
        stream.streamId !== state.streamId || stream.sessionId !== state.sessionId) return null;
    const { streamId, sessionId, agentId } = stream;
    caller = { userId: state.userId, identity: { kind: 'stream', streamId, sessionId, agentId } };
  } else {
    // `data.runId` may be a graph's own field. It counts only without a top-level one.
    if (!valid(runId) || (state.runId ?? state.data?.runId ?? runId) !== runId) return null;
    const scope = activeRun.getStore()?.scope;
    if (scope !== state.data?._capabilityScope || (scope && getCapabilityScopeKey(state) !== scope)) return null;
    const run = runControlRegistry.get(runId);
    const owner = run?.privateDesktop;
    const agentId = context.privateDesktopAgentId ?? (valid(context.nodeId) ? 'node-' + context.nodeId : null);
    if (!run || !isCurrentRun(run) || run.controller.signal.aborted || !owner || !valid(agentId) ||
        !valid(owner.userId) || !valid(owner.graphId)) return null;
    caller = { userId: owner.userId, identity: { kind: 'run', runId, graphId: owner.graphId, agentId }, run };
  }
  const clean: NativeToolContext = {
    publisher: null,
    nodeId: context.nodeId,
    toolId: context.toolId,
    runId,
    abortSignal: context.abortSignal,
    privateDesktopStream: stream,
    state: {
      userId: caller.userId,
      agentId: caller.identity.agentId,
      ...(caller.identity.kind === 'run'
        ? { runId, graphId: caller.identity.graphId, data: { _capabilityScope: state.data?._capabilityScope } }
        : { capabilityProfile: state.capabilityProfile }),
    },
  };
  callers.set(clean, caller);
  return clean;
}

async function post(caller: Caller, op: DesktopOperation, request?: object, signal?: AbortSignal): Promise<Record<string, any>> {
  const key = process.env.INTERNAL_SERVICE_KEY;
  const base = resolveWebappBase();
  if (!key?.trim() || !base) throw new Error('Private desktop service is unavailable.');
  const deadline = AbortSignal.timeout(op === 'end' ? 4000 : 14000);
  // Generic internal HTTP tools can forward service credentials but must
  // never be able to impersonate an agent or replay an old desktop input.
  const raw = JSON.stringify({ op, identity: caller.identity, request });
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const signature = createHmac('sha256', key)
    .update(['private-desktop-v1', caller.userId, timestamp, nonce, raw].join('\n'))
    .digest('hex');
  const response = await fetch(new URL('/api/internal/private-desktops/agent', base), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-User-Id': caller.userId, 'X-Internal-Key': key,
      'X-Private-Desktop-Timestamp': timestamp,
      'X-Private-Desktop-Nonce': nonce,
      'X-Private-Desktop-Signature': signature,
    },
    body: raw,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  const body = await response.json() as Record<string, any> | null;
  if (!response.ok || !body || body.ok !== true || body.error != null) {
    const code = body?.error?.code;
    if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)) return { error: code };
    throw new Error('Private desktop service rejected the request.');
  }
  return body;
}

/** Dispatch only after the capability and durable audit checks. */
export async function callPrivateDesktop(context: NativeToolContext, op: DesktopOperation, request?: object) {
  const caller = callers.get(context);
  if (!caller) throw new Error('Private desktop caller is missing.');
  const { identity, run } = caller;
  const signals = [context.abortSignal, run?.controller.signal].filter((s): s is AbortSignal => !!s);
  const signal = AbortSignal.any(signals);
  if (signal.aborted || (run && !isCurrentRun(run))) throw new Error('Agent ended.');
  // Register before sending start. Cancellation or a lost response may leave a
  // spawn in flight. The idempotent end request also covers that case.
  if (op === 'start' || op === 'request') run?.privateDesktop?.agents.add(identity.agentId);
  const result = await post(caller, op, request, signal);
  signal.throwIfAborted();
  if (op === 'end' && (result.status === 'ended' || result.status === 'none')) {
    run?.privateDesktop?.agents.delete(identity.agentId);
  }
  return result;
}

/** Independent of the cancelled run signal. The hub retains human takeovers. */
export async function endPrivateDesktopAgents(run: RunControlContext | undefined, agentId?: string): Promise<void> {
  if (!run?.privateDesktop?.agents.size) return;
  const { userId, graphId, agents } = run.privateDesktop;
  const ids = agentId ? (agents.has(agentId) ? [agentId] : []) : [...agents];
  await Promise.all(ids.map(async id => {
    agents.delete(id);
    try {
      const reply = await post({ userId, identity: { kind: 'run', runId: run.runId, graphId, agentId: id } }, 'end');
      if (['none', 'ended', 'paused'].includes(reply.status)) return;
    } catch { /* the run may have already terminated */ }
    // One more attempt at run teardown, then the hub's expiry sweeper.
    agents.add(id);
    console.warn('[private_desktop] cleanup not confirmed for run', run.runId);
  }));
}
