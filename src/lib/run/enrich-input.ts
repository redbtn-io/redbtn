import { isSystemResource } from '../system-resource';
import { createRunIdentity } from './identity';
/**
 * Unified Input Enrichment Pipeline
 *
 * Transforms a raw TriggeredRun input into a fully-enriched graph input by:
 *
 *   1. Loading the automation document (if automationId is set)
 *      → resolves graphId, configOverrides, secretNames, inputMapping
 *   2. Loading the conversation document (if conversationId is set)
 *      → merges graphInputs + inputSchema defaults
 *   3. Resolving {{secret:NAME}} placeholders + injecting _secrets map
 *   4. Resolving {{state:namespace.key}} refs + injecting _state map
 *   5. Injecting _configOverrides (automation + conversation merged)
 *   6. Injecting _automation metadata when automationId is present
 *   7. Injecting _trigger with the canonical Trigger descriptor
 *
 * Both the graph processor and the automation processor can call this helper.
 * Placeholder resolution is limited to surviving stored configuration.
 * See docs/run-input-and-ownership.md for the job and rollout contract.
 *
 * Phase 1 of the Unified Run/Trigger architecture.
 * See: explanations/UNIFIED-RUN-TRIGGERS.md
 *
 * @module lib/run/enrich-input
 */

import { inputData } from './input-data';
import type { TriggeredRun, EnrichedInput, EnrichmentResult, Trigger } from './trigger-types';
import type { RawAutomationConcurrency } from './automation-concurrency';
import { isUsableConversationId } from '../conversation/conversation-id';

// =============================================================================
// Types for lazy-loaded DB dependencies
// =============================================================================

/** Minimal automation document shape needed for enrichment */
interface AutomationDoc {
  automationId: string;
  graphId?: string;
  userId: string;
  inputMapping?: Record<string, unknown>;
  configOverrides?: Record<string, unknown>;
  secretNames?: string[];
  /**
   * Concurrency config. Accepts the legacy bare-mode string ('allow' | 'skip' |
   * 'queue' | 'interrupt') OR the numeric object form `{ mode, max }`. Normalise
   * with `normalizeAutomationConcurrency` before use.
   */
  concurrency?: RawAutomationConcurrency;
  scheduleMode?: 'cron' | 'interval';
  /**
   * Owner kind fields (Steps 5 and 6 give automations org owners). Read by
   * the org secret resolution below to decide whether the automation bucket
   * sits above the org bucket. Absent means person owned, as today.
   */
  ownerKind?: string;
  orgId?: string;
}

/** Minimal conversation document shape */
interface ConversationDoc {
  participants?: Array<{ userId: string; deletedAt?: unknown }>;
  userId?: string;
  graphInputs?: Record<string, unknown>;
  configOverrides?: Record<string, unknown>;
  graphId?: string;
}

/** Minimal graph document shape (for inputSchema defaults) */
interface GraphDoc extends Record<string, unknown> {
  userId?: unknown;
  isSystem?: boolean;
  graphId: string;
  inputSchema?: Array<{ key: string; default?: unknown }>;
}

// =============================================================================
// Secret-placeholder regex constants (mirrors automation processor)
// =============================================================================

const missingSettings = 'This job is missing saved settings. Please recreate it from the original chat or schedule and try again.';
const hasPlaceholder = (value: unknown) => typeof value === 'string' && /\{\{(?:secret|state):[^}]+\}\}/.test(value);
const PLACEHOLDER_RE = /^\{\{secret:([^}]+)\}\}$/;
const STATE_INLINE_RE = /\{\{state:([^.}]+)\.([^}]+)\}\}/g;


// =============================================================================
// Helpers
// =============================================================================

/**
 * Detect {{secret:NAME}} placeholder names in a flat input object.
 * Scans string values at the top level (nested objects are not scanned —
 * same behaviour as the existing automation processor).
 */
function detectSecretPlaceholders(input: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const v of Object.values(input)) {
    if (typeof v === 'string') {
      const m = v.match(PLACEHOLDER_RE);
      if (m) names.push(m[1]!);
    }
  }
  return names;
}

/**
 * Replace {{secret:NAME}} placeholders in top-level string values.
 * Returns a new object; does not mutate the original.
 */
function replacePlaceholders(
  input: Record<string, unknown>,
  resolved: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v !== 'string') continue;
    const m = v.match(PLACEHOLDER_RE);
    if (!m) continue;
    const secretName = m[1]!;
    const secretValue = resolved[secretName];
    if (secretValue !== undefined) {
      out[k] = secretValue;
    }
  }
  return out;
}

/**
 * Collect all unique {{state:namespace.key}} references in top-level string values.
 */
function detectStateRefs(
  input: Record<string, unknown>,
): Map<string, { namespace: string; key: string }> {
  const refs = new Map<string, { namespace: string; key: string }>();
  for (const v of Object.values(input)) {
    if (typeof v !== 'string') continue;
    for (const match of v.matchAll(STATE_INLINE_RE)) {
      const refKey = `${match[1]}.${match[2]}`;
      if (!refs.has(refKey)) {
        refs.set(refKey, { namespace: match[1]!, key: match[2]! });
      }
    }
  }
  return refs;
}

