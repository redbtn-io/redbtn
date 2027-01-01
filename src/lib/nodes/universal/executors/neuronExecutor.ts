/**
 * Neuron Step Executor
 *
 * Executes LLM calls with template rendering for prompts.
 * Supports custom neurons or default LLM with configurable parameters.
 *
 * Parameter Override Flow:
 * 1. Node definition has `parameters` map with defaults (e.g., temperature: 0.1)
 * 2. Graph can override via `config.parameters: { temperature: 0.3 }`
 * 3. Resolved parameters are injected into state as `state.parameters`
 * 4. Step configs can use `"{{parameters.temperature}}"` to reference them
 * 5. This executor resolves those templates to actual values before using them
 */

import { StepResumeTracker, INTERRUPTED_TOOL_RESULT, NOT_STARTED_TOOL_RESULT, appendToLastUser, unfinishedText, type PersonMessage } from '../../../run/step-resume';
import { ASK_AGAIN, answerMissing, hasNoAnswer, noteNoAnswer } from '../../../run/unanswered';
import { describeToolResultImages } from '../../../media/describe-image';
import { stripImageDataForRecord } from '../../../media/image-prep';
import type { NeuronStepConfig, ToolRef } from '../types';
import { renderTemplate, getStateProperty } from '../templateRenderer';
import { executeWithErrorHandlingDetailed, recordStepError, clearStepError, buildContinueValue, mayHaveRun } from './errorHandler';
import { AudioStreamPipeline } from '../../../tts/audio-stream';
import { ParserExecutor, type ParserToolExecutor } from './parserExecutor';
import { getParserRegistry } from './parserRegistry';
import { getNativeRegistry } from '../../../tools/native-registry';
import { randomUUID } from 'node:crypto';
import { activeRunContext, endPrivateDesktopAgents } from '../../../run/private-desktops';
import { runControlRegistry } from '../../../run/RunControlRegistry';
import { recordGrantDifference } from '../../../permissions/resolve';
import { getAuditProfile, getRunPublisher, getNeuronRegistry, getMcpClient, getGraphRegistry, getMeteringClient, getCapabilityProfile, getCapabilityScopeKey } from '../../../run/contextLookup';
import { decideWorkspace, workspaceGroups, addDerivedGrant, recordWorkspaceCheckout, revokeCheckoutGrants, repoSlug, listShippedPullRequests } from '../../../permissions/workspace-grants';
import { listSavedLibraryFiles } from '../../../tools/native/library-upload';
import { CapabilityDeniedError } from '../../../permissions/types';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import {
  resolveToolStrategy,
  resolveHostedToolSpec,
  isHostedCapability,
  HOSTED_CAPABILITIES,
  type ToolStrategy,
  type HostedToolSpec,
} from '../../../neurons/capability-matrix';
import {
  DEFAULT_API_MAX_TOOL_ITERATIONS,
  RepeatedCallGuard,
  resolveMaxRepeatedToolCalls,
  resolveToolIterationLimit,
} from '../../../neurons/run-limits';
import { elementsAccess, elementsAvailable, elementsPrompt, isElementsTool, toolLogInput, toolLogName } from '../../../tools/elements-access';
import { resolveTools, toolRefKey, toBindToolsPayload, partitionToolRefs, type ResolvedTool } from '../../../tools/tool-resolver';
import { coerceArgsToSchema } from '../../../tools/coerce-args';
import { runClaudeCodeStep } from './claudeCodeExecutor';
import { runAgyCliStep } from './agyCliExecutor';
import { runCopilotSdkStep } from './copilotSdkExecutor';
import { runCodexCliStep } from './codexCliExecutor';
import { runOpencodeStep } from './opencodeExecutor';
import { resolveToolsFrom, summariseToolsFrom } from './toolsFrom';
import { missingSecretMessage, looksLikeProviderAuthError } from '../../../neurons/missing-secret';
import {
  classifyFallbackTrigger,
  resolveFallbackNeuronId,
  truncateReason,
  type FallbackRecord,
} from './neuronFallback';
import {
  supportsPromptCache,
  applySystemCacheControl,
  applyToolCacheControl,
  shouldCacheHistoryPrefix,
  historyCacheInvokeOptions,
  extractCacheUsage,
  supportsPromptCacheKey,
  derivePromptCacheKey,
  promptCacheKeyInvokeOptions,
} from '../../../neurons/prompt-cache';
import { resolveVisionCapability } from '../../../neurons/vision-matrix';
import { extractTokenBreakdown, partsOfTotals, reported } from '../../../neurons/token-breakdown';
import { runPullRequests } from '../../../workspaces/workspace-pull-requests';
import { workspaceRepos, repositoryPrompt, checkoutRepos } from '../../../workspaces/repositories';
import { resolveRunUserId } from '../../../tools/native/_run-identity';
import { WorkspaceNotFoundError, type IWorkspace, type IWorkspaceCheckout } from '../../../workspaces/types';
import { WorkspaceRepository } from '../../../workspaces/WorkspaceRepository';
import { describeRescue } from '../../../workspaces/rescue';
import { CHECK_IN, laneFor } from '../../../run/lane';
import { endLaneJobs } from '../../../run/background-jobs';
import { waitedForBy } from '../../../run/waiting';
import { acquireWorkspace, WorkspaceSession } from '../../../workspaces/WorkspaceLifecycle';
import {
  snapshotWorkspaceBinding,
  restoreWorkspaceBinding,
  type WorkspaceBindingSnapshot,
} from '../../../workspaces/workspace-binding';

/**
 * Resolve the run-level AbortSignal — see universalNode.ts for the full
 * rationale. Reads from the per-process RunControlRegistry (survives
 * checkpoint round-trips), with `state._abortController` as a fallback for
 * direct/test callers.
 */
function getRunSignal(state: any): AbortSignal | undefined {
    const runId = state?.runId || state?.data?.runId;
    const ctx = runControlRegistry.get(runId);
    if (ctx) return ctx.controller.signal;
    return state?._abortController?.signal;
}

/**
 * Resolve the subgraph visibility tag from graph state. Mirrors the helper in
 * toolExecutor.ts: when a neuron step runs inside a subgraph, `graphExecutor`
 * has written `state.data._subgraph = { depth, graphId, name }`. Any tool the
 * LLM invokes (triggeredBy:'neuron') is then tagged so the UI can filter it.
 * Returns undefined for top-level neurons — those tools stay untagged.
 */
function resolveSubgraphTag(
    state: any,
): { depth: number; graphId: string; name: string } | undefined {
    const tag = state?.data?._subgraph;
    if (
        tag &&
        typeof tag === 'object' &&
        typeof tag.depth === 'number' &&
        typeof tag.graphId === 'string'
    ) {
        return {
            depth: tag.depth,
            graphId: tag.graphId,
            name: typeof tag.name === 'string' ? tag.name : tag.graphId,
        };
    }
    return undefined;
}

// Debug logging - set to true to enable verbose logs
const DEBUG = false;

// Timeout for stream to start (180 seconds - longer for local models with large context)
const STREAM_START_TIMEOUT = 180000;

// Default inactivity timeout once streaming has begun (120 seconds without any token = stall)
const DEFAULT_STREAM_INACTIVITY_TIMEOUT = 120000;

// Multimodal-safe message normalization. Extracted to a standalone module
// so it can be unit-tested without dragging in templateRenderer's runtime-
// only require graph. The named re-export keeps the public surface.
import { flattenSystemContent, mergeMessageContent, normalizeMessages } from './normalizeMessages';
export { mergeMessageContent, normalizeMessages };

/**
 * Resolve a config value that might be a template string like "{{parameters.temperature}}"
 * Returns the resolved value (as number if it was a parameter reference) or the original value
 *
 * Supports:
 *   - "{{parameters.someField}}"
 *   - "{{parameters.someField || 'default'}}"
 *   - "{{state.data.someField}}"
 *   - "{{state.data.someField || 'default'}}"
 */
