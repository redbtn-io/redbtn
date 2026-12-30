import { ObjectId } from 'mongodb';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runControlRegistry, type RunControlContext } from './RunControlRegistry';
import type { RunOrgStamp } from './meteringClient';

interface Subjects {
  userId: string;
  connectionIdentityUserId?: string;
  connectionOrgId?: string;
  secretsOrgId?: string;
  secretsIdentity?: 'owner' | 'caller';
  runsAsIdentityId?: string;
  orgStamp?: RunOrgStamp;
  conversationId?: string;
  threadId?: string;
  messageId?: string;
  generationId?: string;
  graphId?: string;
  runId?: string;
  agentId?: string;
  accountTier?: number;
  authToken?: string;
  /** Verified bearer for the connection principal, separate from owner authentication. */
  gatewayToken?: string;
  sessionId?: string;
  streamId?: string;
  /** The earlier run this one continues, once its owner was verified at start. */
  previousRunId?: string;
}

export type RunIdentity = Readonly<Subjects & { actor: string }>;
/** Server-decided subjects. Deliberately excludes services, credentials and job input. */
export type RunOwner = Pick<RunIdentity, 'userId' | 'connectionIdentityUserId' | 'connectionOrgId' |
  'secretsOrgId' | 'orgStamp' | 'runsAsIdentityId'>;

/** Stable across queue reservation, worker execution and durable checkpoints. */
export function runOwnerKey(owner: RunOwner): string {
  return JSON.stringify([owner.userId, owner.connectionIdentityUserId, owner.connectionOrgId,
    owner.secretsOrgId, owner.orgStamp?.orgId, owner.orgStamp?.actingOrgId, owner.orgStamp?.onBehalfOf,
    owner.runsAsIdentityId, owner.orgStamp?.identityId]);
}

type Publisher = Record<string, any>;
export interface RunIdentityContext {
  state?: Record<string, any>;
  publisher?: Publisher | null;
  runId?: string | null;
}

function valid(id: unknown): id is string {
  return typeof id === 'string' && !!id && id === id.trim() && !/\p{Cc}/u.test(id);
}

function subjectId(value: unknown, field: string): string {
  const id = value instanceof ObjectId ? value.toHexString() : typeof value === 'string' ? value.trim() : '';
  if (!valid(id)) throw new Error('Invalid run identity field ' + field);
  return id;
}

type SubjectInput = Omit<Subjects, 'userId' | 'connectionIdentityUserId'> & {
  userId: string | ObjectId;
  connectionIdentityUserId?: string | ObjectId;
};

/** Snapshot only server-supplied fields. Never spread RunOptions (it contains services). */
export function createRunIdentity(s: SubjectInput): RunIdentity {
  const userId = subjectId(s.userId, 'userId');
  const connectionIdentityUserId = s.connectionIdentityUserId == null ||
    (typeof s.connectionIdentityUserId === 'string' && !s.connectionIdentityUserId.trim())
    ? undefined : subjectId(s.connectionIdentityUserId, 'connectionIdentityUserId');
  const { connectionOrgId, secretsOrgId, secretsIdentity,
    runsAsIdentityId, conversationId, threadId, messageId, generationId, graphId, runId, agentId, accountTier, authToken,
    gatewayToken, sessionId, streamId, previousRunId } = s;
  const actor = connectionIdentityUserId ?? (connectionOrgId ? 'org:' + connectionOrgId : userId);
  if (connectionOrgId && (!valid(connectionOrgId) || actor !== 'org:' + connectionOrgId)) {
    throw new Error('Invalid run identity field connectionOrgId or connectionIdentityUserId');
  }
  return Object.freeze({ userId, actor, connectionIdentityUserId, connectionOrgId, secretsOrgId,
    secretsIdentity, runsAsIdentityId, conversationId, threadId, messageId, generationId, graphId, runId, agentId, accountTier, authToken,
    gatewayToken, sessionId, streamId, previousRunId, orgStamp: s.orgStamp && Object.freeze({ ...s.orgStamp }) });
}

interface Invocation {
  run: RunControlContext;
  loans?: RunControlContext['environmentLoans'];
  identity?: RunIdentity;
  owner: RunControlContext['privateDesktop'];
  scope?: string;
  scopeSignal?: AbortSignal;
  initial?: Record<string, any>;
}

// Bind the actual registration, not just its name. Async children of a completed
// invocation must never borrow a subsequent registration with the same id.
const invocation = new AsyncLocalStorage<Invocation>();
// Tool callbacks can run without a registered graph (e.g. voice).
const toolPass = new AsyncLocalStorage<boolean>();
export const withToolPass = <T>(execute: () => T) => toolPass.run(true, execute);
export const indirectStart = () => !!(currentInvocation() || toolPass.getStore() || standalone.getStore());
export const currentInvocation = () => invocation.getStore();

/** New runs, including detached children, own their complete lifecycle. */
export function outsideRun<T>(execute: () => T): T {
  return invocation.exit(() => standalone.exit(execute));
}