/**
 * Replace {{state:namespace.key}} inline and exact placeholders with resolved values.
 * Returns a new object; does not mutate the original.
 */
function replaceStateRefs(
  input: Record<string, unknown>,
  resolved: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };

  // Only scan the original text. A resolved value can itself look like a reference.
  for (const [k, v] of Object.entries(out)) {
    if (typeof v !== 'string') continue;
    const replaced = v.replace(STATE_INLINE_RE, (_match, ns, key) => {
      const refKey = `${ns}.${key}`;
      const val = resolved[refKey];
      if (val === undefined) return _match; // leave unresolved refs intact
      return typeof val === 'string' ? val : JSON.stringify(val);
    });
    if (replaced !== v) out[k] = replaced;
  }

  return out;
}

// =============================================================================
// Lazy DB helpers (dynamic-import pattern to avoid circular dependencies)
// =============================================================================

/**
 * Load (or lazily register) the Automation mongoose model.
 * Mirrors the pattern used in the automation processor.
 */
async function getAutomationModel(): Promise<import('mongoose').Model<any>> {
  const mongoose = (await import('mongoose')).default;
  if (mongoose.models['Automation']) return mongoose.models['Automation'];
  const s = new mongoose.Schema({}, { collection: 'automations', strict: false });
  return mongoose.model('Automation', s);
}

/**
 * Load (or lazily register) the Conversation mongoose model.
 */
async function getConversationModel(): Promise<import('mongoose').Model<any>> {
  const mongoose = (await import('mongoose')).default;
  if (mongoose.models['Conversation']) return mongoose.models['Conversation'];
  const s = new mongoose.Schema({}, { collection: 'user_conversations', strict: false });
  return mongoose.model('Conversation', s);
}

/**
 * Load (or lazily register) the GlobalStateNamespace model with a getValue static.
 * Mirrors the pattern used in the automation processor.
 */
async function getGlobalStateModel(): Promise<import('mongoose').Model<any>> {
  const mongoose = (await import('mongoose')).default;
  if (mongoose.models['GlobalStateNamespace']) return mongoose.models['GlobalStateNamespace'];
  const stateSchema = new mongoose.Schema({}, {
    collection: 'globalstatenamespaces',
    strict: false,
  });
  stateSchema.statics.getValue = async function (
    uid: string,
    ns: string,
    k: string,
  ): Promise<unknown> {
    const doc = await this.findOne(
      { userId: uid, namespace: ns },
      { entries: { $elemMatch: { key: k } } },
    ).lean() as any;
    if (!doc?.entries?.length) return undefined;
    const entry = doc.entries[0];
    if (entry.expiresAt && new Date(entry.expiresAt) < new Date()) return undefined;
    return entry.value;
  };
  return mongoose.model('GlobalStateNamespace', stateSchema);
}

// =============================================================================
// Step 1: Load automation document
// =============================================================================

async function loadAutomationDoc(
  automationId: string,
): Promise<AutomationDoc | null> {
  try {
    const AutomationModel = await getAutomationModel();
    const doc = await AutomationModel.findOne({ automationId }).lean() as any;
    return doc ?? null;
  } catch (err) {
    console.warn(`[enrich-input] Failed to load automation ${automationId}:`, err);
    return null;
  }
}

// =============================================================================
// Step 2: Load conversation document + inputSchema defaults
// =============================================================================