function resolveConfigValue(value: any, state: any): any {
  if (typeof value !== 'string') {
    return value;
  }

  // Match: {{<expr>}} where <expr> may be "path || 'fallback'" or just "path"
  const templateMatch = value.match(/^\{\{(.+?)\}\}$/);
  if (!templateMatch) return value;

  const expr = templateMatch[1].trim();

  // Split on || to get primary and optional fallback
  // e.g. "parameters.neuronId || 'gemini-2-5-flash-chat'" → ["parameters.neuronId", "'gemini-2-5-flash-chat'"]
  const parts = expr.split(/\s*\|\|\s*/);
  const primaryExpr = parts[0].trim();
  const fallbackExpr = parts[1]?.trim();

  function resolveExpr(e: string): any {
    // parameters.someField
    const paramMatch = e.match(/^parameters\.(\w+)$/);
    if (paramMatch && state.parameters) {
      return state.parameters[paramMatch[1]];
    }
    // state.someField (e.g. state.data.environmentId)
    const stateMatch = e.match(/^state\.(.+)$/);
    if (stateMatch) {
      return getStateProperty(state, stateMatch[1]);
    }
    return undefined;
  }

  function parseLiteral(e: string): any {
    // Quoted string: 'value' or "value"
    const strMatch = e.match(/^['"](.*)['"]$/);
    if (strMatch) return strMatch[1];
    // Number
    const n = Number(e);
    if (!isNaN(n)) return n;
    // Boolean
    if (e === 'true') return true;
    if (e === 'false') return false;
    return undefined;
  }

  const primary = resolveExpr(primaryExpr);
  if (primary !== undefined && primary !== null && primary !== '') {
    if (DEBUG) console.log(`[NeuronExecutor] Resolved template "${expr}":`, primary);
    return primary;
  }

  if (fallbackExpr !== undefined) {
    const fallbackResolved = resolveExpr(fallbackExpr);
    if (fallbackResolved !== undefined) {
      if (DEBUG) console.log(`[NeuronExecutor] Resolved fallback template "${fallbackExpr}":`, fallbackResolved);
      return fallbackResolved;
    }
    const literal = parseLiteral(fallbackExpr);
    if (literal !== undefined) {
      if (DEBUG) console.log(`[NeuronExecutor] Using literal fallback for "${primaryExpr}":`, literal);
      return literal;
    }
  }

  // Not a recognized template or couldn't resolve — return as-is
  return value;
}

// Multimodal HumanMessage builder lives in its own module so it can be
// unit-tested without the runtime-only require graph this file inherits.
// The named re-export keeps the existing call-site (line ~635) working,
// and any future consumer can `import { buildMultimodalMessage } from
// './multimodalMessage'` directly. See Phase 8 (media-wire-attachments-neuron).
import { buildMultimodalMessage, resolveAttachmentSource, isImageAttachment, type AttachmentRef } from './multimodalMessage';
import { resolveImageAttachments } from './attachmentImages';
import { EarlierPictures } from './earlierPictures';
import { DEFAULT_HISTORY_IMAGES, DEFAULT_HISTORY_IMAGE_BYTES, attachmentsAsText, isUserMessage, messageKey, picturesOf, pictureTool, placeAttachments, type PlaceAttachmentsOptions } from './messageAttachments';
import { attachmentLine, rememberShownFile } from '../../../conversation/attachments';
export { buildMultimodalMessage };
export type { AttachmentRef };

export class WorkspaceEnvironmentUnavailableError extends Error {
  constructor(workspaceId: string, detail: string) {
    super(
      `Workspace "${workspaceId}" has no usable environment for this run: ${detail}. ` +
        `Refusing to run the step on the ambient environment.`
    );
    this.name = 'WorkspaceEnvironmentUnavailableError';
  }
}

// Check identity before parsing configuration or reporting any repository
// aliases. Org runs carry the hub's org:<id> principal as their userId.
function authorizeCheckout(state: any, workspaceId: string, workspace: IWorkspace, held?: IWorkspaceCheckout): void {
  const userId = resolveRunUserId({ state });
  if (!userId || workspace.userId !== userId || workspace.workspaceId !== workspaceId) throw new WorkspaceNotFoundError(workspaceId);
  const profile = getCapabilityProfile(state);
  const groups = workspaceGroups(workspaceId, workspaceRepos(workspace.config), held?.repos);
  const decision = profile ? decideWorkspace(profile, 'execute', groups) : { allowed: true };
  const audit = getAuditProfile(state);
  if (decision.allowed && audit !== undefined && (!audit || !decideWorkspace(audit, 'execute', groups).allowed)) {
    recordGrantDifference('workspace_checkout', 'workspace', 'execute');
  }
  if (!profile) {
    if (!activeRunContext()?.callerGrantsEnforced) return;
    throw new CapabilityDeniedError({
      resource: 'workspace', action: 'execute', address: workspaceId,
      profileName: 'unprofiled', message: 'Workspace access denied',
    });
  }
  if (!decision.allowed) {
    throw new CapabilityDeniedError({
      resource: 'workspace', action: 'execute', address: decision.address ?? workspaceId,
      profileName: profile.name ?? 'unnamed-profile', message: decision.reason ?? 'Workspace access denied',
    });
  }
}

function bindExistingCheckout(state: any, workspace: IWorkspace, checkout: IWorkspaceCheckout): string {
  const { workspaceId } = workspace;
  const { environmentId, checkoutId } = checkout;
  authorizeCheckout(state, workspaceId, workspace, checkout);
  const repos = checkoutRepos(checkout.repos ?? workspaceRepos(workspace.config), checkout);
  if (environmentId) laneFor(checkout.runId)?.containers.add(environmentId);
  state.data ??= {};
  state.data.environmentId = environmentId;
  state.data.workspaceId = workspaceId;
  state.data.checkoutId = checkoutId;
  state.data.ws = { ...checkout, workspaceId, repos };
  setWorkspaceWorkingDir(state, workspace.config?.defaultCwd || '/workspace');
  if (state.parameters) state.parameters.environmentId = environmentId;
  deriveCheckoutGrants(state, getCapabilityProfile(state), checkout.runId, { workspaceId, environmentId, checkoutId, workspace });
  return environmentId;
}

/**
 * Resolves workspace context (environmentId and workingDir) for a run.
 *
 * FAILS CLOSED. Previously this returned `undefined` when no checkout resolved,
 * having ALREADY set `workingDir = '/workspace'` — so the step ran on whatever
 * environment the run happened to carry (the user's desktop agent, an SSH node,
 * or the engine worker itself) while the model was told its tree was
 * /workspace, and the executors then mkdir'd that tree on the host (48a P0-7).
 *
 * Precedence:
 * 1. Explicit state.parameters.environmentId or state.data.environmentId
 * 2. Embedded checkout info on state.data.ws / state.data.workspaceCheckout
 * 3. Active checkout looked up from WorkspaceRepository via workspaceId
 */
export async function resolveWorkspaceEnvironment(state: any): Promise<string | undefined> {
  if (!state || typeof state !== 'object') return undefined;

  const workspaceId =
    state.parameters?.workspaceId ||
    state.data?.workspaceId ||
    state.data?.ws?.workspaceId ||
    state.data?.workspaceCheckout?.workspaceId ||
    state.parameters?.workspaceCheckout?.workspaceId;

  // A pinned non-workspace environment is independent of the checkout
  // producer. Embedded checkout fields, on the other hand, are lookup hints.
  const explicitEnv = state.parameters?.environmentId || state.data?.environmentId;
  const embedded = state.data?.ws ?? state.data?.workspaceCheckout ?? state.parameters?.workspaceCheckout;
  const checkoutId = state.parameters?.checkoutId || state.data?.checkoutId || embedded?.checkoutId;
  if (explicitEnv && !embedded?.environmentId && !checkoutId) {
    if (workspaceId) setWorkspaceWorkingDir(state);
    return explicitEnv;
  }

  if (workspaceId) {
    const runId = state.runId || state.data?.runId;
    const db = getWorkspaceDb(state);
    const repo = state.workspaceRepository ?? (db && new WorkspaceRepository(db));
    if (repo && typeof repo.getWorkspace === 'function') {
      try {
        const ws = await repo.getWorkspace(workspaceId);
        if (!ws || !ws.userId || ws.userId !== resolveRunUserId({ state })) throw new WorkspaceNotFoundError(workspaceId);
        if (runId) {
          const checkout = ws.activeCheckouts?.find((c: IWorkspaceCheckout) =>
            c.runId === runId && (!checkoutId || c.checkoutId === checkoutId) &&
            (!embedded?.environmentId || c.environmentId === embedded.environmentId) &&
            (!explicitEnv || c.environmentId === explicitEnv) &&
            c.environmentId && new Date(c.leaseExpiresAt).getTime() > Date.now());
          if (checkout) return bindExistingCheckout(state, ws, checkout);
        }
      } catch (err) {
        if (err instanceof WorkspaceEnvironmentUnavailableError || err instanceof CapabilityDeniedError ||
            err instanceof WorkspaceNotFoundError) throw err;
        console.warn('[NeuronExecutor] Failed to resolve workspace checkout from repository:', err);
        throw new WorkspaceEnvironmentUnavailableError(
          workspaceId,
          `checkout lookup failed (${err instanceof Error ? err.message : String(err)})`
        );
      }
    }

    // A workspaceId was requested and nothing resolved. Fail closed.
    throw new WorkspaceEnvironmentUnavailableError(
      workspaceId,
      'no active checkout with a registered environment was found'
    );
  }

  return undefined;
}

/**
 * The automation OWNER on a run that executes as somebody else, else null.
 *
 * Run-as-caller delegation (docs/RUN-AS-CALLER-DELEGATION-SPEC.md) puts the
 * verified caller on state as `callerUserId`; `state.userId` stays the owner.
 * The workspace tools already resolve the caller for every identity decision,
 * so this is purely the audit marker the lifecycle jobs carry.
 */
function delegatedFromUserId(state: any): string | null {
  const caller = state?.callerUserId || state?.data?.callerUserId;
  if (typeof caller !== 'string' || !caller) return null;
  const owner = state?.userId || state?.data?.userId;
  return typeof owner === 'string' && owner && owner !== caller ? owner : null;
}

/**
 * How long a step waits when its workspace is full: `workspaceWaitMs` on the
 * node or in state, else WORKSPACE_WAIT_MS, else 15 minutes. With the ten
 * minutes a container may take to start, that stays inside the 30 minutes after
 * which a run without progress is taken for dead.
 */
function workspaceWaitMs(state: any): number {
  for (const raw of [state.parameters?.workspaceWaitMs, state.data?.workspaceWaitMs, process.env.WORKSPACE_WAIT_MS]) {
    if (raw === undefined || raw === null || raw === '') continue;
    const ms = Number(raw);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  return 15 * 60_000;
}

/**
 * THE PRODUCER.
 *
 * If the step names a `workspaceId` and nothing has checked it out yet, check it
 * out and bring the container up before the step runs; release (snapshot +
 * unlock) when the step finishes. Before this, `checkoutWorkspace` had zero
 * non-test callers and nothing in any repo ever enqueued a `workspace-lifecycle`
 * job, so the redrun worker listened on a queue with no producer (48a).
 *
 * Ownership:
 *   - An explicit `environmentId` on state wins; the caller is pinning a target
 *     and owns its lifecycle. No session, nothing to release.
 *   - An existing checkout for this run (state.data.ws / an active checkout in
 *     Mongo) means an OUTER owner holds it — bind to it, do not release it.
 *   - Otherwise this step owns the checkout for its duration.
 */
export async function acquireWorkspaceForStep(state: any): Promise<WorkspaceSession | null> {
  if (!state || typeof state !== 'object') return null;

  const workspaceId =
    state.parameters?.workspaceId ||
    state.data?.workspaceId ||
    state.data?.ws?.workspaceId ||
    state.data?.workspaceCheckout?.workspaceId ||
    state.parameters?.workspaceCheckout?.workspaceId;
  if (!workspaceId) return null;

  const embedded = state.data?.ws ?? state.data?.workspaceCheckout ?? state.parameters?.workspaceCheckout;
  if (embedded?.environmentId || embedded?.checkoutId || state.data?.checkoutId || state.parameters?.checkoutId) {
    await resolveWorkspaceEnvironment(state);
    return null;
  }
  if (state.parameters?.environmentId || state.data?.environmentId) return null;
  const db = getWorkspaceDb(state);
  if (!db) return null;

  const runId = state.runId || state.data?.runId;
  if (!runId) {
    throw new WorkspaceEnvironmentUnavailableError(workspaceId, 'the run has no runId to hold a checkout with');
  }

  const existing = await new WorkspaceRepository(db).getWorkspaceForUser(workspaceId, resolveRunUserId({ state }));
  if (!existing) throw new WorkspaceNotFoundError(workspaceId);
  const mine = existing.activeCheckouts?.find(c =>
    c.runId === runId && c.environmentId && new Date(c.leaseExpiresAt).getTime() > Date.now());
  if (mine) {
    bindExistingCheckout(state, existing, mine);
    return null;
  }
  authorizeCheckout(state, workspaceId, existing);

  const profile = getCapabilityProfile(state);
  const delegatedFrom = delegatedFromUserId(state);
  const lane = laneFor(runId);
  const mayWrite = (workspace: IWorkspace) => !!profile &&
    decideWorkspace(profile, 'write', workspaceGroups(workspaceId, workspaceRepos(workspace.config))).allowed;
  const rescue = lane && mayWrite(existing);
  const acquiring = acquireWorkspace(db, {
    authorize: workspace => {
      authorizeCheckout(state, workspaceId, workspace);
      // Recheck the atomic checkout in case its configured repositories changed.
      if (rescue && !mayWrite(workspace)) throw new Error('Workspace write permission changed during checkout');
    },
    userId: existing.userId,
    workspaceId,
    runId,
    workerId: process.env.HOSTNAME || process.env.WORKER_NODE_IP || 'engine',
    checkoutKey: state.parameters?.checkoutKey || state.data?.checkoutKey,
    mode: state.parameters?.workspaceMode || state.data?.workspaceMode,
    // Audit only, and only on a delegated run: the workspace itself already
    // belongs to the caller, so every credential this spawn uses is the
    // caller's. This just names the automation owner in the worker's log.
    ...(delegatedFrom ? { delegatedFromUserId: delegatedFrom } : {}),
    rescueOnRelease: lane ? (rescue ? true : 'retain') : undefined,
    waitForSlotMs: lane ? Infinity : workspaceWaitMs(state),
    signal: getRunSignal(state),
    waitedForBy: (run) => waitedForBy(run, runId),
  });
  // A lane queued for a busy workspace is waiting, not stuck.
  const session = lane ? await lane.waiting(acquiring) : await acquiring;
  lane?.containers.add(session.environmentId);

  if (!state.data) state.data = {};
  state.data.environmentId = session.environmentId;
  state.data.workspaceId = workspaceId;
  state.data.checkoutId = session.acquired.checkout.checkoutId;
  state.data.ws = {
    workspaceId,
    checkoutId: session.acquired.checkout.checkoutId,
    environmentId: session.environmentId,
    nodeId: session.acquired.nodeId,
    containerName: session.acquired.containerName,
    // What `workspace_ship` needs to address the working copy on that node.
    mode: session.acquired.checkout.mode,
    checkoutKey: session.acquired.checkout.checkoutKey,
    branch: session.acquired.checkout.branch,
    repos: session.acquired.repos ?? checkoutRepos(workspaceRepos(session.acquired.workspace.config), session.acquired.checkout),
  };
  setWorkspaceWorkingDir(state, session.acquired.workspace.config?.defaultCwd || '/workspace');
  if (state.parameters) {
    state.parameters.environmentId = session.environmentId;
    state.parameters.workingDir = state.data.workingDir;
  }

  deriveCheckoutGrants(state, profile, runId, {
    workspaceId,
    environmentId: session.environmentId,
    checkoutId: session.acquired.checkout.checkoutId,
    workspace: session.acquired.workspace ?? existing,
  });

  session.startRenewing();
  return session;
}

/**
 * DERIVED grants for a checkout the engine itself acquired (or verified in
 * Mongo as this run's): `exec:execute@<its environmentId>` for the profile
 * scope in force, so file / command tools — and workspace_ship — work inside
 * the checkout and nowhere else. Also records the checkout so workspace_ship /
 * workspace_merge can be addressed by the workspace. Unprofiled runs derive
 * nothing (their exec stays fail-closed, as before). See workspace-grants.ts.
 */
function deriveCheckoutGrants(
  state: any,
  profile: any,
  runId: string,
  checkout: { workspaceId: string; environmentId: string; checkoutId?: string; workspace?: any },
): void {
  if (!profile || !checkout.environmentId) return;
  const scopeKey = getCapabilityScopeKey(state);
  const ws = checkout.workspace;
  const repos = state.data?.ws?.repos ?? workspaceRepos(ws?.config);
  const single = repos.length === 1 ? repos[0] : undefined;
  const aliases = single ? workspaceGroups(checkout.workspaceId, repos)[0] : [checkout.workspaceId];
  addDerivedGrant(runId, scopeKey, { resource: 'exec', actions: ['execute'], selector: checkout.environmentId });
  recordWorkspaceCheckout(runId, {
    workspaceId: checkout.workspaceId,
    environmentId: checkout.environmentId,
    checkoutId: checkout.checkoutId,
    aliases,
    repos,
    repo: repoSlug(single?.url),
    baseBranch: single?.branch ?? null,
    scopeKey,
  });
  console.log(
    `[NeuronExecutor] workspace ${checkout.workspaceId}: derived exec:execute@${checkout.environmentId} ` +
      `for run ${runId} (scope ${scopeKey})`,
  );
}

function getWorkspaceDb(state: any): any {
  if (state?.workspaceDb) return state.workspaceDb;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mongoose = require('mongoose');
    if (mongoose?.connection?.readyState === 1 && mongoose.connection.db) {
      return mongoose.connection.db;
    }
  } catch {
    /* Mongoose unavailable (tests, non-server hosts) */
  }
  return null;
}

/** Pin the working tree to the container's mount. Only ever called once an environment really resolved. */
function setWorkspaceWorkingDir(state: any, defaultCwd = '/workspace'): void {
  if (!state.data) state.data = {};
  if (!state.data.workingDir) state.data.workingDir = defaultCwd;
  if (state.parameters && !state.parameters.workingDir) state.parameters.workingDir = defaultCwd;
}

async function attachRunArtifacts(state: any, partial: Partial<any>): Promise<Partial<any>> {
  const runId = state?.runId || state?.data?.runId;
  if (!runId || !partial || typeof partial !== 'object') return partial;
  const workspaceId = state.parameters?.workspaceId || state.data?.workspaceId || state.data?.ws?.workspaceId;
  const { prUrls: shippedPrs, prUrl, multiple } = await runPullRequests(
    workspaceId ? getWorkspaceDb(state) : null, runId, workspaceId, listShippedPullRequests(runId),
    state.data?.ws?.repos?.length > 1, resolveRunUserId({ state }),
  );
  const savedFiles = listSavedLibraryFiles(runId);
  if (shippedPrs.length === 0 && savedFiles.length === 0) return partial;
  const out: Record<string, any> = { ...partial };
  if (shippedPrs.length > 0) {
    out['data._shippedPrs'] = shippedPrs;
    if (multiple) {
      out['data.prUrls'] = shippedPrs;
      if (!('data.prUrl' in out) && state.data?.prUrl === undefined) out['data.prUrl'] = prUrl;
    }
    if (state?.data && typeof state.data === 'object') state.data._shippedPrs = shippedPrs;
  }
  if (savedFiles.length > 0) {
    out['data._savedFiles'] = savedFiles;
    if (state?.data && typeof state.data === 'object') state.data._savedFiles = savedFiles;
  }
  return out;
}

/**
 * Execute a neuron step (with error handling wrapper)
 *
 * @param config - Neuron step configuration
 * @param state - Current graph state
 * @returns Partial state with output field set to LLM response
 */
export async function executeNeuron(rawConfig: NeuronStepConfig, state: any): Promise<Partial<any>> {
  // `toolsFrom` is resolved ONCE, here, before anything else sees the step:
  // every path below — the API tool loop, every CLI executor's run bridge,
  // retries and the fallback neuron — reads `config.tools`, so they all get
  // the same merged list from the same moment of run state.
  const merged = await applyToolsFrom(rawConfig, state);
  const config = await prepareElements(merged, rawConfig, state);

  // If error handling configured, wrap execution
  if (config.errorHandling) {
    const { value: result, recovered } = await executeWithErrorHandlingDetailed(
      // The fallback neuron sits INSIDE the error-handling wrapper on purpose:
      // `retry` / `onError` / `fallbackValue` must only see a failure once the
      // primary AND its fallback have both failed. See neuronFallback.ts.
      () => executeNeuronWithFallback(config, state),
      config.errorHandling,
      {
        type: 'neuron',
        field: config.outputField,
        // Another attempt would begin again from nothing, and save that for the run that goes on from here.
        stopped: () => getRunSignal(state)?.aborted === true
          || runControlRegistry.isGracefulStopRequested(state?.runId || state?.data?.runId),
      }
    );

    // If fallback was used, the result will be the raw fallback value (e.g., a string)
    // We need to wrap it in the expected format: { [outputField]: value }
    // Check if result is already in the correct format (has outputField as a key)
    let partial: Partial<any>;
    if (result && typeof result === 'object' && config.outputField in result) {
      // Already in correct format (normal execution succeeded)
      partial = result;
    } else if (result !== undefined) {
      // Fallback was used - wrap the raw value in the expected format
      const resultStr = typeof result === 'string' ? result : String(result);
      console.log('[NeuronExecutor] Wrapping fallback value in outputField format:', {
        outputField: config.outputField,
        fallbackType: typeof result,
        fallbackPreview: resultStr.substring(0, 50)
      });
      partial = {
        [config.outputField]: result
      };
    } else {
      partial = result;
    }

    if (recovered) {
      // The step carries on with its fallbackValue (or nothing, for 'skip').
      // Keep the error where later steps can read it instead of only in the log.
      let neuronId: string | null = null;
      try {
        neuronId = resolveEffectiveNeuronId(config, state) ?? null;
      } catch {
        /* the record is still worth writing without it */
      }
      if (recovered.strategy === 'continue') {
        // The outputField holds an error marker and the node carries on.
        partial = {
          [config.outputField]: buildContinueValue(
            recovered,
            { stepType: 'neuron', neuronId },
            config.errorHandling.fallbackValue,
          ),
        };
      }
      return attachRunArtifacts(
        state,
        recordStepError(state, config.outputField, recovered, { stepType: 'neuron', neuronId }, partial),
      );
    }
    return attachRunArtifacts(state, clearStepError(state, config.outputField, partial));
  }

  // Otherwise execute directly
  return attachRunArtifacts(
    state,
    clearStepError(state, config.outputField, await executeNeuronWithFallback(config, state)),
  );
}

// Runtime tool names alone never create an Elements grant.
export async function prepareElements(config: NeuronStepConfig, raw: NeuronStepConfig, state: any): Promise<NeuronStepConfig> {
  const key = (ref: ToolRef) => {
    const name = toolRefKey(ref);
    return name.startsWith('native:') && isElementsTool(name.slice(7)) ? name : undefined;
  };
  if (!Array.isArray(config.tools) || !config.tools.some(key)) return config;
  const listed = new Set((raw.tools ?? []).map(key).filter(Boolean));
  const attached = elementsAccess(state, false);
  const access = attached ?? elementsAccess(state, listed.size > 0);
  const enabled = access && config.toolStrategy !== 'none' && config.toolStrategy !== 'structured-output'
    && await elementsAvailable(access);
  const tools = config.tools.filter(ref => {
    const name = key(ref);
    return !name || (enabled && (attached || listed.has(name)));
  });
  if (!enabled || !access) return { ...config, tools };
  const guide = elementsPrompt(access);
  let prompt = config.systemPrompt ?? '';
  const path = config.userPrompt?.match(/^\{\{state\.([\w.]+)\}\}$/)?.[1];
  if (path && !prompt && !state.systemPrefix) {
    const first = getStateProperty(state, path)?.[0];
    // Carried text must not become executable template syntax.
    if (first?.role === 'system' && typeof first.content === 'string') prompt = first.content.replace(/\{(?=\{)/g, '{ ');
  }
  const systemPrompt = prompt.includes(guide) ? prompt : [prompt, guide].filter(Boolean).join('\n\n');
  return { ...config, tools, systemPrompt };
}

/**
 * Apply a step's `toolsFrom` (see toolsFrom.ts for the contract): return the
 * config the step actually runs with — `tools` = literal tools, then the
 * runtime refs read from run state, de-duplicated — and record what happened
 * in the run log. Missing / non-array values and malformed entries are
 * warnings, never errors.
 *
 * A step without `toolsFrom` is returned untouched. The returned config drops
 * `toolsFrom`, so a retry or fallback re-entering with it never re-reads state.
 */
async function applyToolsFrom(config: NeuronStepConfig, state: any): Promise<NeuronStepConfig> {
  if (config.toolsFrom === undefined || config.toolsFrom === null) return config;

  const res = resolveToolsFrom(config, state);
  const { toolsFrom, ...rest } = config;
  const stepLabel = `Neuron step '${config.outputField}'`;
  const meta = {
    toolsFrom,
    outputField: config.outputField,
    added: res.added.length,
    duplicates: res.duplicates,
    total: res.tools.length,
  };
  const publisher = getRunPublisher(state);
  const runLog = async (level: 'info' | 'warn', message: string): Promise<void> => {
    try {
      await publisher?.log?.(level, message, meta);
    } catch {
      /* the run log is best-effort; the step must not fail over it */
    }
  };

  for (const warning of res.warnings) {
    console.warn(`[NeuronExecutor] ${stepLabel}: ${warning}`);
    await runLog('warn', `${stepLabel}: ${warning}`);
  }
  if (res.path) {
    const summary = summariseToolsFrom(res);
    console.log(`[NeuronExecutor] ${stepLabel}: ${summary}`);
    await runLog('info', `${stepLabel}: ${summary}`);
  }

  return { ...rest, tools: res.tools };
}

/**
 * Resolve the neuron id a step will actually run against.
 *
 * Shared by the executor and the fallback dispatcher so both agree on which
 * neuron is "the primary" — the dispatcher needs it to reject a fallback that
 * points at the primary, and to record an honest `from` on the run.
 *
 * A template that cannot be resolved comes back from `resolveConfigValue` as
 * its own raw source, so an unresolved `{{...}}` is treated as absent: using it
 * as an id would just guarantee a registry miss.
 */
/**
 * The missing-secret explanation for a failed neuron step, or null. Only does
 * a (cached) neuron-config lookup when the error already looks like a provider
 * auth rejection, and never throws: a failed lookup keeps the original error.
 */
async function explainMissingSecret(error: unknown, config: NeuronStepConfig, state: any): Promise<string | null> {
  try {
    if (!looksLikeProviderAuthError(error)) return null;
    const neuronId = resolveEffectiveNeuronId(config, state);
    const userId = state?.userId || state?.data?.userId;
    if (!neuronId) return null;
    const cfg = await getNeuronRegistry(state).getConfig(neuronId, userId);
    return missingSecretMessage(error, cfg, userId);
  } catch {
    return null;
  }
}

function resolveEffectiveNeuronId(config: NeuronStepConfig, state: any): string | undefined {
  const resolved = resolveConfigValue(config.neuronId, state);
  const usable =
    typeof resolved === 'string' && resolved.includes('{{') ? undefined : resolved;
  const id = usable || state?.defaultNeuronId || state?.data?.defaultNeuronId;
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * Run the step, and if the primary neuron fails in a way a different neuron
 * would plausibly survive, run the SAME step once more against the configured
 * fallback neuron.
 *
 * Everything about the step is preserved across the hop — messages, tools,
 * temperature/maxTokens, structured output, streaming — because the fallback
 * attempt is the same `executeNeuronInternal` call with one field swapped.
 *
 * Four things this is careful about:
 *
 *  1. **Validation is a precondition, not a rescue.** If the fallback id does
 *     not resolve for this caller, or points back at the primary, the PRIMARY's
 *     error is rethrown untouched. A misconfigured fallback must never
 *     replace the real failure with a confusing one about itself.
 *  2. **The primary's partial stream must not leak.** A `claude-code` primary
 *     publishes chunks live, so a step that streamed a preamble and then died
 *     has already put text on the run. `replaceOutputContent('')` resets it
 *     (a REPLACEMENT, not a chunk — see run-publisher.ts) so the fallback's
 *     answer is the whole answer, not a splice onto a corpse.
 *  3. **Metering stays honest.** The fallback attempt carries the fallback's
 *     `neuronId`, so `emitNeuronUsage` resolves and reports the model that
 *     actually answered. The primary's own partial usage (tokens it really
 *     did burn) is left exactly as it was emitted — no re-emit, no double count.
 *  4. **Depth 1.** The retry runs with `fallbackNeuronId: null`, so the
 *     fallback's own fallback is never followed.
 */
async function executeNeuronWithFallback(
  config: NeuronStepConfig,
  state: any,
): Promise<Partial<any>> {
  try {
    return await executeNeuronInternal(config, state);
  } catch (primaryError) {
    if (mayHaveRun(primaryError)) throw primaryError;
    const code = classifyFallbackTrigger(primaryError);
    if (!code) throw primaryError;

    const fallbackId = resolveFallbackNeuronId(config, state, resolveConfigValue);
    if (!fallbackId) throw primaryError;

    const primaryId = resolveEffectiveNeuronId(config, state);
    if (fallbackId === primaryId) {
      console.warn(
        `[NeuronExecutor] fallbackNeuronId '${fallbackId}' is the primary neuron for step ` +
          `'${config.outputField}' — ignoring it and failing with the original error.`,
      );
      throw primaryError;
    }

    // The fallback must be a neuron THIS caller can resolve. Checking up front
    // keeps a typo'd id from turning a rate-limit into a "neuron not found".
    const neuronRegistry = getNeuronRegistry(state);
    const userId = state?.userId || state?.data?.userId;
    try {
      const fallbackCfg = await neuronRegistry?.getConfig?.(fallbackId, userId);
      if (!fallbackCfg) throw new Error('registry returned no config');
    } catch (lookupError) {
      console.warn(
        `[NeuronExecutor] fallbackNeuronId '${fallbackId}' does not resolve for this caller ` +
          `(${lookupError instanceof Error ? lookupError.message : String(lookupError)}) — ` +
          `failing step '${config.outputField}' with the original error.`,
      );
      throw primaryError;
    }

    const reason = truncateReason(
      primaryError instanceof Error ? primaryError.message : String(primaryError),
    );
    console.warn(
      `[NeuronExecutor] FALLBACK: step '${config.outputField}' failed on neuron ` +
        `'${primaryId ?? 'unknown'}' (${code}); re-running once on '${fallbackId}'. Reason: ${reason}`,
    );

    // Reset any text the primary already streamed onto the run before the
    // fallback starts writing its own.
    try {
      await getRunPublisher(state)?.replaceOutputContent?.('');
    } catch (resetError) {
      console.warn(
        '[NeuronExecutor] could not reset streamed output before fallback:',
        resetError instanceof Error ? resetError.message : resetError,
      );
    }

    const fallbackConfig: NeuronStepConfig = {
      ...config,
      neuronId: fallbackId,
      // Depth 1 — the fallback gets no fallback of its own.
      fallbackNeuronId: null,
    };

    const result = await executeNeuronInternal(fallbackConfig, state);

    const record: FallbackRecord = {
      from: primaryId ?? 'unknown',
      to: fallbackId,
      reason,
      code,
    };
    // `stepId` matches the metering convention (`emitNeuronUsage` keys on
    // `config.outputField`), so a usage event and its fallback record line up.
    const stepId = config.outputField;
    const existing =
      state?.data?._fallback && typeof state.data._fallback === 'object'
        ? state.data._fallback
        : {};
    const merged = { ...existing, [stepId]: record };

    // Mutate the live state too, so a later step in this same node sees it
    // even before the flat update is folded back in by universalNode.
    if (state && typeof state === 'object') {
      state.data = state.data || {};
      state.data._fallback = merged;
    }

    // Dotted key — universalNode's convertFlatToNested folds this into
    // `state.data._fallback` and deep-merges it onto the run state.
    return { ...result, 'data._fallback': merged };
  }
}

/**
 * Internal neuron execution (actual LLM call logic)
 *
 * Flow:
 * 1. Get neuron instance (or use default LLM)
 * 2. Render system and user prompt templates
 * 3. Build messages array
 * 4. Invoke LLM with configured parameters
 * 5. Return result in specified output field
 *
 * @param config - Neuron step configuration
 * @param state - Current graph state (includes accumulated updates from previous steps + infrastructure)
 * @returns Partial state with output field set to LLM response
 */
async function executeNeuronInternal(config: NeuronStepConfig, state: any): Promise<Partial<any>> {
  if (config.laneCheckIn !== undefined) config = { ...config, laneCheckIn: undefined };
  console.log('[NeuronExecutor] ====== STARTING NEURON EXECUTION ======');
  console.log('[NeuronExecutor] config:', {
    neuronId: config.neuronId,
    outputField: config.outputField,
    hasSystemPrompt: !!config.systemPrompt,
    userPromptPreview: config.userPrompt?.substring(0, 100),
    hasStructuredOutput: !!config.structuredOutput,
    stream: config.stream,
    temperature: config.temperature,
    maxTokens: config.maxTokens
  });

  // Owned by this step only when this step is the one that checked the
  // workspace out; released in the `finally` below.
  let workspaceSession: WorkspaceSession | null = null;
  const workspaceStartedAt = Date.now();
  let finish = release;
  const lane = laneFor(state.runId || state.data?.runId);
  const laneRun = lane && runControlRegistry.get(state.runId || state.data?.runId);
  // Set only when the agent turn returned on its own. A lane that ended
  // normally never pushes anything by itself; every other end is rescued.
  let completed = false;
  // What the binding looked like before we touched it. THE EXECUTOR ONLY STRIPS
  // WHAT IT WROTE: acquiring promotes environmentId/checkoutId/ws/workingDir
  // (and workspaceId, when it came from `parameters`) onto state, and once the
  // `finally` releases the checkout those point at a container that has just
  // been stopped and snapshotted. Undo exactly those writes so the next step —
  // and, for a single-step node whose state object is passed through by
  // reference, the next NODE — doesn't inherit a dead checkout. A
  // `data.workspaceId` the node's own transform step wrote is NOT ours and
  // stays: that field is the node's configuration. See workspace-binding.ts.
  const workspaceBindingBefore: WorkspaceBindingSnapshot = snapshotWorkspaceBinding(state);

  try {
    // Bring a workspace container up if this step names one and nobody holds it,
    // then resolve the environmentId + workingDir before the bridge and tools
    // are initialised.
    try {
      workspaceSession = await acquireWorkspaceForStep(state);
      if (lane && workspaceSession) finish = lane.onExit(release);
      // The producer binds both new and already-held checkouts. Only a
      // standalone environment or a missing binding still needs resolution.
      if (!state.data?.ws?.environmentId) await resolveWorkspaceEnvironment(state);
    } catch (error) {
      throw await neuronStepError(error, config, state);
    }
    const repos = state.data?.ws?.repos;
    const block = Array.isArray(repos) ? repositoryPrompt(repos) : '';
    if (block) {
      // Insert as a template value so a worker note cannot introduce template expressions.
      const field = !config.systemPrompt && config.userPrompt.match(/^\{\{state\.([\w.]+)\}\}$/)?.[1];
      const first = field ? getStateProperty(state, field)?.[0] : undefined;
      const carried = first?.role === 'system' ? flattenSystemContent(first.content) : '';
      state.data.ws.repositoryPrompt = [carried, block].filter(Boolean).join('\n\n');
      config = { ...config, systemPrompt: [config.systemPrompt, '{{state.data.ws.repositoryPrompt}}'].filter(Boolean).join('\n\n') };
    }

    if (lane) {
      // The check-in is its own message after the silent attempt's transcript
      // (see step-resume.ts), never text glued onto a prompt template.
      const result = await lane.agent(getRunSignal(state), (signal, checkIn) => executeAgentTurn(
        checkIn ? { ...config, laneCheckIn: true } : config,
        state, signal,
      ));
      completed = !getRunSignal(state)?.aborted;
      return result;
    }
    const toolsBefore = toolsRun(state);
    const result = await executeAgentTurn(config, state, getRunSignal(state));
    // The tool loop has asked again by itself, with what its tools returned.
    if (hasNoAnswer(state) || !(await answerMissing(config, state, result[config.outputField]))) return result;
    // Nothing is begun anew that has already done something: a CLI agent runs its tools itself.
    const again = toolsRun(state) > toolsBefore ? result : await executeAgentTurn(config, state, getRunSignal(state), ASK_AGAIN);
    if (await answerMissing(config, state, again[config.outputField])) noteNoAnswer(state);
    return again;
  } finally {
    await finish();
  }

  async function release() {
    // Before the workspace goes, and before a rescue reads its folder.
    if (lane) await endLaneJobs(lane, laneRun, !!workspaceSession).catch(err => console.warn('[NeuronExecutor] Failed to end the jobs of the lane:', err));
    if (workspaceSession) {
      try {
        await workspaceSession.release({
          computeSeconds: Math.max(1, Math.round((Date.now() - workspaceStartedAt) / 1000)),
          skipSnapshot: workspaceSession.acquired.checkout.mode === 'branch',
          rescue: !!lane && !completed,
        });
      } catch (releaseErr) {
        console.error('[NeuronExecutor] Failed to release workspace checkout:', releaseErr);
      }
      if (lane && workspaceSession.rescue?.length) {
        lane.rescue.push(...workspaceSession.rescue);
        lane.reports.push(...workspaceSession.rescue.map(describeRescue).filter(Boolean));
      }
      lane?.containers.delete(workspaceSession.environmentId);
      revokeCheckoutGrants(state?.runId || state?.data?.runId, workspaceSession.environmentId);
      restoreWorkspaceBinding(state, workspaceBindingBefore);
    }
  }
}

const toolsRun = (state: any): number => getRunPublisher(state)?.getCachedState?.()?.tools?.length ?? 0;

/** CLIs without a resumable transcript get the check-in after their prompt. */
function withPromptCheckIn(config: NeuronStepConfig): NeuronStepConfig {
  return config.laneCheckIn ? { ...config, userPrompt: `${config.userPrompt}\n\n${CHECK_IN}` } : config;
}

function hasModelOutput(chunk: any): boolean {
  return !!(chunk?.content?.length || chunk?.tool_call_chunks?.length || chunk?.tool_calls?.length ||
    chunk?.additional_kwargs?.reasoning_content);
}

/** `ask`: said after the messages, when the same turn has just ended with nothing. */
async function executeAgentTurn(config: NeuronStepConfig, state: any, abortSignal?: AbortSignal, ask?: string): Promise<Partial<any>> {
  try {
    // Get neuron registry from run-context registry (with state fallback for tests)
    const neuronRegistry = getNeuronRegistry(state);

    // Run identifier — needed by callNeuron for direct cancellation.
    const callRunId: string | undefined = state?.runId || state?.data?.runId;

    // Determine which neuron ID to use — see `resolveEffectiveNeuronId`.
    //
    // `neuronId` goes through resolveConfigValue like every other templated
    // config field. It previously did NOT: a config authored as
    // `neuronId: "{{parameters.triageNeuronId}}"` was handed to the registry
    // as that literal string, the lookup missed, and the step threw — so a
    // node that parameterised its model (the obvious way to make a node
    // reusable) failed at runtime, and any step with an onError fallback
    // swallowed it silently.
    const neuronId = resolveEffectiveNeuronId(config, state);
    if (!neuronId) {
      throw new Error('No neuron available: config.neuronId not set and no default neuron in state');
    }

    // Resolve any template values in config (e.g., "{{parameters.temperature}}" -> 0.3)
    const resolvedTemperature = resolveConfigValue(config.temperature, state);
    const resolvedMaxTokens = resolveConfigValue(config.maxTokens, state);

    // Build overrides object for model creation (only include resolved numeric values)
    const modelOverrides: Record<string, any> = {};
    if (typeof resolvedTemperature === 'number') {
      modelOverrides.temperature = resolvedTemperature;
    }
    if (typeof resolvedMaxTokens === 'number') {
      modelOverrides.maxTokens = resolvedMaxTokens;
    }

    if (DEBUG && Object.keys(modelOverrides).length > 0) {
      console.log('[NeuronExecutor] Applying model overrides:', modelOverrides);
    }

    // Get model instance from registry (returns LangChain BaseChatModel)
    // Support userId at root or in data
    const userId = state.userId || state.data?.userId;

    // Prompt attachments as the model will see them: hub-stored chat images
    // (relative, auth-gated urls) become data: urls. Resolved once per call,
    // with the access of the person the run acts for.
    const pictureUserId = resolveRunUserId({ state }) ?? undefined;
    const promptAttachments =
      config.multimodal === false
        ? []
        : await resolveImageAttachments(resolveAttachmentSource(state), { userId: pictureUserId });

    // redToken usage metering (shadow mode) — see emitNeuronUsage(). Thin
    // closure binding the common per-execution args; each call path passes its
    // own providerResponse (+ optional stepId override for the tool loop).
    const emitUsage = (providerResponse: any, modelHint?: string, stepIdOverride?: string): void =>
      emitNeuronUsage({
        state, neuronRegistry, config, neuronId, userId, callRunId,
        providerResponse, modelHint, stepIdOverride,
      });

    // Resolve templated timing limits (`{{parameters.timeoutMs}}`, etc.) before
    // handing the config to the CLI executors.
    const resolvedTimeoutMs = resolveConfigValue((config as any).timeoutMs, state);
    const resolvedInactivity = resolveConfigValue((config as any).inactivityTimeout, state);
    const cliConfig: NeuronStepConfig =
      resolvedTimeoutMs !== (config as any).timeoutMs || resolvedInactivity !== (config as any).inactivityTimeout
        ? ({
            ...config,
            ...(resolvedTimeoutMs !== (config as any).timeoutMs ? { timeoutMs: resolvedTimeoutMs } : {}),
            ...(resolvedInactivity !== (config as any).inactivityTimeout ? { inactivityTimeout: resolvedInactivity } : {}),
          } as NeuronStepConfig)
        : config;

    // ── `claude-code`: a CLI child, not a chat model ─────────────────────────
    // This branch MUST sit before getModel(). A `claude-code` neuron has no
    // LangChain model to build (`NeuronRegistry.createModel` throws for it on
    // purpose), it runs its own agent loop so `bindTools` can never be
    // honoured, and `toolStrategy` resolves to 'none' for the provider, which
    // would discard `config.tools` before the CLI ever saw them. The executor
    // below reads the tool allowlist itself and serves it over the per-run MCP
    // bridge. `getConfig` is LRU-cached for 5 minutes and is called again a few
    // lines down by the tool paths, so this lookup is free.
    const early = await neuronRegistry.getConfig(neuronId, userId).catch(() => null);
    if (early?.provider === 'claude-code') {
      return await runClaudeCodeStep({
        config: cliConfig, state, neuronCfg: early, neuronId, userId, callRunId, abortSignal, emitUsage,
      });
    }

    // ── `agy-cli`: an Antigravity CLI child, not a chat model ────────────────
    // Same branch, same reasons, a different binary. It must sit before
    // getModel() too: `NeuronRegistry.createModel` throws for this provider on
    // purpose, and `toolStrategy` resolves to 'none', which would discard
    // `config.tools` before the CLI could be offered them over the run bridge.
    if (early?.provider === 'agy-cli') {
      return await runAgyCliStep({
        config: cliConfig, state, neuronCfg: early, neuronId, userId, callRunId, abortSignal, emitUsage,
      });
    }

    // ── `copilot-sdk`: a GitHub Copilot SDK session, not a BaseChatModel ──────
    // Its agent loop receives only the run-scoped bridge tools and must never
    // fall through to an API model implementation.
    if (early?.provider === 'copilot-sdk') {
      return await runCopilotSdkStep({
        config: withPromptCheckIn(cliConfig), state, neuronCfg: early, neuronId, userId, callRunId, abortSignal, emitUsage,
      });
    }

    // codex-cli: an OpenAI Codex CLI child on a ChatGPT subscription, not a chat model.
    // Must sit before getModel() so it never falls through to the metered OpenAI API.
    if (early?.provider === 'codex-cli') {
      return await runCodexCliStep({
        config: cliConfig,
        state,
        neuronCfg: early,
        neuronId,
        userId,
        callRunId,
        abortSignal,
        emitUsage,
        onSecretRefreshed: () => {
          void neuronRegistry.clearCache?.(userId);
        },
      });
    }

    // ── `opencode` / `opencode-zen`: OpenCode CLI runner or Zen API gateway ──
    if (
      early?.provider === 'opencode' ||
      ((early?.provider === 'opencode-zen' || early?.provider === 'zen') &&
        !early?.apiKey &&
        !process.env.OPENCODE_ZEN_API_KEY &&
        !process.env.OPENCODE_API_KEY &&
        !process.env.ZEN_API_KEY)
    ) {
      return await runOpencodeStep({
        config: withPromptCheckIn(cliConfig), state, neuronCfg: early, neuronId, userId, callRunId, abortSignal, emitUsage,
      });
    }

    // ── Anthropic prompt caching ────────────────────────────────────────────
    // Deliberate cache breakpoints on the tool block and the system prompt (a
    // third, on the history prefix, is added per call when there is history to
    // re-read). Anthropic only — see prompt-cache.ts for why and for the
    // byte-stability rules the prefix has to keep.
    //
    // The markers are applied at each provider call site, NOT here: the
    // streaming path re-runs `normalizeMessages()`, which flattens a marked
    // system block array back to a plain string.
    const promptCache = supportsPromptCache(early?.provider, early?.model);
    // ── OpenAI-compatible cache affinity ────────────────────────────────────
    // Implicit caching only hits when the next turn reaches the replica that
    // served the last one; `prompt_cache_key` is what routes it there (see
    // prompt-cache.ts for the measurements). Keyed on the conversation opening,
    // so every turn of one conversation carries the same key.
    const promptCacheKeyScope = supportsPromptCacheKey(early?.provider, early?.endpoint)
      ? neuronId
      : undefined;
    /** Marked copy of `msgs` + the call options that carry the history breakpoint / cache key. */
    const withPromptCache = (msgs: any[]): { messages: any[]; invokeOptions?: Record<string, unknown> } => {
      if (promptCacheKeyScope) {
        return {
          messages: msgs,
          invokeOptions: promptCacheKeyInvokeOptions(derivePromptCacheKey(promptCacheKeyScope, msgs)),
        };
      }
      if (!promptCache) return { messages: msgs };
      return {
        messages: applySystemCacheControl(msgs),
        invokeOptions: shouldCacheHistoryPrefix(msgs) ? historyCacheInvokeOptions() : undefined,
      };
    };

    // ── Files of the messages ───────────────────────────────────────────────
    // A messages array names the files each message came with. The pictures go
    // to a model that takes them, within the step's limits; everything else is
    // a line of text. A model that cannot see gets only lines: the pictures of
    // the past are not described again on every turn.
    const sees = !!early && resolveVisionCapability(early.provider, early.model, early.capabilities?.vision);
    const limit = (value: unknown, fallback: number): number => {
      const resolved = resolveConfigValue(value, state);
      const n = resolved === null || resolved === '' ? NaN : Number(resolved);
      return n >= 0 ? n : fallback;
    };
    const conversationId = runControlRegistry.get(callRunId ?? '')?.identity?.conversationId || state.data?.conversationId || callRunId;
    const earlierPictures = new EarlierPictures(`${conversationId}:${neuronId}`);
    const loaded = [...promptAttachments];
    const placement = (tools: NeuronStepConfig['tools']): PlaceAttachmentsOptions => ({
      current: resolveAttachmentSource(state),
      loaded,
      maxImages: sees ? limit(config.historyImages, DEFAULT_HISTORY_IMAGES) : 0,
      maxBytes: limit(config.historyImageBytes, DEFAULT_HISTORY_IMAGE_BYTES),
      userId: pictureUserId,
      // What the tool returns is a picture again: only for a model that gets something out of it.
      openWith: sees || config.toolImages === 'describe' ? pictureTool({ tools }) : undefined,
      earlier: earlierPictures,
    });
    const withFiles = async (list: any[], toolsBound: boolean): Promise<any[]> => {
      const tools = toolsBound ? config.tools : [];
      if (config.multimodal === false) return attachmentsAsText(list, { ...config, tools }, state);
      return placeAttachments(list, placement(tools));
    };

    let model: any = await neuronRegistry.getModel(
      neuronId,
      userId,
      Object.keys(modelOverrides).length > 0 ? modelOverrides : undefined
    );

    if (!model) {
      throw new Error(`Failed to get model for neuron: ${neuronId}`);
    }

    // Check if this is an Ollama model for special handling
    const isOllamaModel = model.constructor.name === 'ChatOllama';

    // -------------------------------------------------------------------------
    // Neuron-attached tools — capability-aware strategy routing
    //
    // When `config.tools` is non-empty, the executor runs a tool-use loop
    // instead of a single LLM call. The strategy is resolved from
    // `config.toolStrategy` (defaults to 'auto' -> capability matrix).
    //
    // Backward-compat: when `config.tools` is empty/missing, we fall through
    // to the existing plain-LLM / structuredOutput path unchanged.
    //
    // `config.tools` here already includes any runtime refs from `toolsFrom`
    // (merged once in `executeNeuron`, see applyToolsFrom / toolsFrom.ts).
    // -------------------------------------------------------------------------
    const attachedTools = Array.isArray(config.tools) ? config.tools : [];
    if (attachedTools.length > 0) {
      // Split into the two execution categories. `hosted:*` refs are
      // PROVIDER-executed (Google googleSearch, OpenAI web_search, …): no
      // name/schema/executor on our side, no callback ever arrives, so they
      // must bypass the resolver AND the tool-use loop.
      const { clientRefs, hostedCapabilities } = partitionToolRefs(attachedTools);

      // Resolve strategy + hosted wire specs from the model's neuron config
      let neuronCfg: any;
      try {
        neuronCfg = await neuronRegistry.getConfig(neuronId, userId);
      } catch (cfgErr) {
        console.warn('[NeuronExecutor] Could not load neuron config for capability matrix; falling back to "none":', cfgErr);
        neuronCfg = null;
      }

      // Map each hosted capability to its provider wire spec. Unsupported
      // capability → DECLARED behaviour, never a silent drop: web_search
      // degrades to redbtn's client-executed native tool (same graph runs on
      // any provider, only quality varies); anything else fails the step
      // with a config error naming the gap.
      const hostedSpecs: HostedToolSpec[] = [];
      for (const cap of hostedCapabilities) {
        if (!isHostedCapability(cap)) {
          throw new Error(
            `Neuron step config error: unknown hosted tool capability "hosted:${cap}". ` +
            `Known capabilities: ${HOSTED_CAPABILITIES.map((c) => `hosted:${c}`).join(', ')}`
          );
        }
        const spec = neuronCfg
          ? resolveHostedToolSpec(neuronCfg.provider, neuronCfg.model, cap)
          : null;
        if (spec) {
          hostedSpecs.push(spec);
        } else if (cap === 'web_search') {
          console.warn(
            `[NeuronExecutor] hosted:web_search not supported by ` +
            `${neuronCfg?.provider ?? 'unknown'}/${neuronCfg?.model ?? 'unknown'} — ` +
            `degrading to the client-executed native web_search tool.`
          );
          clientRefs.push('web_search');
        } else {
          throw new Error(
            `Neuron step config error: hosted:${cap} is not supported by ` +
            `${neuronCfg?.provider ?? 'unknown'}/${neuronCfg?.model ?? 'unknown'} and has no ` +
            `client-executed fallback. Remove the ref or switch the neuron to a provider that supports it.`
          );
        }
      }

      // Mutually exclusive: structured-output + CLIENT tools is a config
      // error (the tool-use loop needs free-form tool calls back, which
      // conflicts with a forced schema). Hosted tools are exempt — they
      // return grounded text with no callback, so hosted-only +
      // structuredOutput is allowed (subject to a provider-support check at
      // the withStructuredOutput site below).
      if (clientRefs.length > 0 && config.structuredOutput && config.toolStrategy !== 'structured-output') {
        // 'structured-output' strategy is allowed (it just ignores tools), but
        // any other combo with structuredOutput defined is invalid.
        if (!config.toolStrategy || config.toolStrategy === 'auto'
            || config.toolStrategy === 'native' || config.toolStrategy === 'prompt-injection') {
          throw new Error(
            'Neuron step config error: `tools` and `structuredOutput` are mutually exclusive. ' +
            'Either drop `structuredOutput` or set `toolStrategy: "structured-output"` to ignore the attached tools.'
          );
        }
      }

      // Hosted-only: bind the provider-executed tools and fall through to
      // the NORMAL single-call path (plain / structuredOutput / streaming).
      // No tool-use loop — no callback ever arrives for a hosted tool, so a
      // loop would either mis-count iterations or wait forever.
      if (hostedSpecs.length > 0 && clientRefs.length === 0) {
        if (typeof model.bindTools !== 'function') {
          throw new Error(`Model for neuron '${neuronId}' does not support bindTools() (required for hosted tools)`);
        }
        console.log('[NeuronExecutor] Binding provider-hosted tools (no tool-use loop):', {
          neuronId,
          provider: neuronCfg?.provider,
          model: neuronCfg?.model,
          capabilities: hostedCapabilities,
        });
        model = model.bindTools(promptCache ? applyToolCacheControl(hostedSpecs) : hostedSpecs);
        if (config.structuredOutput && typeof model.withStructuredOutput !== 'function') {
          throw new Error(
            'Neuron step config error: hosted tools + structuredOutput is not supported for this ' +
            'provider/model combination yet — drop structuredOutput and parse JSON from the text ' +
            'output in a follow-up transform instead.'
          );
        }
        // fall through to the existing plain-LLM / structuredOutput path
      }
      if (clientRefs.length > 0) {
        const strategy: ToolStrategy = neuronCfg
          ? resolveToolStrategy(neuronCfg.provider, neuronCfg.model, config.toolStrategy, neuronCfg.capabilities)
          : (config.toolStrategy && config.toolStrategy !== 'auto' ? config.toolStrategy as ToolStrategy : 'none');

        console.log('[NeuronExecutor] Tool strategy resolved:', {
          neuronId,
          provider: neuronCfg?.provider,
          model: neuronCfg?.model,
          override: config.toolStrategy,
          capabilities: neuronCfg?.capabilities,
          resolved: strategy,
          toolCount: clientRefs.length,
          hostedCount: hostedSpecs.length,
        });

        if (strategy === 'native') {
          // Resolve client tools through native/MCP/graph registries. Hosted
          // specs ride along raw on the bindTools payload — the loop itself
          // never sees a callback for them (providers execute them
          // server-side), so they cannot count toward maxToolIterations.
          const resolved = await resolveTools(clientRefs, state);
          const opening = await buildBaseMessagesForToolLoop(config, state, promptAttachments, (list) => withFiles(list, true));
          const finalContent = await runNativeToolUseLoop({
            config,
            state,
            model,
            baseMessages: opening.messages,
            person: opening.person,
            picturesOf: config.multimodal === false ? undefined : (files) => picturesOf(files, placement(config.tools)),
            earlierPictures,
            resolvedTools: resolved,
            hostedSpecs,
            promptCache,
            promptCacheKeyScope,
            neuronId,
            userId,
            callRunId,
            abortSignal,
            neuronRegistry,
          });
          return { [config.outputField]: finalContent };
        }

        if (strategy === 'prompt-injection') {
          throw new Error(
            'Neuron step config error: prompt-injection tool strategy is not yet implemented. ' +
            'Use a tool-capable model (e.g. llama3.1+, qwen2.5+, mistral-nemo, gpt-4*, claude-*, gemini-1.5+) ' +
            'or set `toolStrategy: "none"` to ignore attached tools for now.'
          );
        }

        if (strategy === 'structured-output') {
          // User explicitly opted into structured output despite attaching
          // tools — fall through to the existing structuredOutput path. Tools
          // are silently ignored (the LLM won't be told about them).
          console.warn('[NeuronExecutor] toolStrategy: "structured-output" — attached tools are ignored.');
          // fall through to existing logic below
        } else if (strategy === 'none') {
          console.warn('[NeuronExecutor] toolStrategy: "none" — attached tools are ignored. Falling through to plain LLM call.');
          // fall through to existing logic below
        }
      }
    }

    // For structured output, we need different handling based on provider
    let useNativeFormat = false;

    // Apply structured output if configured
    if (config.structuredOutput) {
      if (DEBUG)
        console.log('[NeuronExecutor] Using structured output with schema', {
          neuronId,
          outputField: config.outputField,
          schemaKeys: Object.keys(config.structuredOutput.schema),
          isOllamaModel
        });

      if (isOllamaModel) {
        // For Ollama, we'll pass the format at invocation time instead of using withStructuredOutput
        // This avoids the tool-binding issues with Ollama's JSON schema validation
        useNativeFormat = true;
        if (DEBUG) console.log('[NeuronExecutor] Will use Ollama native format at invocation');
      } else {
        // For other providers (OpenAI, Anthropic), use standard withStructuredOutput
        model = model.withStructuredOutput(config.structuredOutput.schema, {
          method: config.structuredOutput.method || 'jsonSchema',
          name: config.structuredOutput.name || 'extract'
        });
      }
    }

    // Check if userPrompt is a reference to an existing messages array
    // Pattern: {{state.messages}} or {{state.someMessagesField}} or {{state.data.messages}}
    const messagesFieldMatch = config.userPrompt.match(/^\{\{state\.([\w\.]+)\}\}$/);
    let messages: any[];

    if (messagesFieldMatch) {
      // User prompt is a direct reference to a messages field (e.g., {{state.messages}})
      const fieldName = messagesFieldMatch[1];
      console.log('[NeuronExecutor] ====== MESSAGES FIELD MODE ======');
      console.log('[NeuronExecutor] Field name:', fieldName);

      const messagesArray = getStateProperty(state, fieldName);

      // Debug: log what we got
      console.log('[NeuronExecutor] Looking for messages at field:', fieldName);
      console.log('[NeuronExecutor] state.data keys:', state.data ? Object.keys(state.data) : 'no data');
      console.log(
        '[NeuronExecutor] messagesArray type:',
        typeof messagesArray,
        Array.isArray(messagesArray) ? 'is array' : 'not array'
      );

      if (Array.isArray(messagesArray)) {
        messages = [...await withFiles(messagesArray, false)]; // New array: state is not mutated

        // If config.systemPrompt is provided or systemPrefix exists, prepend/replace system message
        if (config.systemPrompt || state.systemPrefix) {
          let systemPrompt = config.systemPrompt
            ? renderTemplate(config.systemPrompt, state)
            : '';

          if (state.systemPrefix) {
            systemPrompt = systemPrompt
              ? `${state.systemPrefix}\n\n${systemPrompt}`
              : state.systemPrefix;
          }

          // Check if first message is already a system message
          if (messages.length > 0 && messages[0].role === 'system') {
            // Replace existing system message
            messages[0] = { role: 'system', content: systemPrompt };
            if (DEBUG)
              console.log('[NeuronExecutor] Using pre-built messages with system override', {
                fieldName,
                messageCount: messages.length
              });
          } else {
            // Prepend system message
            messages.unshift({ role: 'system', content: systemPrompt });
            if (DEBUG)
              console.log('[NeuronExecutor] Using pre-built messages with prepended system', {
                fieldName,
                messageCount: messages.length
              });
          }
        } else {
          if (DEBUG)
            console.log('[NeuronExecutor] Using pre-built messages array', {
              fieldName,
              messageCount: messages.length
            });
        }

        // Audio of the run goes to the last user message, when configured or
        // together with a picture.
        if (config.audioInput || config.imageInput || config.multimodal || promptAttachments.some(isImageAttachment)) {
          addAudioToLastUserMessage(messages, config, state);
        }
      } else {
        // The field resolved to a non-array (string, undefined, etc.).
        // Fall through to standard template rendering rather than throwing —
        // the intent is a string userPrompt like {{state.data.task}}, not a
        // messages-array reference.  Treat it as regular template interpolation.
        console.log('[NeuronExecutor] userPrompt field resolved to non-array, treating as string prompt', {
          fieldName,
          type: typeof messagesArray
        });
        // Fall into the else branch below by reassigning the local var used there
        // We do this by rebuilding messages via the standard path.
        let systemPrompt: string | undefined = config.systemPrompt
          ? renderTemplate(config.systemPrompt, state)
          : undefined;
        if (state.systemPrefix) {
          systemPrompt = systemPrompt
            ? `${state.systemPrefix}\n\n${systemPrompt}`
            : state.systemPrefix;
        }
        const resolvedPrompt = messagesArray != null ? String(messagesArray) : renderTemplate(config.userPrompt, state);
        messages = [];
        if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
        const multimodalMsg = buildMultimodalMessage(config, resolvedPrompt, state, promptAttachments);
        if (multimodalMsg) {
          messages.push(multimodalMsg);
        } else {
          messages.push({ role: 'user', content: resolvedPrompt });
        }
      }

    } else {
      // Standard template rendering for prompts
      let systemPrompt: string | undefined = config.systemPrompt
        ? renderTemplate(config.systemPrompt, state)
        : undefined;

      // Prepend system prefix if available
      if (state.systemPrefix) {
        systemPrompt = systemPrompt
          ? `${state.systemPrefix}\n\n${systemPrompt}`
          : state.systemPrefix;
      }

      const userPrompt = renderTemplate(config.userPrompt, state);

      if (DEBUG)
        console.log('[NeuronExecutor] Building messages from templates', {
          neuronId: neuronId,
          outputField: config.outputField
        });

      // Build messages — try multimodal first when configured
      messages = [];
      if (systemPrompt) {
        messages.push({ role: 'system', content: systemPrompt });
      }

      // Attempt to build a multimodal HumanMessage (audio + image content parts)
      const multimodalMessage = buildMultimodalMessage(config, userPrompt, state, promptAttachments);
      if (multimodalMessage) {
        messages.push(multimodalMessage);
        console.log('[NeuronExecutor] Using multimodal HumanMessage for LLM call');
      } else {
        messages.push({ role: 'user', content: userPrompt });
      }
    }

    // Normalize messages before sending to LLM
    messages = normalizeMessages(messages);
    if (config.laneCheckIn) messages = appendToLastUser(messages, CHECK_IN);
    if (ask) messages = appendToLastUser(messages, ask);

    // Check if this step should stream to user
    const streamToUser = config.stream === true;

    // Set flag in state so the streaming execution path (run.ts) can filter
    // which LLM streaming events are forwarded to the client via RunPublisher.
    state._currentStepStreamToUser = streamToUser;

    // Structured output doesn't support streaming - use invoke instead
    let response: any;

    if (config.structuredOutput) {
      // Invoke for structured output. We route through `callNeuron` (rather
      // than calling `model.invoke()` directly) so the call gets registered
      // with RunControlRegistry — that gives the interrupt subscriber a
      // direct handle on this in-flight LLM call (cooperative abort +
      // optional force-close after grace period).
      //
      // We pass `modelOverride` because the local `model` may have been
      // wrapped with `withStructuredOutput()` further up — the wrapped
      // instance still has `.invoke()` so it's compatible with callNeuron.
      let rawResponse: any;

      if (useNativeFormat) {
        // For Ollama, pass the format option at invocation time.
        // Signal threads through to the underlying HTTP request so external
        // interrupt cancels a stuck Ollama call instead of hanging.
        const { schema } = config.structuredOutput;
        rawResponse = (await earlierPictures.send(messages, (list) => {
          const cached = withPromptCache(list);
          return neuronRegistry.callNeuron(neuronId, userId, cached.messages, {
            signal: abortSignal,
            runId: callRunId,
            stream: false,
            modelOverride: model,
            invokeOptions: { ...cached.invokeOptions, format: schema },
          });
        })).answer;
      } else {
        // For other providers using withStructuredOutput
        rawResponse = (await earlierPictures.send(messages, (list) => {
          const cached = withPromptCache(list);
          return neuronRegistry.callNeuron(neuronId, userId, cached.messages, {
            signal: abortSignal,
            runId: callRunId,
            stream: false,
            modelOverride: model,
            invokeOptions: cached.invokeOptions,
          });
        })).answer;
      }

      // Emit usage for the non-streaming (structured-output) call. rawResponse
      // is the raw provider message for native/Ollama; for withStructuredOutput
      // it's the parsed object (no usage → extractor returns zeros, acceptable).
      emitUsage(rawResponse);

      // Handle different response formats based on provider
      if (useNativeFormat) {
        // Ollama with native format returns AIMessage with JSON string content
        const content =
          typeof rawResponse.content === 'string'
            ? rawResponse.content
            : String(rawResponse.content);

        try {
          response = JSON.parse(content);
          if (DEBUG)
            console.log('[NeuronExecutor] Parsed Ollama native format response', {
              outputField: config.outputField,
              responseKeys: Object.keys(response)
            });
        } catch (parseError) {
          console.error('[NeuronExecutor] Failed to parse JSON from Ollama response', {
            content: content.substring(0, 200),
            error: parseError instanceof Error ? parseError.message : String(parseError)
          });
          throw new Error(`Failed to parse structured output: ${content.substring(0, 100)}`);
        }
      } else {
        // withStructuredOutput returns parsed object directly
        response = rawResponse;
      }

      if (DEBUG)
        console.log('[NeuronExecutor] Structured output received', {
          outputField: config.outputField,
          responseKeys: typeof response === 'object' ? Object.keys(response) : 'N/A'
        });
    } else {
      // Stream from LangChain model for standard text responses
      // Always use streaming internally for 10-20% performance improvement
      // The streamToUser flag controls whether chunks reach the client
      console.log('[NeuronExecutor] ====== ENTERING STREAMING PATH ======');

      // DEBUG: Log RAW messages BEFORE any normalization to find duplication source
      console.log('[NeuronExecutor] RAW messages BEFORE normalization:', {
        count: messages.length,
        roles: messages.map((m: any) => m.role),
        // Show content previews to identify duplicates
        previews: messages.map((m: any, i: number) => ({
          idx: i,
          role: m.role,
          contentStart: textOf(m.content).substring(0, 80),
          contentLength: m.content?.length
        }))
      });

      // Normalize messages to prevent consecutive same-role messages (causes Ollama to hang)
      const normalizedMessages = normalizeMessages(messages);

      // Debug: Log message payload info before streaming
      const totalChars = normalizedMessages.reduce(
        (sum: number, m: any) => sum + (m.content?.length || 0),
        0
      );
      console.log('[NeuronExecutor] AFTER normalization:', {
        messageCount: normalizedMessages.length,
        totalChars,
        roles: normalizedMessages.map((m: any) => m.role),
        wasNormalized: normalizedMessages.length !== messages.length
      });

      const streamStartTime = Date.now();

      // Add timeout to stream start to avoid indefinite hangs.
      //
      // Routed through `callNeuron` so the in-flight stream is registered
      // with RunControlRegistry — that lets `runControlRegistry.cancel()`
      // reach this call directly (cooperative abort + optional force-close
      // after grace period). LangChain's BaseChatModel.stream still honors
      // the AbortSignal cooperatively, so this is belt-and-suspenders for
      // providers where signal forwarding is incomplete.
      // Cache markers go on AFTER this path's own `normalizeMessages()` pass —
      // normalization flattens a marked system block array back to a string.
      const streamPromise = earlierPictures.send(normalizedMessages, (list) => {
        const cachedStream = withPromptCache(list);
        return neuronRegistry.callNeuron(
          neuronId,
          userId,
          cachedStream.messages,
          {
            signal: abortSignal,
            runId: callRunId,
            stream: true,
            modelOverride: model,
            invokeOptions: cachedStream.invokeOptions,
          },
        );
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        if (laneFor(callRunId)) return;
        setTimeout(() => {
          reject(
            new Error(
              `Stream start timeout after ${STREAM_START_TIMEOUT}ms - model may be overloaded or unreachable`
            )
          );
        }, STREAM_START_TIMEOUT);
      });

      const stream: any = (await Promise.race([streamPromise, timeoutPromise])).answer;

      console.log(`[NeuronExecutor] Stream started after ${Date.now() - streamStartTime}ms`);

      // -----------------------------------------------------------------------
      // Server-side TTS: Set up AudioStreamPipeline if the neuron is audio-optimized
      // -----------------------------------------------------------------------
      let audioPipeline: AudioStreamPipeline | null = null;
      const streamPublisher = getRunPublisher(state);
      if (streamToUser && streamPublisher) {
        try {
          const neuronConfig = await neuronRegistry.getConfig(neuronId, userId);
          if (neuronConfig.audioOptimized) {
            audioPipeline = new AudioStreamPipeline({
              publisher: streamPublisher,
              ttsOptions: {
                voice: (state.data?.ttsVoice as string) || undefined,
                speed: (state.data?.ttsSpeed as number) || undefined,
              },
              // Thread the run-level abort signal so an external interrupt
              // cancels in-flight Kokoro fetches immediately.
              signal: abortSignal,
            });
            console.log('[NeuronExecutor] TTS audio pipeline enabled for audio-optimized neuron:', neuronId);
          }
        } catch (ttsSetupErr) {
          // Don't block execution if TTS setup fails
          console.warn('[NeuronExecutor] TTS setup failed, continuing without audio:', ttsSetupErr instanceof Error ? ttsSetupErr.message : ttsSetupErr);
        }
      }

      response = '';
      let chunkCount = 0;
      // Provider usage for metering, added up over the stream.
      let streamUsage: any = null;

      // -----------------------------------------------------------------------
      // Stream parser support: if config has streamParser, set up a ParserExecutor
      // that can route output to configured destinations (voice, etc.)
      // -----------------------------------------------------------------------
      let neuronParser: ParserExecutor | null = null;
      const streamParserName = (config as any).streamParser;
      if (streamParserName && streamToUser) {
        try {
          const registry = getParserRegistry();
          const parserDef = await registry.getParser(streamParserName);
          if (parserDef) {
            const nativeReg = getNativeRegistry();
            const parserToolExecutor: ParserToolExecutor = async (toolName, params) => {
              if (nativeReg.has(toolName)) {
                // SECURITY: dispatch through `callTool`, never `tool.handler`.
                // `callTool` is the single chokepoint where the run's
                // capability profile (`enforceToolCapability`) and the exec
                // runtime gates (`runExecGuard`: kill switch, EXEC_RATE_MAX,
                // fail-closed audit) are applied — calling the handler directly
                // skipped both for every parser-dispatched tool.
                //
                // Parser-driven calls are built from the model's own streamed
                // output, so the args are model-controlled: `untrustedCaller`
                // is unconditional, which keeps `fetch_url` from attaching the
                // run's internal credentials. See
                // NativeToolContext.untrustedCaller.
                return nativeReg.callTool(toolName, params, {
                  publisher: null,
                  state,
                  runId: callRunId ?? null,
                  nodeId: null,
                  toolId: null,
                  abortSignal: abortSignal ?? null,
                  untrustedCaller: true,
                });
              }
              const mcp = getMcpClient(state);
              if (mcp) {
                // Pass abort signal so parser-driven tool calls also honor
                // mid-step interrupt.
                return mcp.callTool(
                  toolName,
                  params,
                  undefined,
                  abortSignal,
                );
              }
              throw new Error(`Tool "${toolName}" not available in neuron parser context`);
            };
            neuronParser = new ParserExecutor(parserDef.config, parserDef.parserConfig, parserToolExecutor);
            // Inject context from state
            const inputData = state.data?.input || state.input || {};
            neuronParser.setContext({
              channelId: inputData.channelId,
              platform: state.data?.platform || inputData._trigger?.source?.platform || inputData.type,
              messageId: inputData.messageId,
              replyToMessageId: state.data?.replyToMessageId || inputData.messageId,
              voiceChannel: inputData.voiceChannel || state.data?.voiceChannel || false,
              voiceChannelId: inputData.voiceChannelId || null,
              guildId: inputData.guildId || state.data?.input?.guildId || null,
              botWorkspaceId: inputData.botWorkspaceId || null,
              // RunPublisher for conversation output type
              runPublisher: getRunPublisher(state) || null,
              // GraphRegistry for subgraph output type
              _graphRegistry: getGraphRegistry(state) || null,
              // Run-resolved secrets, so parser outputs and parser tool steps
              // can reference a credential by name instead of carrying its
              // value in the node document.
              _secrets: inputData._secrets || null,
            });
            console.log(`[NeuronExecutor] Stream parser "${streamParserName}" loaded (outputs enabled)`);
          }
        } catch (parserErr: any) {
          console.warn('[NeuronExecutor] Failed to load stream parser:', parserErr.message);
        }
      }

      // Determine inactivity timeout — configurable via node config or state parameters.
      // Priority: config.inactivityTimeout > state.parameters.inactivityTimeout > default (120 s)
      const resolvedInactivityTimeout = resolveConfigValue(
        (config as any).inactivityTimeout,
        state
      );
      const STREAM_INACTIVITY_TIMEOUT =
        typeof resolvedInactivityTimeout === 'number' && resolvedInactivityTimeout > 0
          ? resolvedInactivityTimeout
          : DEFAULT_STREAM_INACTIVITY_TIMEOUT;

      // Consume the async iterator manually so we can race each .next() call against
      // the inactivity timer.  This detects a model that starts streaming but then
      // stalls mid-generation (a case the STREAM_START_TIMEOUT cannot cover).
      const asyncIter: AsyncIterator<any> = stream[Symbol.asyncIterator]
        ? stream[Symbol.asyncIterator]()
        : (stream as any)[Symbol.iterator]();

      let inactivityTimerId: ReturnType<typeof setTimeout> | null = null;

      // Returns a promise that rejects after STREAM_INACTIVITY_TIMEOUT ms.
      // A fresh promise is created for every chunk so the timer resets cleanly.
      const makeInactivityPromise = (): Promise<never> =>
        new Promise<never>((_, reject) => {
          inactivityTimerId = setTimeout(() => {
            console.error(
              `[NeuronExecutor] Stream stalled — no token received for ${STREAM_INACTIVITY_TIMEOUT / 1000}s`,
              {
                neuronId: config.neuronId,
                outputField: config.outputField,
                chunksReceivedBeforeStall: chunkCount,
                elapsedMs: Date.now() - streamStartTime
              }
            );
            reject(
              new Error(
                `LLM stream stalled — no output for ${STREAM_INACTIVITY_TIMEOUT / 1000} seconds`
              )
            );
          }, STREAM_INACTIVITY_TIMEOUT);
        });

      try {
        // Accumulate chunks with per-chunk inactivity guard
        while (true) {
          // Mid-stream abort check — if external interrupt fired while we
          // were waiting for the next chunk (or between chunks), break out
          // immediately. The underlying transport may also reject the
          // pending iterator.next() once it sees the signal, but checking
          // here ensures a clean exit even if the transport is slow to
          // notice.
          if (abortSignal?.aborted) {
            console.log('[NeuronExecutor] Abort signal detected during streaming, breaking loop');
            // Throw so the catch below closes the iterator and rethrows.
            const err: Error & { name: string } = new Error('Neuron stream aborted');
            err.name = 'AbortError';
            throw err;
          }

          // Race the next chunk against the inactivity timer
          const inactivityPromise = laneFor(callRunId) ? undefined : makeInactivityPromise();
          let iterResult: IteratorResult<any>;

          try {
            iterResult = inactivityPromise ? await Promise.race([asyncIter.next(), inactivityPromise]) : await asyncIter.next();
          } finally {
            // Always cancel the timer before processing, whether we won or lost
            if (inactivityTimerId !== null) {
              clearTimeout(inactivityTimerId);
              inactivityTimerId = null;
            }
          }

          if (iterResult.done) {
            break;
          }

          const chunk = iterResult.value;
          if (hasModelOutput(chunk)) laneFor(callRunId)?.activity();
          chunkCount++;

          streamUsage = addStreamUsage(streamUsage, chunk);

          if (chunkCount === 1) {
            console.log(`[NeuronExecutor] First chunk received after ${Date.now() - streamStartTime}ms`);
          }

          if (chunk.content) {
            response += chunk.content;
            // Note: Whether chunks reach the user is decided by the streaming
            // execution path (run.ts) based on state._currentStepStreamToUser flag

            // Feed text to TTS pipeline (non-blocking, runs synthesis in parallel)
            if (audioPipeline) {
              audioPipeline.push(chunk.content);
            }

            // Feed text to stream parser for output routing (voice, etc.)
            // We feed raw text as a simple JSON line that the parser transform
            // can process. But for neuron output we bypass the parser's step
            // pipeline and use its outputs routing directly.
            if (neuronParser) {
              neuronParser.feedText(chunk.content);
            }
          }
        }
      } catch (streamErr) {
        // Ensure the iterator is closed on any error (inactivity timeout or otherwise)
        if (inactivityTimerId !== null) {
          clearTimeout(inactivityTimerId);
          inactivityTimerId = null;
        }
        // Do not wait: closing a stalled stream can hang as well.
        void Promise.resolve(asyncIter.return?.()).catch(() => {});
        // Cancel the TTS pipeline immediately on stream error/abort — avoids
        // waiting up to N×15s for in-flight Kokoro fetches to time out.
        if (audioPipeline) {
          audioPipeline.cancel();
        }
        // What was used up to the cut is paid for as well. Its own step id: a
        // second try of this step is a call of its own.
        if (streamUsage) void emitUsage(streamUsage, undefined, `${config.outputField}:cut`);
        throw streamErr;
      }

      console.log(
        `[NeuronExecutor] Stream complete: ${chunkCount} chunks, ${response.length} chars, ${Date.now() - streamStartTime}ms`
      );

      // Emit usage for the streaming call (best-effort — only if the provider
      // surfaced usage metadata on a chunk; some streams omit it).
      if (streamUsage) void emitUsage(streamUsage, undefined, ask ? `${config.outputField}:again` : undefined);

      // Flush stream parser outputs (send remaining text to voice, etc.)
      if (neuronParser) {
        try {
          await neuronParser.flushText();
          console.log('[NeuronExecutor] Stream parser outputs flushed');
        } catch (parserFlushErr: any) {
          console.warn('[NeuronExecutor] Stream parser flush failed:', parserFlushErr.message);
        }
      }

      // Flush TTS pipeline — waits for all pending synthesis to complete and publish
      if (audioPipeline) {
        try {
          await audioPipeline.flush();
          console.log(`[NeuronExecutor] TTS pipeline flushed: ${audioPipeline.audioChunkCount} audio chunks published`);
        } catch (ttsFlushErr) {
          console.warn('[NeuronExecutor] TTS pipeline flush failed:', ttsFlushErr instanceof Error ? ttsFlushErr.message : ttsFlushErr);
        }
      }
    }

    // Clear the flag after streaming completes
    state._currentStepStreamToUser = undefined;

    // Log response details (handle both string and object responses)
    if (config.structuredOutput) {
      console.log('[NeuronExecutor] Structured output response', {
        outputField: config.outputField,
        responseKeys: typeof response === 'object' ? Object.keys(response) : 'N/A',
        // Show full execution plan for planner debugging
        response: config.outputField.includes('executionPlan')
          ? JSON.stringify(response, null, 2)
          : undefined
      });
    } else if (DEBUG) {
      console.log('[NeuronExecutor] Neuron response received', {
        outputField: config.outputField,
        responseLength: response.length
      });
    }

    // Return output field
    return {
      [config.outputField]: response
    };
  } catch (error) {
    throw await neuronStepError(error, config, state);
  }
}

/** The error a failed neuron step throws: cancellation unchanged, anything else wrapped with its cause. */
async function neuronStepError(error: unknown, config: NeuronStepConfig, state: any): Promise<unknown> {
  console.error('[NeuronExecutor] Neuron step failed', {
    neuronId: config.neuronId,
    outputField: config.outputField,
    error: error instanceof Error ? error.message : String(error)
  });

  // Cancellation is not a step failure. `universalNode` and the outer run
  // wrapper both route on `error.name`, so re-wrapping an interrupt/abort
  // turned a clean cancellation into a reported run failure — and would now
  // also hide the one signal the fallback dispatcher uses to refuse to
  // re-run an abandoned step. `loopExecutor` already preserves these for the
  // same reason; this brings the neuron step in line.
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'RunInterruptedError' || name === 'AbortError') {
    return error;
  }

  // A provider auth rejection from a neuron whose vault secret did not
  // resolve gets the real cause (which secret, which account) instead of the
  // provider's bare "401 Missing Authentication header". See missing-secret.ts.
  const secretHint = await explainMissingSecret(error, config, state);
  const wrapped = new Error(
    `Neuron step failed: ${secretHint ?? (error instanceof Error ? error.message : String(error))}`
  );
  // Keep the original reachable. The message alone is lossy: a
  // `ClaudeCodeError`'s `code`, a provider SDK's `status`, and a socket
  // error's `ECONNRESET` all live on the object, and callers that route on
  // them (fallback dispatch) can only see them through the cause chain.
  // Assigned rather than passed to the constructor because the project
  // targets ES2016, which has no `Error(message, { cause })` overload.
  (wrapped as { cause?: unknown }).cause = error;
  return wrapped;
}

// =============================================================================
// Neuron-attached tools — tool-use loop helpers
// =============================================================================

/**
 * Build the initial message list for the tool-use loop.
 *
 * Reuses the existing template-rendering logic — system prompt, multimodal
 * upgrade, messages-array mode, system prefix injection — but returns a
 * plain message array suitable for repeated calls in the loop instead of
 * mutating the executor's local `messages` variable. `person`: what the person
 * said, message by message, before those in a row became one.
 */
async function buildBaseMessagesForToolLoop(
  config: NeuronStepConfig,
  state: any,
  promptAttachments: AttachmentRef[],
  withFiles: (messages: any[]) => Promise<any[]>,
): Promise<{ messages: any[]; person: PersonMessage[] }> {
  const prompt = (text: string, message: any) => ({
    messages: normalizeMessages(messages), person: [{ key: messageKey({ content: text }), content: message.content }],
  });
  const messagesFieldMatch = config.userPrompt.match(/^\{\{state\.([\w\.]+)\}\}$/);
  let messages: any[];

  if (messagesFieldMatch) {
    const fieldName = messagesFieldMatch[1];
    const messagesArray = getStateProperty(state, fieldName);
    if (!Array.isArray(messagesArray)) {
      // Non-array: fall through to string rendering (same fix as main executor)
      console.log('[NeuronExecutor] buildBaseMessages: field not array, treating as string prompt', fieldName);
      const resolvedPrompt = messagesArray != null ? String(messagesArray) : renderTemplate(config.userPrompt, state);
      let systemPrompt: string | undefined = config.systemPrompt ? renderTemplate(config.systemPrompt, state) : undefined;
      if (state.systemPrefix) systemPrompt = systemPrompt ? `${state.systemPrefix}\n\n${systemPrompt}` : state.systemPrefix;
      messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      const message = buildMultimodalMessage(config, resolvedPrompt, state, promptAttachments) ?? { role: 'user', content: resolvedPrompt };
      messages.push(message);
      return prompt(resolvedPrompt, message);
    }
    messages = [...await withFiles(messagesArray)];
    addAudioToLastUserMessage(messages, config, state);
    const person = messages.flatMap((m, i): PersonMessage[] => {
      const raw = messagesArray[i] ?? m;
      return isUserMessage(m) ? [{ key: messageKey(raw), content: m.content }] : [];
    });

    if (config.systemPrompt || state.systemPrefix) {
      let systemPrompt = config.systemPrompt
        ? renderTemplate(config.systemPrompt, state)
        : '';
      if (state.systemPrefix) {
        systemPrompt = systemPrompt
          ? `${state.systemPrefix}\n\n${systemPrompt}`
          : state.systemPrefix;
      }
      if (messages.length > 0 && messages[0].role === 'system') {
        messages[0] = { role: 'system', content: systemPrompt };
      } else {
        messages.unshift({ role: 'system', content: systemPrompt });
      }
    }
    return { messages: normalizeMessages(messages), person };
  } else {
    let systemPrompt: string | undefined = config.systemPrompt
      ? renderTemplate(config.systemPrompt, state)
      : undefined;
    if (state.systemPrefix) {
      systemPrompt = systemPrompt
        ? `${state.systemPrefix}\n\n${systemPrompt}`
        : state.systemPrefix;
    }
    const userPrompt = renderTemplate(config.userPrompt, state);
    messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    const message = buildMultimodalMessage(config, userPrompt, state, promptAttachments) ?? { role: 'user', content: userPrompt };
    messages.push(message);
    return prompt(userPrompt, message);
  }
}

/**
 * Messages-array mode: put the run's audio in front of the last user message's
 * content. No-op without audio or a user message.
 */
function addAudioToLastUserMessage(messages: any[], config: NeuronStepConfig, state: any): void {
  const audio = buildMultimodalMessage(config, '', state, [])?.content;
  const last = messages.map((m) => m?.role === 'user' || m instanceof HumanMessage).lastIndexOf(true);
  if (!Array.isArray(audio) || last === -1) return;
  const { content } = messages[last];
  messages[last] = new HumanMessage({
    content: [...audio, ...(Array.isArray(content) ? content : content ? [{ type: 'text', text: content }] : [])] as any,
  });
}

/**
 * Inputs for the native tool-use loop.
 */
export interface NativeToolUseLoopArgs {
  config: NeuronStepConfig;
  state: any;
  /** The base LangChain model — bindTools will be called on it inside the loop */
  model: any;
  /** Initial conversation messages (system + user) */
  baseMessages: any[];
  /** Resolved tools (already passed through tool-resolver.resolveTools) */
  resolvedTools: ResolvedTool[];
  /**
   * Provider-hosted tool wire specs (from the hosted capability matrix).
   * Concatenated RAW onto the bindTools payload — the provider executes
   * these itself, so they never produce tool_calls and never enter the loop.
   */
  hostedSpecs?: HostedToolSpec[];
  /**
   * True when the neuron's provider/model supports Anthropic prompt caching.
   * Resolved by the caller (which already has the neuron config) so the loop
   * doesn't re-look it up per iteration.
   */
  promptCache?: boolean;
  /**
   * Set when the neuron's endpoint honours `prompt_cache_key` (OpenAI /
   * OpenRouter). The loop derives ONE key from the opening messages and sends
   * it on every iteration, so each turn reaches the replica holding the cache
   * of the previous one. Undefined disables it.
   */
  promptCacheKeyScope?: string;
  /** Pictures of earlier messages in `baseMessages`: a refused request is made once more without them. */
  earlierPictures?: EarlierPictures;
  /** The person's messages in `baseMessages`, one by one. A step that continues another adds those it does not have. */
  person?: PersonMessage[];
  /** Loads the pictures a saved transcript only names. */
  picturesOf?: (files: AttachmentRef[][]) => Promise<Map<AttachmentRef, unknown>>;
  neuronId: string;
  userId: string;
  callRunId: string | undefined;
  abortSignal: AbortSignal | undefined;
  neuronRegistry: any;
}

/**
 * redToken usage metering — fire-and-forget emit of one usage event per LLM
 * call. Extracts the provider's token usage and (via the metering client)
 * appends a sample to `state.metadata.tokens` + XADDs to the `usage:events`
 * stream. Strictly optional and fail-safe: resolves to a no-op when the client
 * isn't wired (tests / init failure) and NEVER throws into or slows a run.
 *
 * `stepIdOverride` lets the tool-use loop give each iteration a distinct stepId
 * so their idempotency keys don't collide and dedupe each other.
 */
function emitNeuronUsage(params: {
  state: any;
  neuronRegistry: any;
  config: any;
  neuronId: string;
  userId: string | undefined;
  callRunId: string | undefined;
  providerResponse: any;
  modelHint?: string;
  stepIdOverride?: string;
}): void {
  // Run async work detached so the hot path never awaits metering.
  void (async () => {
    try {
      const bundle = getMeteringClient(params.state);
      // bundle is { neuron, tool, resource, publisher }; emit via the neuron surface.
      const neuron = bundle?.neuron;
      if (!neuron || !params.providerResponse) return;
      let modelStr = params.modelHint;
      if (!modelStr) {
        try {
          modelStr = (await params.neuronRegistry.getConfig(params.neuronId, params.userId))?.model;
        } catch { /* config lookup is best-effort */ }
      }
      const s = params.state;
      // Append the per-node-execution token (set by universalNode) so distinct
      // executions of the same node across graph edge-cycles don't dedupe-collide.
      const baseStepId = params.stepIdOverride || params.config?.outputField;
      const execToken = typeof s?._nodeExecToken === 'number' ? `:x${s._nodeExecToken}` : '';
      const cacheUsage = extractCacheUsage(params.providerResponse);
      const recorded = neuron.recordNeuronCall({
        state: s,
        runId: params.callRunId || 'unknown',
        accountId: params.userId || 'anonymous',
        model: modelStr || params.neuronId,
        providerResponse: params.providerResponse,
        nodeId: s?.nodeId || s?.data?.currentNodeId || s?.data?.nodeId,
        stepId: baseStepId ? `${baseStepId}${execToken}` : baseStepId,
        loopIteration: typeof s?.loopIteration === 'number' ? s.loopIteration : undefined,
        conversationId: s?.data?.conversationId || s?.conversationId,
        graphId: s?.graphId || s?.data?.graphId || s?.data?.options?.graphId,
      });
      // The publisher handles the wire payload separately. Keep the existing
      // run sample names and inclusive input total for progress consumers.
      if (cacheUsage && recorded?.sample) {
        recorded.sample.cacheCreationInputTokens = cacheUsage.cacheCreationInputTokens;
        recorded.sample.cacheReadInputTokens = cacheUsage.cacheReadInputTokens;
        const { cachedInputTokens = 0, cacheWriteInputTokens = 0 } =
          partsOfTotals(extractTokenBreakdown(params.providerResponse), recorded.sample);
        recorded.sample.uncachedInputTokens =
          (recorded.sample.inputTokens ?? 0) - cachedInputTokens - cacheWriteInputTokens;
      }

      const pub = getRunPublisher(params.state);
      if (pub && typeof pub.recordUsage === 'function' && recorded?.sample) {
        pub.recordUsage({
          model: modelStr || params.neuronId,
          inputTokens: recorded.sample.inputTokens,
          outputTokens: recorded.sample.outputTokens,
          totalTokens: recorded.sample.totalTokens,
          cacheCreationInputTokens: cacheUsage?.cacheCreationInputTokens,
          cacheReadInputTokens: cacheUsage?.cacheReadInputTokens,
        });
      }
    } catch (e) {
      console.warn('[metering] neuron emit failed (non-fatal):', e instanceof Error ? e.message : e);
    }
  })();
}

/**
 * Generate a unique tool-call id for RunPublisher events.
 */
function generateToolId(toolName: string, iteration: number): string {
  return `tool_neuron_${toolName}_${Date.now()}_${iteration}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Run the native tool-use loop.
 *
 * High level:
 *   1. Bind resolved tools to the model.
 *   2. Loop up to `maxToolIterations` times:
 *      a. Invoke the (bound) model with the current message list.
 *      b. If the response has no tool_calls, return its content as the final.
 *      c. Otherwise, dispatch each tool_call through the resolver's invoke()
 *         while emitting tool_start / tool_complete events with
 *         `triggeredBy: 'neuron'`.
 *      d. Append the assistant message (with tool_calls) and a `tool` role
 *         message per result, then loop.
 *   3. If the loop exhausts iterations, synthesize a wrap-up message.
 */
/**
 * Default nudge sent back as a `user` turn when the native tool-use loop's
 * opt-in completion check (`config.completion`) sees a no-tool-call turn
 * whose text does not match `requireMatch`.
 */
export const DEFAULT_COMPLETION_NUDGE =
  'You ended your turn without calling a tool and without your final report, so the task is not finished. ' +
  'Do not narrate what you will do next: do it now with your tools. ' +
  'When everything is done, finish with the required final report.';

/** Default nudges per run before the loop gives up and returns the last text as-is. */
export const DEFAULT_COMPLETION_MAX_NUDGES = 3;

export interface CompletionCheck {
  regex: RegExp;
  nudge: string;
  maxNudges: number;
}

/** Regex sources already warned about (invalid `completion.requireMatch`). */
const warnedBadCompletionPatterns = new Set<string>();

/**
 * Resolve the opt-in completion check for the native tool-use loop.
 * Returns null when the feature is off (`completion` unset, no
 * `requireMatch`, `maxNudges: 0`, or an invalid regex) — callers then keep
 * today's behaviour (any no-tool-call turn is final). Never throws.
 */
export function resolveCompletionCheck(completion: NeuronStepConfig['completion']): CompletionCheck | null {
  const source = completion?.requireMatch;
  if (typeof source !== 'string' || !source) return null;
  let maxNudges = DEFAULT_COMPLETION_MAX_NUDGES;
  if (completion.maxNudges !== undefined) {
    const n = typeof completion.maxNudges === 'number' ? Math.floor(completion.maxNudges) : NaN;
    if (Number.isNaN(n)) return null;
    if (n <= 0) return null;
    maxNudges = n;
  }
  try {
    return {
      regex: new RegExp(source, completion.flags ?? 'i'),
      nudge: completion.nudge ?? DEFAULT_COMPLETION_NUDGE,
      maxNudges,
    };
  } catch (err) {
    if (!warnedBadCompletionPatterns.has(source)) {
      warnedBadCompletionPatterns.add(source);
      console.warn('[NeuronExecutor] ignoring invalid completion.requireMatch (feature off):', err instanceof Error ? err.message : String(err));
    }
    return null;
  }
}

export async function runNativeToolUseLoop(args: NativeToolUseLoopArgs): Promise<string> {
  // Interrupt CONTINUATION (lib/run/step-resume.ts): keep this step's
  // transcript so a run started with resumeFromRunId continues it, and seed
  // this loop from the interrupted run's transcript when it is that run.
  const tracker = await StepResumeTracker.create(args.state, args.config as any, 'api', args.neuronId);
  // Two concurrent invocations of the same graph node still need separate desktops.
  const privateDesktopAgentId = randomUUID();
  const runId = args.state?.runId || args.state?.data?.runId;
  const run = runId ? runControlRegistry.get(runId) : undefined;
  const onAbort = () => void tracker.snapshot();
  args.abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    const out = await runNativeToolUseLoopCore(args, tracker, privateDesktopAgentId);
    await tracker.complete();
    return out;
  } catch (err) {
    const aborted = args.abortSignal?.aborted === true || /^(AbortError|RunInterruptedError)$/.test((err as Error)?.name);
    await tracker.onError(err, aborted);
    throw err;
  } finally {
    args.abortSignal?.removeEventListener('abort', onAbort);
    await endPrivateDesktopAgents(run, privateDesktopAgentId);
  }
}

const textOf = (content: unknown): string => typeof content === 'string'
  ? content
  : Array.isArray(content)
    ? content.filter((p: any) => p?.type === 'text').map((p: any) => p.text || '').join('')
    : String(content ?? '');

/**
 * Add one chunk's token usage to what a stream reported so far.
 *
 * The totals arrive in pieces: Claude sends the input first and the output
 * last, Gemini sends the difference with every chunk. Keeping one chunk lost
 * the rest. The details (cached tokens) are repeated in full instead, so for
 * those the highest value counts, wherever in the chunk it was reported.
 * Without `usage_metadata`, the last chunk with raw provider usage is kept.
 */
export function addStreamUsage(total: any, chunk: any): any {
  const before = total?.usage_metadata;
  const next = chunk?.usage_metadata;
  if (!next && !(chunk?.response_metadata?.usage || chunk?.usageMetadata)) return total;
  if (!next && !before) return chunk;

  const sum = (key: string) => (before?.[key] ?? 0) + (next?.[key] ?? 0);
  const details = (part: any): Record<string, Record<string, unknown>> => {
    const counts = extractTokenBreakdown(part);
    const usage = part?.usage_metadata;
    return {
      input_token_details: {
        ...usage?.input_token_details, cache_creation: counts.cacheWriteInputTokens, cache_read: counts.cachedInputTokens,
      },
      output_token_details: { ...usage?.output_token_details, reasoning: counts.reasoningTokens },
    };
  };
  const [seen, added] = [details(total), details(chunk)];
  const highest = (key: string) => {
    const merged = reported(seen[key]);
    for (const [name, count] of Object.entries(reported(added[key]))) {
      merged[name] = Math.max(merged[name] ?? 0, count as number);
    }
    return Object.keys(merged).length ? { [key]: merged } : {};
  };
  return {
    usage_metadata: {
      input_tokens: sum('input_tokens'),
      output_tokens: sum('output_tokens'),
      total_tokens: sum('total_tokens'),
      ...highest('input_token_details'),
      ...highest('output_token_details'),
    },
  };
}

const EMPTY_STREAM = 'The model returned an empty stream';

/** A remark shorter than this before a tool call stays hidden, as it does without streaming. */
const REMARK_CHARS = 120;

/**
 * Collect one streamed turn of the tool loop into a message and show its text
 * on the way. `shown` is how much of the text already went out. `written` gets
 * all of it so far, and the usage: a turn that is cut off has no message.
 */
export async function collectToolTurn(
  stream: AsyncIterable<any>,
  show: (text: string) => Promise<void>,
  stallMs = DEFAULT_STREAM_INACTIVITY_TIMEOUT,
  activity?: () => void,
  written?: (text: string, usage?: any) => void,
): Promise<{ message: any; shown: number }> {
  const iterator = stream[Symbol.asyncIterator]();
  let turn: any;
  let usage: any;
  let text = '';
  let shown = 0;
  let calling = false;
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        if (!stallMs) return;
        timer = setTimeout(() => reject(new Error(`LLM stream stalled, no output for ${stallMs / 1000} seconds`)), stallMs);
      });
      let next: IteratorResult<any>;
      try {
        next = await Promise.race([iterator.next(), stalled]);
      } finally {
        clearTimeout(timer);
      }
      if (next.done) break;
      const chunk = next.value;
      if (hasModelOutput(chunk)) activity?.();
      turn = turn ? turn.concat(chunk) : chunk;
      usage = addStreamUsage(usage, chunk);
      text += textOf(chunk?.content ?? '');
      written?.(text, usage);
      calling ||= !!(chunk?.tool_call_chunks?.length || chunk?.tool_calls?.length);
      if (shown || (!calling && text.length >= REMARK_CHARS)) {
        const piece = text.slice(shown);
        shown = text.length;
        if (piece) await show(piece);
      }
    }
  } catch (err) {
    // Do not wait: closing a stalled stream can hang as well.
    void Promise.resolve(iterator.return?.()).catch(() => {});
    throw err;
  }
  if (!turn) throw new Error(EMPTY_STREAM);
  // Later turns and the saved transcript expect a whole message, not a chunk.
  const message = new AIMessage({
    content: turn.content,
    tool_calls: turn.tool_calls ?? [],
    invalid_tool_calls: turn.invalid_tool_calls ?? [],
    additional_kwargs: turn.additional_kwargs ?? {},
    response_metadata: turn.response_metadata ?? {},
    usage_metadata: usage?.usage_metadata,
    id: turn.id,
  });
  return { message, shown };
}

async function runNativeToolUseLoopCore(args: NativeToolUseLoopArgs, tracker: StepResumeTracker, privateDesktopAgentId: string): Promise<string> {
  const {
    config,
    state,
    model,
    baseMessages,
    resolvedTools,
    neuronId,
    userId,
    callRunId,
    abortSignal,
    neuronRegistry,
  } = args;
  const promptCache = args.promptCache === true;
  const earlierPictures = args.earlierPictures ?? new EarlierPictures('');

  const runPublisher: any = getRunPublisher(state);
  // lib/neurons/run-limits: default 25 (was 5); `maxToolIterations: 0` /
  // "unlimited" = no iteration cap. The runaway guard below (identical call +
  // identical result, `maxRepeatedToolCalls`, default 50) protects unlimited
  // loops instead of a count cap.
  const iterationLimit = resolveToolIterationLimit(config.maxToolIterations, DEFAULT_API_MAX_TOOL_ITERATIONS);
  const maxIterations = iterationLimit === null ? Infinity : iterationLimit;
  const repeatGuard = new RepeatedCallGuard(resolveMaxRepeatedToolCalls((config as any).maxRepeatedToolCalls));
  const completionCheck = resolveCompletionCheck(config.completion);
  let completionNudges = 0;
  let askedAgain = false;
  let modelRetries = 0;
  let consecutiveRefusals = 0;
  let stopLoop = false;
  const neuronStepId = config.outputField;

  // Resolve per-run tool credentials once at loop start. These are templated
  // from state (e.g. a short-lived end-user bearer at
  // state.data.input.userToken) and injected into every model-driven tool
  // call's _meta.credentials so MCP servers (via the gateway) authenticate AS
  // THE USER, not as the graph owner. Headers that render empty are dropped.
  // Even when every configured header renders empty, do not fall back to
  // signing in as the run owner.
  const requireToolAuthorization = !!config.toolCredentials;
  const toolCredentials: { type: string; headers: Record<string, string> } | undefined = (() => {
    const cfgCreds = config.toolCredentials;
    if (!cfgCreds || !cfgCreds.headers) return undefined;
    const headers: Record<string, string> = {};
    for (const [key, tmpl] of Object.entries(cfgCreds.headers)) {
      let rendered: string;
      try {
        rendered = typeof tmpl === 'string' ? renderTemplate(tmpl, state) : '';
      } catch {
        rendered = '';
      }
      // Drop unresolved/empty headers — an unresolved `{{...}}` leaks the raw
      // template, and a bare scheme (e.g. "Bearer ") carries no credential.
      const trimmed = (rendered || '').trim();
      if (!trimmed || trimmed.includes('{{') || /^Bearer\s*$/i.test(trimmed)) continue;
      headers[key] = rendered;
    }
    if (Object.keys(headers).length === 0) return undefined;
    return { type: cfgCreds.type || 'bearer', headers };
  })();
  if (config.toolCredentials) {
    // Never log the credential value — only whether it resolved + which headers.
    console.log('[NeuronExecutor] Per-run tool credentials:', {
      resolved: !!toolCredentials,
      headerNames: toolCredentials ? Object.keys(toolCredentials.headers) : [],
    });
  }

  // Bind the tools onto the model. LangChain's BaseChatModel.bindTools()
  // returns a new runnable with the tools wired up; we use it for every
  // invocation in the loop.
  let boundModel: any;
  try {
    if (typeof model.bindTools !== 'function') {
      throw new Error(`Model for neuron '${neuronId}' does not support bindTools()`);
    }
    // Client tools flatten to function declarations; hosted specs (provider-
    // executed — googleSearch, web_search_preview, …) ride along verbatim.
    // The tool block is byte-identical for every iteration AND every run of
    // this node, so it is the cheapest cache breakpoint available: mark the
    // last client tool and the whole schema list is served from cache from the
    // second call onward (see prompt-cache.ts).
    const toolPayload = [
      ...toBindToolsPayload(resolvedTools),
      ...(args.hostedSpecs ?? []),
    ];
    boundModel = model.bindTools(promptCache ? applyToolCacheControl(toolPayload) : toolPayload);
  } catch (bindErr: any) {
    throw new Error(
      `Failed to bind tools to model for neuron '${neuronId}': ${bindErr instanceof Error ? bindErr.message : String(bindErr)}`
    );
  }

  // Working message list — grows as the loop appends assistant + tool messages.
  // APPEND-ONLY: every request must be a byte-for-byte prefix extension of the
  // previous one, or the provider's prompt cache misses. Never insert, rewrite
  // or trim earlier entries here. (Only pictures the provider refuses go, and
  // the question after an empty answer joins the message it was about.)
  // Seeded with the interrupted run's own history when this step continues it.
  const lostPictures = tracker.files(args.person);
  const messages: any[] = tracker.seed(baseMessages, {
    person: args.person,
    pictures: lostPictures.length ? await args.picturesOf?.(lostPictures) : undefined,
  });

  // One affinity key for the whole loop — derived from the opening, which the
  // loop never changes.
  const cacheKeyOptions = args.promptCacheKeyScope
    ? promptCacheKeyInvokeOptions(derivePromptCacheKey(args.promptCacheKeyScope, messages))
    : undefined;

  let lastToolResult: unknown = undefined;
  let lastToolName: string | undefined;
  let finalContent = '';
  const lane = laneFor(callRunId);
  /** The run is cancelled, or steered: then this turn ends here and the next run goes on from it. */
  const stopped = () => abortSignal?.aborted === true || runControlRegistry.isGracefulStopRequested(callRunId);
  const stop = (where: string): Error => Object.assign(new Error(`Neuron tool-use loop stopped ${where}`), {
    name: abortSignal?.aborted ? 'AbortError' : 'RunInterruptedError', reason: runControlRegistry.get(callRunId)?.gracefulStopReason,
  });
  const live = config.stream === true && config.streamToolTurns === true && !!runPublisher && !completionCheck;

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    // Persist the transcript at every iteration boundary, so an interrupt at
    // any point leaves the work done so far for the continuing run.
    await tracker.checkpoint(messages);

    // Cooperative abort check between iterations
    if (stopped()) throw stop('between two turns');

    // Invoke the bound model. A turn is only re-prompted once it is complete,
    // so by default it is not streamed. With `streamToolTurns` its text is
    // shown on the way and the chunks are joined into the same message.
    let response: any;
    let shown = 0;
    let written = '';
    let used: any;
    try {
      const sent = await earlierPictures.send(messages, (list): Promise<any> => {
        // Mark the system block, and (from the second iteration on, once the
        // list holds an assistant turn + tool results) the history prefix, so
        // each iteration re-reads the previous one instead of re-paying for it.
        const cachedTurn = promptCache
          ? {
              messages: applySystemCacheControl(list),
              invokeOptions: shouldCacheHistoryPrefix(list)
                ? historyCacheInvokeOptions()
                : undefined,
            }
          : { messages: list, invokeOptions: undefined };
        const turnInvokeOptions = cacheKeyOptions || cachedTurn.invokeOptions
          ? { ...cachedTurn.invokeOptions, ...cacheKeyOptions }
          : undefined;
        return neuronRegistry.callNeuron(neuronId, userId, cachedTurn.messages, {
          signal: abortSignal,
          runId: callRunId,
          stream: live || !!lane,
          modelOverride: boundModel,
          // The run forwards streamed model text of a step named "respond" by
          // itself. This loop shows its own, so keep the two from doubling.
          invokeOptions: live ? { ...turnInvokeOptions, callbacks: [] } : turnInvokeOptions,
        });
      });
      const answer = sent.answer;
      // In place: the resume tracker holds this very list.
      if (sent.messages !== messages) messages.splice(0, messages.length, ...sent.messages);
      if (live || lane) {
        ({ message: response, shown } = await collectToolTurn(answer, async (text) => {
          if (!live) return;
          try {
            await runPublisher.chunk(text);
          } catch (chunkErr: any) {
            console.warn('[NeuronExecutor] Failed to publish streamed text:', chunkErr?.message ?? chunkErr);
          }
        }, lane ? 0 : undefined, () => lane?.activity(), (text, usage) => { written = text; used = usage; }));
        if (!live) shown = 0;
      } else {
        response = answer;
      }
    } catch (invokeErr: any) {
      // Paid for up to the cut, and a call of its own next to a second try.
      if (used) {
        emitNeuronUsage({
          state, neuronRegistry, config, neuronId, userId, callRunId,
          providerResponse: used,
          stepIdOverride: `${neuronStepId}:tool${iteration}:cut${modelRetries}`,
        });
      }
      if (stopped()) {
        if (written.trim()) messages.push(new AIMessage({ content: unfinishedText(written) }));
        throw stop('while the model was answering');
      }
      // Not a word is an empty answer, too, where somebody waits for one.
      if (invokeErr?.message !== EMPTY_STREAM || !(await answerMissing(config, state, ''))) {
        // Restarting the step (including on a fallback model) would discard
        // completed calls. Retry only the failed request, with its results.
        const retry = config.errorHandling?.retry ?? 0;
        if (lastToolName && !written && Number.isFinite(retry) && modelRetries < retry) {
          modelRetries++;
          await new Promise((resolve) => setTimeout(resolve, config.errorHandling?.retryDelay ?? 1000));
          iteration--;
          continue;
        }
        const failure = new Error(
          `LLM invocation failed during tool-use loop (iteration ${iteration + 1}): ${invokeErr instanceof Error ? invokeErr.message : String(invokeErr)}`
        );
        if (lastToolName) Object.assign(failure, { mayHaveRun: true });
        throw failure;
      }
      response = new AIMessage({ content: '' });
    }

    // Meter each tool-loop iteration as its own LLM call. The stepId override
    // (with the iteration index) keeps idempotency keys distinct so iterations
    // don't dedupe against each other.
    emitNeuronUsage({
      state, neuronRegistry, config, neuronId, userId, callRunId,
      providerResponse: response,
      stepIdOverride: `${neuronStepId}:tool${iteration}`,
    });

    // Per-turn cache visibility in the worker log: a growing transcript should
    // read almost all of its input from cache from the second turn on. A row of
    // zeroes here means the prefix or the affinity key broke.
    {
      const inputTokens = response?.usage_metadata?.input_tokens;
      if (typeof inputTokens === 'number' && inputTokens > 0) {
        const cacheRead = extractCacheUsage(response)?.cacheReadInputTokens ?? 0;
        console.log(
          `[NeuronExecutor] tool-loop turn ${iteration + 1}: input=${inputTokens} cacheRead=${cacheRead} ` +
            `(${Math.round((cacheRead / inputTokens) * 100)}%)`,
        );
      }
    }

    const toolCalls: any[] = Array.isArray(response?.tool_calls) ? response.tool_calls : [];
    const responseContent = textOf(response?.content);

    // A stream that is cancelled may just end. What it says is not all of it,
    // and the arguments of a tool call can be cut off as well.
    if (stopped() && (live || lane || !toolCalls.length)) {
      if (responseContent.trim()) messages.push(new AIMessage({ content: unfinishedText(responseContent) }));
      throw stop('while the model was answering');
    }

    // No tool calls -> this is the final assistant message, UNLESS the
    // opt-in completion check is on and the text doesn't match: then the
    // model only narrated progress, so nudge it (as a `user` turn) and keep
    // looping. The nudge is appended to `messages` like any other message,
    // so the transcript persistence (`tracker.checkpoint` at the top of the
    // next iteration) and step-resume see it. Nudges still consume an
    // iteration, so `maxToolIterations` bounds the run.
    if (toolCalls.length === 0) {
      if (completionCheck && !completionCheck.regex.test(responseContent ?? '')) {
        if (completionNudges < completionCheck.maxNudges) {
          completionNudges += 1;
          messages.push(response);
          messages.push({ role: 'user', content: completionCheck.nudge });
          console.log(
            `[NeuronExecutor] tool-loop turn ${iteration + 1} ended without a final report ` +
            `(no tool call, no completion match); nudging (${completionNudges}/${completionCheck.maxNudges})`,
          );
          continue;
        }
        console.warn(
          `[NeuronExecutor] tool-loop completion nudges exhausted (${completionCheck.maxNudges}); returning last text as-is`,
        );
      }
      if (await answerMissing(config, state, responseContent)) {
        if (!askedAgain) {
          askedAgain = true;
          // Two messages of the same role in a row are not for every provider.
          const last = messages[messages.length - 1];
          if (isUserMessage(last)) messages.splice(-1, 1, ...appendToLastUser([last], ASK_AGAIN));
          else messages.push({ role: 'user', content: ASK_AGAIN });
          console.warn(`[NeuronExecutor] tool-loop turn ${iteration + 1} ended with nothing; asking once more`);
          continue;
        }
        noteNoAnswer(state);
      }
      finalContent = responseContent;
      // Show what the user has not seen yet: all of it, or with
      // `streamToolTurns` an answer too short to have started streaming.
      if (config.stream && runPublisher && finalContent.length > shown) {
        try {
          await runPublisher.chunk(finalContent.slice(shown));
        } catch (chunkErr: any) {
          console.warn('[NeuronExecutor] Failed to publish final chunk after tool-use loop:', chunkErr.message);
        }
      }
      console.log(`[NeuronExecutor] Tool-use loop completed at iteration ${iteration + 1} with ${finalContent.length} chars`);
      return finalContent;
    }

    // Append the assistant message (including tool_calls) so the next
    // turn has the full context.
    messages.push(response);

    // Images returned by tools this iteration, attached as ONE vision `user`
    // message AFTER all tool results (keeping tool_call/tool_result contiguity
    // intact — providers reject a non-tool message wedged between them).
    const pendingImages: any[] = [];
    // Use a real HumanMessage (not a plain {role,content} object) so LangChain
    // routes the image_url parts through the provider's multimodal path — the
    // same construction the known-working attachment path uses
    // (buildMultimodalMessage). A plain object with array content is not
    // reliably coerced to a multimodal message, so the image would be dropped.
    const showImages = () => {
      if (!pendingImages.length) return;
      messages.push(
        new HumanMessage({
          content: [
            ...pendingImages,
            {
              type: 'text',
              text: `The image(s) above are the visual result of the preceding tool call(s). Look at them and use them to answer.`,
            },
          ] as any,
        }),
      );
    };

    const stopBeforeCall = (index: number): never => {
      for (const call of toolCalls.slice(index)) {
        messages.push({ role: 'tool', tool_call_id: call?.id, name: call?.name ?? 'unknown_tool', content: NOT_STARTED_TOOL_RESULT });
      }
      showImages();
      throw stop('before a tool call');
    };

    // Dispatch each tool call.
    for (const [index, toolCall] of toolCalls.entries()) {
      if (stopped()) stopBeforeCall(index);

      // Tool call shape: { id, name, args, type? } in LangChain core.
      const toolName: string = toolCall?.name ?? toolCall?.function?.name ?? 'unknown_tool';
      const rawArgs: any = toolCall?.args ?? toolCall?.function?.arguments ?? {};
      let parsedArgs: Record<string, unknown> = typeof rawArgs === 'string'
        ? safeParseJson(rawArgs)
        : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
      const toolCallId: string | undefined = toolCall?.id;

      // Optional narration prop: the LLM may attach `message_user` to ANY
      // tool call's args to narrate what it's about to do (e.g. "Searching
      // your files..."). It is never a real tool argument, so it's always
      // stripped here — before schema coercion, env auto-injection, and
      // dispatch — regardless of tool source (native/MCP/graph all dispatch
      // through the same `resolved.invoke()` below). If present and a
      // non-empty string, publish it to the conversation BEFORE the tool
      // runs, via the same runPublisher.chunk() path used for streamed
      // assistant text elsewhere in this loop. The call in the transcript keeps
      // it: the person has read it.
      const rawMessageUser = parsedArgs.message_user;
      if ('message_user' in parsedArgs) {
        const { message_user: _said, ...rest } = parsedArgs;
        parsedArgs = rest;
      }
      const messageUser = typeof rawMessageUser === 'string' ? rawMessageUser : undefined;
      if (messageUser && runPublisher) {
        try {
          await runPublisher.chunk(messageUser);
        } catch (chunkErr: any) {
          console.warn('[NeuronExecutor] Failed to publish message_user narration:', chunkErr?.message ?? chunkErr);
        }
      }

      const resolved = resolvedTools.find((t) => t.name === toolName);
      const displayName = resolved?.source === 'native' ? toolLogName(toolName, parsedArgs) : toolName;
      const toolId = generateToolId(displayName, iteration);

      // Schema-aware argument coercion. Some models emit a structured field as
      // a STRING (e.g. config: "{\"x\":1}" instead of config: {x:1}); parse it
      // back to the type the tool's schema requires so the downstream API/AJV
      // doesn't reject it. Conservative: only coerces when the param's declared
      // type excludes 'string' and the parse yields a matching type — a real
      // string param is never mangled. Any-typed params are left for the server
      // (which knows the real target schema) to handle. See coerce-args.ts.
      //
      // Defensive: coercion is a pure convenience on a hot path — if it ever
      // throws for some pathological schema/value, fall back to the raw args so
      // a coercion bug can NEVER break a tool dispatch.
      let dispatchArgs = parsedArgs;
      if (resolved) {
        try {
          dispatchArgs = coerceArgsToSchema(
            parsedArgs,
            resolved.inputSchema as Record<string, unknown>,
          );
        } catch (coerceErr: any) {
          console.warn(
            `[NeuronExecutor] arg coercion failed for '${toolName}' (using raw args):`,
            coerceErr?.message ?? coerceErr,
          );
          dispatchArgs = parsedArgs;
        }
      }

      // Supply the same graph defaults for a direct call and a native
      // call_tool target. Gateway arguments must never inherit local paths.
      if (resolved) {
        const nested = resolved.source === 'native' && toolName === 'call_tool';
        const schema = nested ? getNativeRegistry().get(displayName)?.inputSchema : resolved.inputSchema;
        const target = nested ? dispatchArgs.args : dispatchArgs;
        if (target && typeof target === 'object' && !Array.isArray(target)) {
          const props = (schema as Record<string, any> | undefined)?.properties;
          const inputs = target as Record<string, unknown>;
          for (const key of ['environmentId', 'workingDir']) {
            const value = state?.parameters?.[key] || state?.data?.[key];
            if (value && props?.[key] && !inputs[key]) inputs[key] = value;
          }
        }
      }

      // Runaway guard: the same call that already returned the same result
      // `maxRepeatedToolCalls` times in a row is answered with an error instead
      // of being dispatched; three refusals in a row end the loop (wrap-up).
      if (resolved && repeatGuard.shouldRefuse(toolName, dispatchArgs)) {
        const refusal = repeatGuard.message(toolName);
        console.warn(`[NeuronExecutor] runaway guard refused '${toolName}' (step ${neuronStepId})`);
        messages.push({ role: 'tool', tool_call_id: toolCallId, name: toolName, content: refusal });
        consecutiveRefusals += 1;
        if (consecutiveRefusals >= 3) stopLoop = true;
        continue;
      }
      consecutiveRefusals = 0;

      if (stopped()) stopBeforeCall(index);
      // Register an onCancel callback so an external interrupt can abort the
      // in-flight tool dispatch. The dispatcher itself reads
      // `ctx.abortSignal` (sourced from RunControlRegistry above), so this
      // is defense-in-depth.
      const ctxRunId = state?.runId || state?.data?.runId || null;
      const runCtx = ctxRunId ? runControlRegistry.get(ctxRunId) : undefined;
      let onCancelHandler: (() => void) | null = null;
      const localAbort = new AbortController();
      if (runCtx?.controller?.signal) {
        if (runCtx.controller.signal.aborted) {
          localAbort.abort();
        } else {
          onCancelHandler = () => {
            try { localAbort.abort(); } catch { /* ignore */ }
          };
          runCtx.controller.signal.addEventListener('abort', onCancelHandler, { once: true });
        }
      }

      // Emit tool_start
      lane?.activity();
      if (runPublisher) {
        const subgraphTag = resolveSubgraphTag(state);
        await runPublisher.toolStart(toolId, displayName, resolved?.source ?? 'native', {
          input: toolLogInput(toolName, dispatchArgs),
          triggeredBy: 'neuron',
          neuronStepId,
          ...(subgraphTag ? { subgraph: subgraphTag } : {}),
        });
      }

      // Narration and tool_start both await I/O. Recheck immediately before dispatch.
      if (stopped()) {
        if (onCancelHandler) runCtx?.controller.signal.removeEventListener('abort', onCancelHandler);
        await runPublisher?.toolError(toolId, NOT_STARTED_TOOL_RESULT, { triggeredBy: 'neuron', neuronStepId });
        stopBeforeCall(index);
      }
      let result: unknown;
      let toolFailed = false;
      try {
        if (!resolved) {
          throw new Error(`LLM emitted tool_call for unknown tool '${toolName}'`);
        }
        result = await resolved.invoke(dispatchArgs, {
          state,
          runId: ctxRunId,
          privateDesktopAgentId,
          nodeId: state.nodeConfig?.graphNodeId || state.nodeConfig?.nodeId || state.nodeId || neuronStepId,
          callId: toolCallId || `${neuronStepId}:${iteration}:${toolCalls.indexOf(toolCall)}`,
          toolId,
          abortSignal: abortSignal ? AbortSignal.any([abortSignal, localAbort.signal]) : localAbort.signal,
          // Per-run credentials (templated from state) so MCP tool calls
          // authenticate as the END USER. The MCP resolver forwards this as
          // `_meta.credentials`, which the gateway reads
          // (`_meta.credentials.headers.Authorization`) to scope the request.
          credentials: toolCredentials,
          requireToolAuthorization,
        });
        lastToolName = displayName;
        repeatGuard.record(toolName, dispatchArgs, result);
      } catch (dispatchErr: any) {
        toolFailed = true;
        const errMsg = dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
        if (runPublisher) {
          await runPublisher.toolError(toolId, errMsg, { triggeredBy: 'neuron', neuronStepId });
        }
        // Honor errorHandling.onError on the neuron step
        // A stopped run does not fail any more: the next one reads what became of the call.
        const onError = config.errorHandling?.onError ?? 'throw';
        if (onError === 'throw' && !stopped()) {
          if (onCancelHandler && runCtx?.controller?.signal) {
            try { runCtx.controller.signal.removeEventListener('abort', onCancelHandler); } catch { /* ignore */ }
          }
          // A step retry would also repeat any earlier calls in this batch.
          throw Object.assign(new Error(`Tool '${toolName}' failed during neuron tool-use loop: ${errMsg}`), {
            mayHaveRun: !!lastToolName || mayHaveRun(dispatchErr),
          });
        }
        // 'fallback' or 'skip' — append the error as the tool result so the
        // LLM can react. Both behave the same here because we always need
        // SOMETHING in the message thread for the assistant's tool_call.
        // An interrupt killed this call: say so plainly, so the run that
        // continues this transcript knows the result is unknown, not an error.
        result = abortSignal?.aborted ? INTERRUPTED_TOOL_RESULT : { error: errMsg, _toolError: true };
      } finally {
        if (!abortSignal?.aborted) lane?.activity();
        if (onCancelHandler && runCtx?.controller?.signal) {
          try { runCtx.controller.signal.removeEventListener('abort', onCancelHandler); } catch { /* ignore */ }
        }
      }

      // A cancellation can snapshot the list during either await below.
      // Record the result first so a completed call never looks unfinished.
      let formatted = formatToolResultForModel(result);
      lastToolResult = formatted.images.length ? formatted.text : result;
      const toolMessage = { role: 'tool', tool_call_id: toolCallId, name: toolName, content: formatted.text };
      messages.push(toolMessage);

      if (!toolFailed && runPublisher) {
        // The record gets the result minus image base64 (the model still gets
        // the pixels below): run state and archived messages must not carry
        // megabytes per screenshot.
        const record = formatted.images.length && !Array.isArray((result as any)?.content)
          ? extractAndStripImages(result, []) : stripImageDataForRecord(result);
        await runPublisher.toolComplete(toolId, record, {
          neuronStep: neuronStepId,
          iteration,
        }, { triggeredBy: 'neuron', neuronStepId });
      }

      // A model that cannot take images gets a description in the same slot.
      if ((config as any).toolImages === 'describe') {
        formatted = formatToolResultForModel(await describeToolResultImages(result, 'replace'));
        toolMessage.content = formatted.text;
      }
      const parts = formatted.images.map((url) => ({ type: 'image_url', image_url: { url } }));
      // A stored file the agent opened by its id can be loaded again, like the pictures of a message.
      const attachmentId = toolName === 'view_image' && parts.length === 1 && dispatchArgs.attachmentId;
      if (typeof attachmentId === 'string' && attachmentId) {
        const file = { attachmentId, kind: 'image' as const };
        rememberShownFile(parts[0], file, attachmentLine(file, toolName));
      }
      pendingImages.push(...parts);
    }

    // Flush any images returned this iteration as a single vision `user` turn,
    // AFTER every tool message (so tool_call/tool_result pairing stays valid).
    showImages();
    if (stopped()) throw stop('after a tool call');
    if (stopLoop) {
      console.warn(`[NeuronExecutor] runaway guard ended the tool loop for step ${neuronStepId}`);
      break;
    }
  }

  // Loop exhausted — synthesize a wrap-up message from the last tool result.
  const wrapUp = (stopLoop
    ? 'I stopped because I kept repeating the same tool call and getting the same result. '
    : `I attempted multiple tool calls (max ${maxIterations}) but did not reach a final answer. `) +
    (lastToolName
      ? `Last tool: ${lastToolName}. Last result: ${safeStringify(lastToolResult).slice(0, 500)}`
      : 'No tools were dispatched.');
  console.warn('[NeuronExecutor] Tool-use loop exhausted iteration cap:', { maxIterations, lastToolName });
  if (config.stream && runPublisher) {
    try {
      await runPublisher.chunk(wrapUp);
    } catch { /* ignore */ }
  }
  return wrapUp;
}

/**
 * Parse a JSON string, returning an empty object on failure.
 */
function safeParseJson(s: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(s);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Stringify a value, falling back to String(value) for circular refs.
 */
function safeStringify(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Hard cap on the text form of a tool result fed back to the model. */
const MAX_TOOL_TEXT = 8000;

/**
 * Strip inline base64 image payloads out of a text blob so a multi-MB image
 * never lands in the model's TEXT transcript. Neutralises: `data:<mime>;base64,…`
 * URIs, and JSON `"base64":"…"` / `"dataUrl":"…"` fields (which
 * `desktop_screenshot` emits). Without this, a single screenshot fed back as a
 * `tool` message blows the context window and fails the next LLM call.
 */
function stripInlineImageData(s: string): string {
  if (typeof s !== 'string' || !s) return s;
  return s
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, 'data:image/*;base64,<omitted>')
    .replace(/"(dataUrl|base64|data)"\s*:\s*"[A-Za-z0-9+/=]{80,}"/g, '"$1":"<omitted>"');
}
/**
 * Recursively walk an unwrapped tool result, extract image payloads into the
 * `images` array (as data URLs for vision models), and return a shallow/deep
 * clone with heavy base64 strings omitted so the text transcript stays compact.
 */
function extractAndStripImages(val: unknown, images: string[]): unknown {
  if (!val || typeof val !== 'object') {
    return val;
  }

  if (Array.isArray(val)) {
    return val.map((item) => extractAndStripImages(item, images));
  }

  const obj = val as Record<string, unknown>;
  const copy: Record<string, unknown> = {};

  // Check if obj itself represents an image or has top-level image data
  const dataUrl =
    typeof obj.dataUrl === 'string' && obj.dataUrl.startsWith('data:')
      ? obj.dataUrl
      : null;
  const b64 =
    typeof obj.base64 === 'string' && obj.base64.length > 80
      ? obj.base64
      : typeof obj.imageBase64 === 'string' && obj.imageBase64.length > 80
      ? obj.imageBase64
      : null;

  if (dataUrl) {
    images.push(dataUrl);
  } else if (b64) {
    const mime =
      (typeof obj.mimeType === 'string' && obj.mimeType) ||
      (typeof obj.format === 'string' ? `image/${obj.format}` : 'image/png');
    images.push(`data:${mime};base64,${b64}`);
  }

  for (const [k, v] of Object.entries(obj)) {
    // Drop heavy raw image payloads
    if (k === 'base64' || k === 'imageBase64' || k === 'dataUrl') {
      continue;
    }
    // If the property is 'data' and it's a long base64 string, drop it
    if (k === 'data' && typeof v === 'string' && v.length > 80) {
      continue;
    }
    copy[k] = extractAndStripImages(v, images);
  }

  return copy;
}

/**
 * Format a tool result for the model's message thread. Detects MCP image
 * content (e.g. `desktop_screenshot` → `{content:[{type:'image',data,mimeType}]}`)
 * and routes each image out as a data-URL to attach as a VISION part, while the
 * returned `text` (for the required `tool` message) carries only compact,
 * base64-free metadata. Non-image results fall back to the prior stringify
 * behaviour (still base64-stripped + length-capped defensively).
 */
export function formatToolResultForModel(result: unknown): { text: string; images: string[] } {
  const images: string[] = [];

  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;

    // Shape 1: raw MCP result with a content-block array
    // ({content:[{type:'image',data,mimeType},{type:'text',text}]}).
    if (Array.isArray(obj.content)) {
      const textPieces: string[] = [];
      for (const block of obj.content as Array<Record<string, unknown>>) {
        if (block && typeof block === 'object') {
          if (block.type === 'image' && typeof block.data === 'string' && block.data) {
            const mime = typeof block.mimeType === 'string' ? block.mimeType : 'image/png';
            images.push(
              (block.data as string).startsWith('data:')
                ? (block.data as string)
                : `data:${mime};base64,${block.data}`,
            );
            continue;
          }
          if (block.type === 'text' && typeof block.text === 'string') {
            textPieces.push(stripInlineImageData(block.text));
            continue;
          }
        }
        textPieces.push(stripInlineImageData(safeStringify(block)));
      }
      const text =
        textPieces.join('\n').trim() ||
        (images.length ? `[${images.length} image(s) returned — provided to you below]` : '(no content)');
      return { text: text.slice(0, MAX_TOOL_TEXT), images };
    }

    // Shape 2: UNWRAPPED tool result. tool-resolver.ts strips the MCP wrapper
    // and returns the text block's parsed JSON — so desktop_screenshot arrives
    // here as {ok,format,width,height,mimeType,dataUrl,base64} and the image
    // block is already gone. Also extracts nested images from:
    // - desktop_hover (result.image)
    // - desktop_wait_for (result.evidence on timeout)
    // - desktop_batch (results[i].result.image / evidence)
    // Recover the pixels so vision still works, and emit compact metadata
    // with heavy base64 fields removed.
    const cleaned = extractAndStripImages(obj, images);
    if (images.length > 0) {
      return { text: stripInlineImageData(safeStringify(cleaned)).slice(0, MAX_TOOL_TEXT), images };
    }
  }

  const raw = typeof result === 'string' ? result : safeStringify(result);
  return { text: stripInlineImageData(raw).slice(0, MAX_TOOL_TEXT), images };
}