export function withRunContext<T>(run: RunControlContext, execute: () => T, initial?: Invocation['initial']): T {
  const identity = registeredIdentity(run);
  return invocation.run({ run, loans: run.environmentLoans, identity, owner: run.privateDesktop, initial }, execute);
}

export function withGraphScope<T>(scope: string | undefined, execute: () => T, initial?: Invocation['initial'],
  signal?: AbortSignal): T {
  const active = currentInvocation();
  if (active) return invocation.run({ ...active,
    scopeSignal: active.scopeSignal && signal ? AbortSignal.any([active.scopeSignal, signal]) : signal ?? active.scopeSignal,
    scope: scope ?? active.scope, initial: initial ?? active.initial }, execute);
  const bound = standalone.getStore();
  return bound && scope ? standalone.run({ ...bound, scope }, execute) : execute();
}

/** Profile scope of the graph executing here, in a run or in a session without one. */
export const currentGraphScope = () => (currentInvocation() ?? standalone.getStore())?.scope;

// Standalone executors (local hub, stream callbacks, scheduled work) can
// bind an authenticated publisher without allocating a graph or interrupt id.
const standalone = new AsyncLocalStorage<{ identity?: RunIdentity; publisher?: Publisher; scope?: string }>();

export function withRunPublisher<T>(publisher: Publisher, execute: () => T): T {
  return standalone.run({ identity: publisherIdentity(publisher), publisher }, execute);
}

/**
 * Only the dispatcher's runId can re-enter a registered worker from a socket
 * or direct tool call. Preserve an active scope (including stale bindings).
 */
export function withDispatcher<T>(context: RunIdentityContext, execute: () => T): T {
  if (currentInvocation() || standalone.getStore()) return execute();
  const run = runControlRegistry.get(context?.runId ?? undefined);
  const publisher = context?.publisher;
  if (run?.identity || run?.runPublisher?.user) {
    if (publisher?.user && runOwnerKey(publisherIdentity(publisher, run.runId)) !== runOwnerKey(registeredIdentity(run)!)) {
      throw new RunAccessError('Run is unavailable to this caller.');
    }
    return withRunContext(run, execute);
  }
  if (!publisher?.user) {
    const server = stateOnlyIdentity(context);
    return server ? standalone.run({ identity: server, publisher: { user: server.userId } }, execute) : execute();
  }
  const identity = publisherIdentity(publisher, context.runId ?? undefined);
  return standalone.run({ identity, publisher }, execute);
}

export function boundPublisher() {
  const active = currentInvocation();
  return active ? active.run.runPublisher : standalone.getStore()?.publisher;
}

function publisherIdentity(publisher: Publisher, runId?: string): RunIdentity {
  const owner = publisher.owner ?? publisher;
  return createRunIdentity({
    userId: owner.userId ?? publisher.user, runId: runId ?? publisher.id,
    connectionIdentityUserId: owner.connectionIdentityUserId, secretsIdentity: publisher.secretsIdentity,
    connectionOrgId: owner.connectionOrgId, secretsOrgId: owner.secretsOrgId,
    orgStamp: owner.orgStamp, runsAsIdentityId: owner.runsAsIdentityId,
    conversationId: publisher.conversationId, threadId: publisher.threadId,
    messageId: publisher.messageId, generationId: publisher.generationId, authToken: publisher.authToken,
    gatewayToken: publisher.gatewayToken, sessionId: publisher.sessionId, streamId: publisher.streamId,
    graphId: publisher.graphId ?? publisher.state?.graphId, agentId: publisher.agentId, accountTier: publisher.accountTier,
    previousRunId: publisher.previousRunId,
  });
}

export class RunAccessError extends Error {}

export function registeredIdentity(run: RunControlContext): RunIdentity | undefined {
  if (run.identity) return run.identity;
  if (run.runPublisher?.user) return publisherIdentity(run.runPublisher, run.runId);
}

/** Native dispatch can suppress progress (publisher: null). Its runId is a
 * dispatcher field. Graph executors use the bound invocation directly. */
export function runIdentity(context?: RunIdentityContext | null): RunIdentity | undefined {
  const active = currentInvocation();
  const bound = standalone.getStore();
  if (!active && bound) return bound.identity;
  const run = active?.run ?? runControlRegistry.get(context?.runId ?? undefined);
  if (active && runControlRegistry.get(active.run.runId) !== active.run) return;
  if (active?.identity) return active.identity;
  if (run?.identity) return run.identity;
  // Earlier workers register a publisher only. Direct hub / stream dispatch
  // can supply the same authenticated publisher without registering a graph.
  const publisher = run?.runPublisher ?? context?.publisher;
  if (publisher?.user) return publisherIdentity(publisher, run?.runId ?? context?.runId ?? undefined);
  if (!active && !run && context) return stateOnlyIdentity(context);
}