async function loadConversationEnrichment(
  conversationId: string | undefined,
  userId: string,
  graphId: string | undefined,
): Promise<{
  graphInputs: Record<string, unknown>;
  schemaDefaults: Record<string, unknown>;
  trustedSchema: boolean;
  configOverrides: Record<string, unknown>;
}> {
  const graphInputs: Record<string, unknown> = Object.create(null);
  const schemaDefaults: Record<string, unknown> = Object.create(null);
  const configOverrides: Record<string, unknown> = Object.create(null);

  let trustedSchema = false;
  try {
    const mongoose = (await import('mongoose')).default;
    const MongooseObjectId = mongoose.Types.ObjectId;

    if (conversationId && isUsableConversationId(conversationId) && MongooseObjectId.isValid(conversationId)) {
      const ConvModel = await getConversationModel();
      const conv = await ConvModel.findById(new MongooseObjectId(conversationId)).lean() as ConversationDoc | null;
      const member = (conv?.userId != null && String(conv.userId) === userId) ||
        conv?.participants?.some(p => !p?.deletedAt && String(p?.userId) === userId);
      if (member && conv?.graphInputs && typeof conv.graphInputs === 'object') {
        Object.assign(graphInputs, conv.graphInputs);
      }
      if (conv?.userId != null && String(conv.userId) === userId && conv.configOverrides && typeof conv.configOverrides === 'object') {
        Object.assign(configOverrides, conv.configOverrides);
      }
    }
  } catch (err) {
    console.warn(`[enrich-input] Failed to load conversation ${conversationId}:`, err);
  }

  // Load inputSchema defaults for fields not already in graphInputs
  if (graphId) {
    try {
      const mongoose = (await import('mongoose')).default;
      const db = mongoose.connection.db;
      if (db) {
        const graph = await db.collection('graphs').findOne(
          { graphId },
          { projection: { inputSchema: 1, userId: 1, isSystem: 1 } },
        ) as GraphDoc | null;
        if (graph?.inputSchema && Array.isArray(graph.inputSchema)) {
          trustedSchema = isSystemResource(graph) || (graph.userId != null && String(graph.userId) === userId);
          for (const field of graph.inputSchema) {
            if (field.default !== undefined && graphInputs[field.key] === undefined) {
              schemaDefaults[field.key] = field.default;
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[enrich-input] Failed to load inputSchema defaults for ${graphId}:`, err);
    }
  }

  return { graphInputs, schemaDefaults, trustedSchema, configOverrides };
}

// =============================================================================
// Graph-referenced secret discovery
// =============================================================================

/**
 * Secret names a graph references via `_secrets.NAME`
 * (e.g. `{{state.data.input._secrets.SSH_KEY}}`) or `{{secret:NAME}}` anywhere
 * in its node-step configs.
 *
 * Resolving these from the user's own secrets is what makes a chat/agent "just
 * work" without the caller having to pre-declare the secret in graphInputs: the
 * graph already states which secrets it needs by referencing them, so we resolve
 * exactly those — least-privilege, never injecting a secret the graph doesn't
 * reference. (Historically only copy-as-chat seeded `{{secret:NAME}}` into
 * graphInputs, so conversations created another way had empty `_secrets` and
 * e.g. ssh failed with "Unsupported key format".)
 *
 * Cached per-graphId with a short TTL — node configs change rarely and a few
 * minutes of staleness is acceptable (mirrors the compiled-graph cache TTL).
 */
const GRAPH_SECRET_NAMES_TTL_MS = 5 * 60 * 1000;
const graphSecretNamesCache = new Map<string, { names: string[]; at: number }>();

export function extractSecretNamesFromConfig(json: string): string[] {
  const names = new Set<string>();
  // `_secrets.NAME`, `_secrets['NAME']`, `_secrets["NAME"]`
  const refRe = /_secrets(?:\.([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/g;
  let m: RegExpExecArray | null;
  while ((m = refRe.exec(json)) !== null) {
    const name = m[1] || m[2];
    if (name) names.add(name);
  }
  // `{{secret:NAME}}` placeholders embedded directly in node configs
  const phRe = /\{\{\s*secret:([^}]+?)\s*\}\}/g;
  while ((m = phRe.exec(json)) !== null) {
    if (m[1]) names.add(m[1].trim());
  }
  return [...names];
}

/**
 * The scannable surface of a node document.
 *
 * `steps` is the obvious half. `parserConfig` is the other one: a parser node's
 * outputs (`ttsHeaders`, `deliveryHeaders`, endpoints, `deliveryBody`) sit
 * OUTSIDE the step array and are exactly where a streaming node's credentials
 * live, so a scan that stops at `steps` resolves nothing for them and the
 * config is stuck holding the plaintext value.
 */
function nodeSecretScanSurface(doc: Record<string, unknown>): string {
  const steps = doc.steps;
  const parserConfig = doc.parserConfig;
  if (steps === undefined && parserConfig === undefined) return JSON.stringify(doc);
  return JSON.stringify({ steps: steps ?? null, parserConfig: parserConfig ?? null });
}

/**
 * Parser node ids a set of node documents reference via `config.streamParser`.
 *
 * A parser node is loaded by id at run time (see parserRegistry) and is NOT a
 * member of `graph.nodes`, so it is invisible to the graph-node scan above.
 * Following the reference is what lets a parser's own secret references be
 * resolved for the run that streams through it.
 */
function collectStreamParserIds(docs: Array<Record<string, unknown>>): string[] {
  const ids = new Set<string>();
  const re = /"streamParser"\s*:\s*"([^"]+)"/g;
  for (const doc of docs) {
    const json = JSON.stringify(doc.steps ?? '');
    let m: RegExpExecArray | null;
    while ((m = re.exec(json)) !== null) {
      if (m[1]) ids.add(m[1]);
    }
  }
  return [...ids];
}

// Exported for unit tests, which drive it against a mocked mongoose connection.
// Not part of the stable public surface.
export async function collectGraphReferencedSecretNames(
  graphId: string | undefined,
): Promise<string[]> {
  if (!graphId) return [];

  const cached = graphSecretNamesCache.get(graphId);
  if (cached && Date.now() - cached.at < GRAPH_SECRET_NAMES_TTL_MS) {
    return cached.names;
  }

  try {
    const mongoose = (await import('mongoose')).default;
    const db = mongoose.connection.db;
    if (!db) return cached?.names ?? [];

    const graph = (await db.collection('graphs').findOne(
      { graphId },
      { projection: { nodes: 1 } },
    )) as { nodes?: Array<{ config?: { nodeId?: string } }> } | null;

    const nodeIds = (graph?.nodes ?? [])
      .map((n) => n?.config?.nodeId)
      .filter((id): id is string => typeof id === 'string');

    const names = new Set<string>();
    if (nodeIds.length > 0) {
      const nodeDocs = (await db
        .collection('nodes')
        .find({ nodeId: { $in: nodeIds } }, { projection: { steps: 1, parserConfig: 1 } })
        .toArray()) as Array<Record<string, unknown>>;

      const scanned: Array<Record<string, unknown>> = [...nodeDocs];

      // Second hop: the parser nodes those steps name. One extra round trip,
      // and only when a stream parser is actually configured.
      const parserIds = collectStreamParserIds(nodeDocs);
      if (parserIds.length > 0) {
        const parserDocs = (await db
          .collection('nodes')
          .find({ nodeId: { $in: parserIds } }, { projection: { steps: 1, parserConfig: 1 } })
          .toArray()) as Array<Record<string, unknown>>;
        scanned.push(...parserDocs);
      }

      for (const doc of scanned) {
        for (const name of extractSecretNamesFromConfig(nodeSecretScanSurface(doc))) {
          names.add(name);
        }
      }
    }

    const result = [...names];
    graphSecretNamesCache.set(graphId, { names: result, at: Date.now() });
    return result;
  } catch (err) {
    console.warn(`[enrich-input] Failed to scan graph ${graphId} for secret refs:`, err);
    return cached?.names ?? [];
  }
}

// =============================================================================
// Step 3: Resolve secrets
// =============================================================================

/**
 * Which identity a delegated run resolves `secretRefs` against.
 *
 * `'caller'` (the default for every delegated run) is the rule in
 * docs/RUN-AS-CALLER-DELEGATION-SPEC.md §1: the caller's own secrets, or an
 * error. `'owner'` is the automation-level opt-out for the case that rule gets
 * wrong — a platform BOT whose graph declares the bot's OWN credentials
 * (`RED_BOARD_TOKEN`, the executor's `SSH_KEY`) as `secretRefs` and lends them
 * to work it performs on a tenant's behalf. Under `'owner'` only the secrets
 * move back to the owner; connections, environments and workspaces stay
 * caller-resolved, so the run still cannot reach the owner's accounts or
 * machines.
 */
export type SecretsIdentity = 'caller' | 'owner';

/**
 * Thrown when a run executing under a DELEGATED identity (run-as-caller,
 * `executionIdentity:'caller'`) references secrets the caller does not hold.
 *
 * Deliberately fail-closed: falling back to the automation owner's secrets
 * here would be a cross-tenant credential leak — the exact class
 * `EnvironmentSharedSecretMissingError` already closes for shared
 * environments. The caller must hold a same-named secret in their own scope.
 */
export class SecretsDelegationError extends Error {
  readonly code = 'SECRETS_DELEGATION_MISSING';
  readonly missingNames: string[];
  readonly callerUserId: string;

  constructor(missingNames: string[], callerUserId: string, runId: string) {
    super(
      `Run ${runId} executes as caller ${callerUserId}, who holds no secret named: ` +
        `${missingNames.join(', ')}. Caller-identity runs resolve secrets against ` +
        `the CALLER's scope only — there is no fallback to the automation owner's ` +
        `secrets. Add the secret(s) to the caller's account to proceed.`,
    );
    this.name = 'SecretsDelegationError';
    this.missingNames = missingNames;
    this.callerUserId = callerUserId;
  }
}

/**
 * Thrown when an ORG run (Step 4) cannot resolve every referenced secret
 * from its allowed buckets: the org owned automation's bucket first, then
 * the org bucket, and nothing else. Org runs fail closed on missing names,
 * like delegated runs, because an org run doing its work with a missing
 * credential fails later in stranger places. Names the org and the
 * missing names only, never a value.
 */
export class SecretsOrgError extends Error {
  readonly code = 'SECRETS_ORG_MISSING';
  readonly missingNames: string[];
  readonly orgId: string;

  constructor(missingNames: string[], orgId: string, runId: string) {
    super(
      `Run ${runId} is an org run for org ${orgId}, which holds no secret named: ` +
        `${missingNames.join(', ')}. Org runs resolve secrets against the org's ` +
        `buckets only: there is no fallback to any person's secrets or to the ` +
        `platform bucket. Add the secret(s) to the organization to proceed.`,
    );
    this.name = 'SecretsOrgError';
    this.missingNames = missingNames;
    this.orgId = orgId;
  }
}

/**
 * The org secret subject of a run (Step 4): the org whose bucket the run
 * resolves, set server side only (worker translation of the job's
 * secretsOrgId, after the identity standing gates pass there). The gates
 * themselves (org identity, home org match, active seat, org-secrets:use
 * scope) live in the worker, where the identity and seat records are
 * reachable; this shape carries only what resolution needs.
 */
export interface OrgSecretsContext {
  orgId: string;
}

// Exported for unit tests that assert the caller userId is forwarded into the
// redsecrets resolve() input (see extractSecretNamesFromConfig above for the
// same testability-export pattern). Not part of the stable public surface.
export async function resolveSecrets(
  input: Record<string, unknown>,
  userId: string,
  automationDoc: AutomationDoc | null,
  runId: string,
  graphReferencedNames: string[] = [],
  secretsIdentityUserId?: string,
  secretsIdentity?: SecretsIdentity,
  orgSecrets?: OrgSecretsContext,
): Promise<{ resolvedSecrets: Record<string, string>; enriched: Record<string, unknown> }> {
  const resolvedSecrets: Record<string, string> = Object.create(null);

  // Automation-level opt-out from caller-scoped secrets
  // (docs/RUN-AS-CALLER-DELEGATION-SPEC.md §4). `secretsIdentity:'owner'`
  // keeps THIS run's secretRefs on the owner while connections, environments
  // and workspaces stay caller-resolved — the shape a platform bot needs when
  // the secrets in question are its OWN credentials rather than the caller's.
  // Everything below then takes the undelegated path verbatim, including its
  // graceful degradation, because that is exactly what an owner-resolved run
  // has always done.
  const resolveSecretsAsOwner = secretsIdentity === 'owner';
  const delegatedSecretsUserId = resolveSecretsAsOwner ? undefined : secretsIdentityUserId;

  // Collect secret names from three sources:
  //   1. automation.secretNames   — explicit per-automation declaration
  //   2. {{secret:NAME}} placeholders in owner configuration
  //   3. _secrets.NAME references in the graph's own node configs
  // Source 3 is what makes secrets "just work" for any chat/agent: the graph
  // declares what it needs by referencing it, so the user's matching secret is
  // resolved without a pre-seeded graphInputs placeholder.
  const detectedNames = detectSecretPlaceholders(input);
  const secretNames = [
    ...new Set([
      ...(automationDoc?.secretNames ?? []),
      ...detectedNames,
      ...graphReferencedNames,
    ]),
  ];

  if (secretNames.length === 0) {
    return { resolvedSecrets, enriched: input };
  }

  try {
    // We use redsecrets repository directly, same as the automation processor.
    // Dynamic import so the engine does not take a hard compile-time dep on redsecrets
    // (it may not be installed in all consumers).
    const { repository: secretsRepo } = await import('@redbtn/redsecrets' as any);
    const mongoose = (await import('mongoose')).default;
    const db = mongoose.connection.db;
    if (!db) {
      if (orgSecrets) {
        throw new SecretsOrgError(secretNames, orgSecrets.orgId, runId);
      }
      if (delegatedSecretsUserId) {
        // Delegated run: silently continuing with unresolved secrets would
        // surface later as a confusing tool failure (or worse, a template
        // string leaking `{{secret:NAME}}` downstream). Fail loud instead.
        throw new SecretsDelegationError(secretNames, delegatedSecretsUserId, runId);
      }
      console.warn(`[enrich-input] MongoDB not connected — cannot resolve secrets for run ${runId}`);
      return { resolvedSecrets, enriched: input };
    }

    // Run-as-caller delegation (docs/RUN-AS-CALLER-DELEGATION-SPEC.md): when a
    // delegated identity is supplied, secrets resolve against the CALLER's
    // own user scope — mirroring how connections already resolve via
    // createConnectionFetcher(connectionIdentityUserId ?? userId) in the
    // worker. The automation's secret bucket and the owner's global bucket
    // are deliberately unreachable from a delegated run: a caller-invokable
    // automation must never hand the owner's credentials to a stranger.
    const scopeId = delegatedSecretsUserId ?? (automationDoc?.automationId ?? userId);
    const scope = delegatedSecretsUserId ? 'user' : (automationDoc ? 'automation' : 'user');
    // Owner of the secrets we're allowed to resolve. For automation-scoped runs
    // that's the automation's creator (automationDoc.userId), NOT the run's
    // triggering user — otherwise a triggerer could resolve someone else's
    // automation secrets. For user-scoped runs it's the run's own user. For
    // delegated runs it's the caller.
    // Passing userId lets the hardened redsecrets fallback (>=0.2.0) match only
    // documents owned by that user; the installed 0.1.0 ignores the field, so
    // this is forward-compatible and safe to land ahead of the package fix.
    const ownerUserId = delegatedSecretsUserId ?? String(automationDoc?.userId ?? userId);

    // One greppable line saying the bot's own secrets were used on a run that
    // is otherwise executing as somebody else. Without it, a delegated run
    // reaching the owner's secret bucket is indistinguishable in the logs from
    // one that never delegated at all.
    if (resolveSecretsAsOwner && secretsIdentityUserId) {
      console.log(
        `[enrich-input] secrets resolved as owner ${ownerUserId} for delegated run ${runId} (secretsIdentity=owner)`,
      );
    }

    if (orgSecrets) {
      // Org run (Step 4, Rule 3). One secret subject per run: a caller
      // delegation and an org subject on the same run are a contradiction,
      // refused here as well as at the worker's translation.
      if (delegatedSecretsUserId) {
        throw new Error(
          `Run ${runId} carries both a caller delegation and an org secret subject (org ${orgSecrets.orgId}); a run has exactly one secret subject`,
        );
      }
      const orgId = orgSecrets.orgId;
      const orgPrincipal = `org:${orgId}`;
      // Level 2 first (the org bucket), then level 1 above it (the org
      // owned automation's bucket), so the more specific bucket wins per
      // name. The org call uses the package's scopedOnly switch: the
      // global fallback levels are off and the scoped level is pinned to
      // the org principal, so no person's global documents and no
      // platform global documents can ever resolve here. There is no
      // level 3.
      const orgBatch = await secretsRepo.resolve(db, {
        names: secretNames,
        appName: 'redbtn',
        scope: 'org',
        scopeId: orgId,
        userId: orgPrincipal,
        scopedOnly: true,
      }, 'secrets');
      Object.assign(resolvedSecrets, orgBatch);

      const automationOrgOwned =
        !!automationDoc && automationDoc.ownerKind === 'org' && String(automationDoc.orgId) === orgId;
      if (automationOrgOwned) {
        const automationBatch = await secretsRepo.resolve(db, {
          names: secretNames,
          appName: 'redbtn',
          scope: 'automation',
          scopeId: automationDoc!.automationId,
          // Step 5 carried ship condition (Step 4 review Note 1): pin this
          // level to the org principal with the fallback levels off, the
          // same shape as the org bucket call above. Without the pin, a
          // scoped resolve with no userId returns whatever document sits
          // in the bucket, including one written under a person's userId
          // before a transfer, and a person credential would reach an
          // org run with no gate anywhere in the path.
          userId: orgPrincipal,
          scopedOnly: true,
        }, 'secrets');
        Object.assign(resolvedSecrets, automationBatch);
      }

      const missing = secretNames.filter((n) => !(n in resolvedSecrets));
      if (missing.length > 0) {
        throw new SecretsOrgError(missing, orgId, runId);
      }
      console.log(
        `[enrich-input] Resolved ${Object.keys(resolvedSecrets).length} secret(s) for run ${runId} (org ${orgId})`,
      );
    } else {
      const batch = await secretsRepo.resolve(db, {
        names: secretNames,
        appName: 'redbtn',
        scope,
        scopeId,
        userId: ownerUserId,
      }, 'secrets');

      Object.assign(resolvedSecrets, batch);

      if (Object.keys(resolvedSecrets).length > 0) {
        console.log(`[enrich-input] Resolved ${Object.keys(resolvedSecrets).length} secret(s) for run ${runId}`);
      }
    }
  } catch (err) {
    if (err instanceof SecretsDelegationError) throw err;
    if (err instanceof SecretsOrgError) throw err;
    if (orgSecrets) throw err;
    if (delegatedSecretsUserId) {
      // Delegated run: a resolve failure must not degrade into "run with
      // whatever resolved" — that path's only safe terminal state is an error.
      console.error(`[enrich-input] Secret resolution failed for delegated run ${runId}:`, err);
      throw err;
    }
    console.error(`[enrich-input] Failed to resolve secrets for run ${runId}:`, err);
  }

  // Fail closed for delegated runs: every referenced secret must have resolved
  // from the CALLER's scope. Missing names error out here rather than falling
  // back to the owner (cross-tenant leak) or continuing unresolved.
  if (delegatedSecretsUserId) {
    const missing = secretNames.filter((n) => !(n in resolvedSecrets));
    if (missing.length > 0) {
      throw new SecretsDelegationError(missing, delegatedSecretsUserId, runId);
    }
  }

  // Replace placeholders in input values
  const enriched = replacePlaceholders(input, resolvedSecrets);

  return { resolvedSecrets, enriched };
}

// =============================================================================
// Step 4: Resolve global-state refs
// =============================================================================

async function resolveStateRefs(
  input: Record<string, unknown>,
  userId: string,
  runId: string,
): Promise<{ resolvedState: Record<string, unknown>; enriched: Record<string, unknown> }> {
  const resolvedState: Record<string, unknown> = {};

  const stateRefs = detectStateRefs(input);
  if (stateRefs.size === 0) {
    return { resolvedState, enriched: input };
  }

  try {
    const GlobalStateModel = await getGlobalStateModel();

    for (const [refKey, { namespace, key }] of stateRefs) {
      try {
        const value = await (GlobalStateModel as any).getValue(userId, namespace, key);
        if (value !== undefined && value !== null) {
          resolvedState[refKey] = value;
          console.log(`[enrich-input] Resolved state ref {{state:${refKey}}} for run ${runId}`);
        } else {
          console.warn(`[enrich-input] State ref {{state:${refKey}}} not found or expired — leaving unresolved`);
        }
      } catch (err) {
        console.warn(`[enrich-input] Failed to resolve state ref {{state:${refKey}}}:`, err);
      }
    }
  } catch (err) {
    console.error(`[enrich-input] Failed to access global state model for run ${runId}:`, err);
    return { resolvedState, enriched: input };
  }

  if (Object.keys(resolvedState).length === 0) {
    return { resolvedState, enriched: input };
  }

  const enriched = replaceStateRefs(input, resolvedState);
  return { resolvedState, enriched };
}

// =============================================================================
// Main export: enrichInput()
// =============================================================================

/**
 * Options for enrichInput(). All optional fields follow the TriggeredRun shape.
 */
export interface EnrichInputOptions extends Pick<TriggeredRun, 'input' | 'storedInput' | 'runtimeInput' | 'authorizedAttachmentIds'> {
  /** Resolved or generated run ID (for logging) */
  runId: string;
  /** User ID (required for secret scoping + state lookups) */
  userId: string;
  /** Graph ID — may be resolved from automationDoc if omitted */
  graphId?: string;
  /** Trigger descriptor forwarded into _trigger */
  trigger: Trigger;
  /** Automation ID — enables automation-specific enrichment */
  automationId?: string;
  /** Conversation ID — enables conversation graphInputs + schema defaults */
  conversationId?: string;
  /**
   * Run-as-caller delegation: when set (the worker forwards
   * `connectionIdentityUserId` for `executionIdentity:'caller'` runs), secrets
   * resolve against THIS identity's own scope instead of the automation
   * owner's, and resolution fails closed (`SecretsDelegationError`) on any
   * referenced secret the caller does not hold. Mirrors the existing
   * caller-scoped connection resolution. Omitted = owner-resolved (unchanged).
   */
  secretsIdentityUserId?: string;
  /**
   * Automation-level override for WHICH identity `secretsIdentityUserId`'s run
   * resolves secrets against. Only read when `secretsIdentityUserId` is set.
   *
   *   'caller' (default) — unchanged: the caller's own scope, fail-closed.
   *   'owner'  — resolve secrets exactly as an undelegated run does, against
   *              the automation owner. For a bot lending its OWN credentials;
   *              connections, environments and workspaces stay caller-resolved.
   *
   * docs/RUN-AS-CALLER-DELEGATION-SPEC.md §4.
   */
  secretsIdentity?: SecretsIdentity;
  /**
   * Org secret subject (Step 4): the org id whose bucket this run resolves,
   * server set only, forwarded from the worker's job translation after the
   * identity standing gates pass. When set, the run is an org run for
   * secret resolution: automation bucket (when the automation is org
   * owned), then the org bucket, then nothing, fail closed on missing
   * names. Never combine with secretsIdentityUserId.
   */
  secretsOrgId?: string;
}

/**
 * Enrich a raw graph input with secrets, global-state values, configOverrides,
 * automation metadata, and trigger information.
 *
 * This is the single source of truth for input enrichment. Both the graph
 * processor (chat path) and the automation processor call this function
 * instead of duplicating enrichment logic.
 *
 * @returns EnrichmentResult containing the fully enriched input and derived metadata
 */
export async function enrichInput(options: EnrichInputOptions): Promise<EnrichmentResult> {
  const { trigger, automationId, runId } = options;
  // Enrichment runs before the publisher is initialized. Use the same
  // server-only subject selection as dispatch, never stored or trigger input.
  const { userId, conversationId, connectionIdentityUserId: secretsIdentityUserId,
    secretsIdentity, secretsOrgId: explicitOrg } = createRunIdentity({
      ...options, connectionIdentityUserId: options.secretsIdentityUserId,
    });

  let { graphId } = options;
  const split = options.runtimeInput !== undefined;
  if (!split && (options.storedInput || options.input?._configOverrides ||
      Object.values(options.input ?? {}).some(hasPlaceholder))) throw new Error(missingSettings);
  const runtime = inputData(split ? options.runtimeInput : options.input);
  const stored = split ? options.storedInput ?? {} : {};
  const orgUserId = userId.startsWith('org:') ? userId.slice(4) : undefined;
  if (orgUserId && explicitOrg && explicitOrg !== orgUserId) {
    throw new Error('[enrich-input] Organization does not match the execution identity');
  }
  const secretsOrgId = explicitOrg ?? orgUserId;

  // ── Step 1: Load automation document ────────────────────────────────────────
  let automationDoc: AutomationDoc | null = null;
  if (automationId) {
    automationDoc = await loadAutomationDoc(automationId);
    if (automationDoc) {
      const owned = automationDoc.ownerKind === 'org'
        ? !!secretsOrgId && String(automationDoc.orgId) === secretsOrgId
        : automationDoc.userId != null && String(automationDoc.userId) === userId;
      if (!owned) throw new Error('This automation does not match the execution identity. Please check the owner and organization settings.');
    }

    // Resolve graphId from automation if not explicitly provided
    if (!graphId && automationDoc?.graphId) {
      graphId = automationDoc.graphId;
      console.log(`[enrich-input] Resolved graphId from automation ${automationId}: ${graphId}`);
    }
  }

  // ── Step 2: Load conversation graphInputs + schema defaults + configOverrides ─
  const { graphInputs, schemaDefaults, trustedSchema, configOverrides: conversationConfigOverrides } =
    await loadConversationEnrichment(conversationId, userId, graphId);

  // A conversation owner may share a chat with other writers. Only the
  // producer can attest individual settings via storedInput. A graph's owner
  // is authoritative for its own schema defaults, even outside a conversation.
  const schema = inputData(schemaDefaults);
  const config = {
    ...(trustedSchema ? schema : {}),
    ...inputData(automationDoc?.inputMapping),
    ...inputData(stored),
  };
  for (const key of Object.keys(runtime)) delete config[key];
  // A secret must occupy the whole setting. Only state references can
  // appear inline. Inspect the original text, never a substituted value.
  for (const value of Object.values(config)) {
    if (typeof value === 'string' && !PLACEHOLDER_RE.test(value) &&
        hasPlaceholder(value.replace(STATE_INLINE_RE, ''))) {
      throw new Error('A saved setting contains an invalid reference. Use a secret on its own or a state reference with a namespace and key.');
    }
  }
  const literal = { ...(trustedSchema ? {} : schema), ...inputData(graphInputs), ...runtime };
  for (const key of Object.keys(config)) delete literal[key];
  if (Object.values(literal).some(value => typeof value === 'string' &&
      (PLACEHOLDER_RE.test(value) || /\{\{state:[^.}]+\.[^}]+\}\}/.test(value)))) {
    console.warn('[enrich-input] Leaving placeholders in unverified input literal. Pass storedInput and runtimeInput separately.');
  }

  for (const [key, value] of Object.entries(graphInputs)) {
    if (key === 'use') continue;
    if (hasPlaceholder(value) && !(Object.prototype.hasOwnProperty.call(config, key) ||
        Object.prototype.hasOwnProperty.call(runtime, key))) throw new Error(missingSettings);
  }

  // ── Step 4: Resolve secrets ─────────────────────────────────────────────────
  // Also resolve any secrets the graph references via `_secrets.NAME` so a chat
  // or agent works without a pre-seeded graphInputs placeholder.
  const graphReferencedSecretNames = await collectGraphReferencedSecretNames(graphId);
  const { resolvedSecrets, enriched: afterSecrets } =
    await resolveSecrets(
      config,
      userId,
      automationDoc,
      runId,
      graphReferencedSecretNames,
      secretsIdentityUserId,
      secretsIdentity,
      secretsOrgId ? { orgId: secretsOrgId } : undefined,
    );
  // State references are read from the original configuration, never
  // from the result of secret resolution (or vice versa).
  const { resolvedState, enriched: afterState } =
    await resolveStateRefs(config, userId, runId);
  if (detectSecretPlaceholders(config).some(name => !Object.prototype.hasOwnProperty.call(resolvedSecrets, name)) ||
      [...detectStateRefs(config).keys()].some(name => !Object.prototype.hasOwnProperty.call(resolvedState, name))) {
    throw new Error('A saved secret or state value is unavailable. Please check the job settings and try again.');
  }
  const enriched: EnrichedInput = { ...literal, ...afterState };
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string' && PLACEHOLDER_RE.test(value)) enriched[key] = afterSecrets[key];
  }

  // _secrets — only inject when at least one was resolved
  if (Object.keys(resolvedSecrets).length > 0) {
    enriched._secrets = resolvedSecrets;
  }

  // _state — only inject when at least one was resolved
  if (Object.keys(resolvedState).length > 0) {
    enriched._state = resolvedState;
  }

  // _configOverrides — merge automation + conversation overrides.
  // Priority: automation < same-owner conversation < explicitly stored agent.
  const configOverrides: Record<string, unknown> = Object.create(null);
  if (automationDoc?.configOverrides && typeof automationDoc.configOverrides === 'object') {
    Object.assign(configOverrides, automationDoc.configOverrides);
  }
  if (Object.keys(conversationConfigOverrides).length > 0) {
    Object.assign(configOverrides, conversationConfigOverrides);
  }
  if (stored._configOverrides && typeof stored._configOverrides === 'object') {
    Object.assign(configOverrides, stored._configOverrides);
  }
  if (Object.keys(configOverrides).length > 0) {
    enriched._configOverrides = configOverrides;
  }

  // _automation — metadata for graph nodes that need to know they're in an automation
  if (automationId) {
    enriched._automation = {
      automationId,
      triggeredBy: trigger.type,
      runId,
    };
  }

  // _trigger — canonical trigger descriptor (replaces ad-hoc state.data.triggerType)
  enriched._trigger = trigger;

  // ── Derive execution timeout from input (automation pattern) ─────────────────
  const timeoutMs = Number(enriched.timeout) || 0;

  return {
    input: enriched,
    graphId: graphId ?? '',
    timeoutMs,
    secretsInjected: Object.keys(resolvedSecrets).length,
    stateValuesInjected: Object.keys(resolvedState).length,
  };
}