// Direct server calls have no dispatcher envelope. Never retry this path
// from a graph (even after unregister), a socket, or a native tool context.
function stateOnlyIdentity(context: RunIdentityContext): RunIdentity | undefined {
  if (!context?.state || Object.keys(context).some(k => k !== 'state')) return;
  return serverIdentity(context.state);
}

export function serverIdentity(state: any): RunIdentity | undefined {
  if (currentInvocation() || standalone.getStore()) return;
  const userId = state?.userId ?? state?.data?.userId ?? state?.data?.options?.userId;
  if (!userId) return;
  const runId = state.runId ?? state.data?.runId;
  if (runId && runControlRegistry.get(runId)) return;
  return createRunIdentity({ userId, runId,
    connectionIdentityUserId: state.connectionIdentityUserId ?? state.callerUserId ?? state.data?.callerUserId,
    graphId: state.graphId ?? state.data?.graphId,
    conversationId: state.conversationId ?? state.data?.conversationId,
    messageId: state.messageId, generationId: state.generationId, authToken: state.authToken });
}

/** For state that only graph steps wrote: it never supplies an identity.
 * Whatever is already bound stays in force. */
export function withoutStateIdentity<T>(execute: () => T): T {
  return currentInvocation() || standalone.getStore() ? execute() : standalone.run({}, execute);
}

export function withServerIdentity<T>(identity: RunIdentity, execute: () => T): T {
  return standalone.run({ identity, publisher: { user: identity.userId, id: identity.runId } }, execute);
}

export function requireRunIdentity(context?: RunIdentityContext | null): RunIdentity {
  const identity = runIdentity(context);
  if (!identity) throw new Error('No trusted run userId available');
  return identity;
}

export function resolveRunOwnerUserId(context?: RunIdentityContext | null): string | null {
  return runIdentity(context)?.userId ?? null;
}

export function resolveRunUserId(context?: RunIdentityContext | null): string | null {
  return runIdentity(context)?.actor ?? null;
}

export function resolveRunUserIdOrEmpty(context?: RunIdentityContext | null): string {
  return resolveRunUserId(context) ?? '';
}

/** Options inherited by a separate child run. Its lock and conversation are independent. */
export function childSubjects(context: RunIdentityContext) {
  const { connectionIdentityUserId, connectionOrgId, secretsOrgId, secretsIdentity,
    runsAsIdentityId, orgStamp } = requireRunIdentity(context);
  return { connectionIdentityUserId, connectionOrgId, secretsOrgId, secretsIdentity, runsAsIdentityId, orgStamp };
}

/** Gateway requests take only a bearer. Never send hub service credentials. */
export function gatewayHeaders(token: string) {
  return { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
}

export function serviceHeaders(userId: string, contentType: string | null = 'application/json',
  authToken?: string, key = process.env.INTERNAL_SERVICE_KEY): Record<string, string> {
  if (!valid(userId)) throw new Error('No trusted run userId available');
  const headers: Record<string, string> = { 'X-User-Id': userId };
  if (contentType) headers['Content-Type'] = contentType;
  if (authToken) headers.Authorization = 'Bearer ' + authToken;
  if (key) headers['X-Internal-Key'] = key;
  return headers;
}

export function globalStateOptions(state?: any) {
  const { userId, graphId, authToken } = requireRunIdentity({ state });
  return { userId, workflowId: graphId, authToken };
}

export function buildHeaders(context: RunIdentityContext, contentType: string | null = 'application/json', asActor = false) {
  const identity = requireRunIdentity(context);
  const userId = asActor ? identity.actor : identity.userId;
  return serviceHeaders(userId, contentType, userId === identity.userId ? identity.authToken : undefined);
}

/** The registered Elements turn supplies the message and agent for this request. */
export function buildElementsHeaders(context: RunIdentityContext, runId: string, messageId: string, agentId?: string) {
  const headers = buildHeaders(context, 'application/json', true);
  if (headers.Authorization) delete headers['X-Internal-Key'];
  else if (!headers['X-Internal-Key']) return;
  headers['X-Run-Id'] = runId;
  headers['X-Message-Id'] = messageId;
  if (agentId) headers['X-Agent-Id'] = agentId;
  return headers;
}

export function buildRedrunHeaders(context: RunIdentityContext) {
  const user = runIdentity(context)?.actor ?? (!currentInvocation() && !standalone.getStore() &&
    !context?.runId && !context?.publisher ? process.env.REDRUN_USER_ID : undefined);
  if (!valid(user)) throw new Error('No trusted run userId available');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json', 'x-user-id': user,
  };
  if (process.env.REDRUN_API_KEY) headers['x-api-key'] = process.env.REDRUN_API_KEY;
  return headers;
}

export function attachmentHeaders(userId: string, key: string) {
  if (!valid(userId) || !key) throw new Error('Missing attachment credentials');
  return { 'x-internal-key': key, 'x-on-behalf-of-user': userId };
}
