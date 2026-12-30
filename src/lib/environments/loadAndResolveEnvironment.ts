/**
 * loadAndResolveEnvironment — bridge between Phase A runtime and Phase B schema.
 *
 * # What this is
 *
 * The Phase A `EnvironmentManager.acquire()` API takes a fully-resolved
 * `IEnvironment` document plus an already-resolved `sshKey: string`. This
 * helper does the lookup + resolution + access check that the caller would
 * otherwise have to inline at every call site (worker tool execution, REST
 * status endpoints, etc.).
 *
 * Phase A intentionally avoided this so the runtime stays free of any hard
 * compile-time dependency on Mongoose or `@redbtn/redsecrets`. Phase B (this
 * module) re-introduces those dependencies at the engine boundary so all
 * call sites use the same lookup + access policy.
 *
 * # What it does (in order)
 *
 *   1. Loads the IEnvironment doc from the `environments` collection by
 *      `environmentId`. Throws `EnvironmentNotFoundError` if missing.
 *   2. Verifies the caller `userId` has access — owner OR `isPublic === true`.
 *      Throws `EnvironmentAccessDeniedError` if not.
 *   3. Resolves `env.secretRef` via `@redbtn/redsecrets` (user scope, app
 *      `redbtn`) **in the CALLER's scope**. For the owner that is their own
 *      scope, unchanged. For a non-owner reaching the env via `isPublic`, the
 *      lookup happens in the caller's own secret scope and NEVER falls back to
 *      the owner's — `isPublic` shares the connection details, not the key.
 *      Throws `EnvironmentSecretMissingError` (owner) or
 *      `EnvironmentSharedSecretMissingError` (non-owner) when the secret is
 *      not present or empty.
 *      Step 8: for an ORG owned environment reached by a run whose userId is
 *      that org's principal, the name resolves from the org's secret store
 *      instead (the org owned automation's bucket where the run has one,
 *      then the org bucket, scopedOnly, fail closed with
 *      `EnvironmentOrgSecretMissingError`). A person or seat run never
 *      resolves an org environment: the principal comparison in hasAccess
 *      refuses it, and the org store is never consulted for a non-principal.
 *   4. Returns `{ env, sshKey }` ready to feed into
 *      `environmentManager.acquire(env, sshKey, userId)`.
 *
 * # Why dynamic imports
 *
 * Both `mongoose` and `@redbtn/redsecrets` are loaded lazily so the engine's
 * non-environment code paths don't pay the cost. This also keeps the engine
 * tarball usable in environments where redsecrets isn't installed (e.g. the
 * MCP-only worker variant some consumers ship).
 *
 * # Phase B vs Phase F
 *
 * The Studio UI (Phase F) goes through the REST API (`/api/v1/environments/:id`),
 * NOT through this helper — the API does its own access checks via
 * Mongoose-side queries. This helper is for the in-process tool path
 * (ssh_shell, ssh_copy, fs pack, process pack), where access has already
 * been gated by the run's userId at the time the graph step fires.
 *
 * @module lib/environments/loadAndResolveEnvironment
 */

import { verifyLoanConnector } from './loan-connector';
import { ENV_DEFAULTS, type IEnvironment, type EnvironmentReconnectPolicy } from './types';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Thrown when the requested environmentId doesn't exist in the
 * `environments` collection. Tool callers should surface this as a
 * "configuration error" — the graph references an env that was deleted or
 * never created.
 */
export class EnvironmentNotFoundError extends Error {
  readonly code = 'ENV_NOT_FOUND';
  constructor(public readonly environmentId: string) {
    super(`Environment not found: ${environmentId}`);
    this.name = 'EnvironmentNotFoundError';
  }
}

/**
 * Thrown when the caller `userId` does not have access to the environment.
 * Owner-only by default; `isPublic: true` opens read/use to any user (with
 * their OWN credentials — see `EnvironmentSharedSecretMissingError`). Future
 * Phase B+ may add explicit participants[]; until then we keep the policy
 * tight.
 */
export class EnvironmentAccessDeniedError extends Error {
  readonly code = 'ENV_ACCESS_DENIED';
  constructor(
    public readonly environmentId: string,
    public readonly userId: string,
  ) {
    super(`User ${userId} does not have access to environment ${environmentId}`);
    this.name = 'EnvironmentAccessDeniedError';
  }
}

/**
 * Thrown when `env.secretRef` resolves to a missing or empty secret. The
 * caller can surface this to the user as "the SSH key for this environment
 * is missing or empty — re-add the secret in /settings/secrets".
 */
export class EnvironmentSecretMissingError extends Error {
  readonly code = 'ENV_SECRET_MISSING';
  constructor(
    public readonly environmentId: string,
    public readonly secretRef: string,
  ) {
    super(`Secret '${secretRef}' for environment ${environmentId} is missing or empty`);
    this.name = 'EnvironmentSecretMissingError';
  }
}

/**
 * Thrown when an ORG owned environment's secretRef name does not resolve in
 * the org's secret store during an org run (Step 8). The message names the
 * org, the environment, and the missing secret name, never a value. The org
 * bucket is the org's own store: no person's scope is ever consulted for an
 * org environment, and a missing name is a hard failure, not a fallback.
 */
export class EnvironmentOrgSecretMissingError extends Error {
  readonly code = 'ENV_ORG_SECRET_MISSING';
  constructor(
    public readonly environmentId: string,
    public readonly secretRef: string,
    public readonly orgId: string,
  ) {
    super(`Secret '${secretRef}' for environment ${environmentId} is missing or empty in the secret store of org ${orgId}`);
    this.name = 'EnvironmentOrgSecretMissingError';
  }
}

/**
 * Thrown when a NON-OWNER reaches a public environment but has no secret of
 * the environment's `secretRef` name in their own scope.
 *
 * `isPublic` is a visibility flag, not consent to hand out the owner's private
 * key: a shared environment shares the connection details (host/port/user), and
 * each caller authenticates with their own credential. There is deliberately NO
 * fallback to the owner's scope — that fallback was the P0 defect this error
 * exists to make impossible.
 *
 * The message names the secret the caller must create in
 * /settings/secrets so the run is self-service to fix.
 */
export class EnvironmentSharedSecretMissingError extends Error {
  readonly code = 'ENV_SHARED_SECRET_MISSING';
  constructor(
    public readonly environmentId: string,
    public readonly secretRef: string,
    public readonly userId: string,
  ) {
    super(
      `Environment ${environmentId} is shared with you, but its credentials are not: ` +
        `create a secret named '${secretRef}' in your own scope (/settings/secrets) to use it. ` +
        `The environment owner's key is never shared.`,
    );
    this.name = 'EnvironmentSharedSecretMissingError';
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Apply Phase A defaults to a raw Mongo doc. The Mongoose schema (Phase B)
 * also enforces these defaults at insert time, but applying them here too
 * means we tolerate documents that pre-date the schema (or that were
 * inserted via the native driver).
 */
function applyDefaults(raw: Record<string, unknown>): IEnvironment {
  const reconnectRaw = (raw.reconnect ?? {}) as Partial<EnvironmentReconnectPolicy>;
  // Preserve the discriminator. `desktop-agent` envs have no SSH host/user/
  // secret — keep those fields optional rather than coercing to `String(undefined)`.
  const kind: IEnvironment['kind'] =
    raw.kind === 'desktop-agent'
      ? 'desktop-agent'
      : raw.kind === 'cli'
        ? 'cli'
        : raw.kind === 'browser'
          ? 'browser'
          : raw.kind === 'device'
            ? 'device'
            : 'self-hosted';
  return {
    environmentId: String(raw.environmentId),
    userId: String(raw.userId),
    ownerKind: raw.ownerKind === 'org' ? 'org' : 'person',
    orgId: typeof raw.orgId === 'string' && raw.orgId ? raw.orgId : undefined,
    name: String(raw.name ?? ''),
    description: raw.description as string | undefined,
    kind,
    host: raw.host !== undefined && raw.host !== null ? String(raw.host) : undefined,
    port: typeof raw.port === 'number' ? raw.port : ENV_DEFAULTS.port,
    user: raw.user !== undefined && raw.user !== null ? String(raw.user) : undefined,
    secretRef: raw.secretRef !== undefined && raw.secretRef !== null ? String(raw.secretRef) : undefined,
    workingDir: raw.workingDir as string | undefined,
    installId: raw.installId as string | undefined,
    capabilities: Array.isArray(raw.capabilities) ? (raw.capabilities as string[]) : undefined,
    lastSeenAt: raw.lastSeenAt
      ? (raw.lastSeenAt instanceof Date ? raw.lastSeenAt : new Date(raw.lastSeenAt as string | number))
      : undefined,
    idleTimeoutMs: typeof raw.idleTimeoutMs === 'number' ? raw.idleTimeoutMs : ENV_DEFAULTS.idleTimeoutMs,
    maxLifetimeMs: typeof raw.maxLifetimeMs === 'number' ? raw.maxLifetimeMs : ENV_DEFAULTS.maxLifetimeMs,
    reconnect: {
      maxAttempts: typeof reconnectRaw.maxAttempts === 'number' ? reconnectRaw.maxAttempts : ENV_DEFAULTS.reconnect.maxAttempts,
      backoffMs: typeof reconnectRaw.backoffMs === 'number' ? reconnectRaw.backoffMs : ENV_DEFAULTS.reconnect.backoffMs,
      maxBackoffMs: typeof reconnectRaw.maxBackoffMs === 'number' ? reconnectRaw.maxBackoffMs : ENV_DEFAULTS.reconnect.maxBackoffMs,
    },
    openCommand: raw.openCommand as string | undefined,
    closeCommand: raw.closeCommand as string | undefined,
    archiveOutputLogs: typeof raw.archiveOutputLogs === 'boolean' ? raw.archiveOutputLogs : ENV_DEFAULTS.archiveOutputLogs,
    isPublic: typeof raw.isPublic === 'boolean' ? raw.isPublic : ENV_DEFAULTS.isPublic,
    createdAt: raw.createdAt instanceof Date ? raw.createdAt : new Date(raw.createdAt as string | number),
    updatedAt: raw.updatedAt instanceof Date ? raw.updatedAt : new Date(raw.updatedAt as string | number),
    lastUsedAt: raw.lastUsedAt
      ? (raw.lastUsedAt instanceof Date ? raw.lastUsedAt : new Date(raw.lastUsedAt as string | number))
      : undefined,
  };
}

/**
 * Owner OR public access. Future versions may add explicit participants[];
 * for now we keep the same policy as ENVIRONMENT-HANDOFF.md §3.5: only the
 * owner can use a non-public environment.
 *
 * NOTE: this gates *reachability* only. Whose secret scope the SSH key is read
 * from is a separate decision — see the caller-scope resolution below.
 */
function hasAccess(env: IEnvironment, userId: string): boolean {
  if (env.userId === userId) return true;
  if (env.isPublic) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Optional dependency injection for tests. Production callers pass nothing
 * and the helper picks up `mongoose` + `@redbtn/redsecrets` via dynamic
 * import. Tests pass mocked versions to avoid spinning up a Mongo + Mongo
 * `secrets` collection.
 *
 * `secretsResolver` returns the raw secret value (PEM string) for a given
 * (name, userId) pair. Production wires this to `repository.resolve(...)`
 * from `@redbtn/redsecrets` scoped to the user.
 *
 * `findEnvironment` returns the raw Mongo doc by environmentId, or null.
 * Production wires this to `db.collection('environments').findOne(...)`.
 */
export interface LoadEnvironmentDeps {
  findEnvironment?: (environmentId: string) => Promise<Record<string, unknown> | null>;
  secretsResolver?: (name: string, userId: string) => Promise<string | null>;
  /**
   * Step 8: resolves a secretRef name in an org's secret store. Production
   * wires this to `@redbtn/redsecrets` with the org order (the org owned
   * automation's bucket where the run has one wins over the org bucket,
   * scopedOnly, the org principal as userId). Tests inject a fake.
   */
  orgSecretsResolver?: (name: string, orgId: string, automationId?: string) => Promise<string | null>;
}

/** Step 8: optional run context for the loader. No RunOptions field is added. */
export interface LoadEnvironmentOptions {
  /** The org owned automation's id, when the run has one (its bucket wins per name). */
  automationId?: string;
}

/**
 * Load + access-check + secret-resolve an environment.
 *
 * @param environmentId — ID from the graph node config (or REST path param)
 * @param userId — Caller user (must own OR env must be public)
 * @param deps — Optional injection point for tests
 * @returns `{ env, sshKey }` ready to pass to `environmentManager.acquire()`
 *
 * @throws EnvironmentNotFoundError — env doesn't exist
 * @throws EnvironmentAccessDeniedError — userId lacks access
 * @throws EnvironmentSecretMissingError — owner's own secretRef resolves to nothing
 * @throws EnvironmentSharedSecretMissingError — non-owner of a public env has no
 *   secret of that name in their own scope (never falls back to the owner's)
 */
export async function loadAndResolveEnvironment(
  environmentId: string,
  userId: string,
  deps: LoadEnvironmentDeps = {},
  options: LoadEnvironmentOptions = {},
): Promise<{ env: IEnvironment; sshKey: string }> {
  if (!environmentId || typeof environmentId !== 'string') {
    throw new Error(`loadAndResolveEnvironment: environmentId must be a non-empty string, got: ${typeof environmentId}`);
  }
  if (!userId || typeof userId !== 'string') {
    throw new Error(`loadAndResolveEnvironment: userId must be a non-empty string, got: ${typeof userId}`);
  }

  // -------------------------------------------------------------------------
  // 1. Load the Mongo doc
  // -------------------------------------------------------------------------
  const findEnvironment = deps.findEnvironment ?? (await defaultFindEnvironment());
  const raw = await findEnvironment(environmentId);
  if (!raw) {
    throw new EnvironmentNotFoundError(environmentId);
  }

  verifyLoanConnector(raw, userId);
  const env = applyDefaults(raw);

  // -------------------------------------------------------------------------
  // 2. Access check (applies to every kind)
  // -------------------------------------------------------------------------
  if (!hasAccess(env, userId)) {
    throw new EnvironmentAccessDeniedError(environmentId, userId);
  }

  // -------------------------------------------------------------------------
  // desktop-agent: push-model connector. There is NO SSH host/port/secret —
  // desktop commands are routed over Redis pub/sub (see the `alert_desktop`
  // and desktop computer-use native tools + the webapp `/ws/desktop` gateway),
  // not an EnvironmentSession exec. Skip secret/sshKey resolution entirely and
  // return an empty key.
  //
  // TODO(Phase 2): build a DesktopAgentSession so `exec` requests can be
  // round-tripped over the connector socket (consent-gated). Until then this
  // helper only validates ownership/visibility for desktop-agent envs.
  // -------------------------------------------------------------------------
  // `cli` is the headless variant of the desktop push connector — same
  // no-SSH, Redis-relayed model, resolved identically. `browser` (the
  // redbtn Browser extension) is the same push model again — one env per
  // browser profile, no SSH host/user/secret — so it short-circuits here too.
  if (env.kind === 'desktop-agent' || env.kind === 'cli' || env.kind === 'browser' || env.kind === 'device') {
    return { env, sshKey: '' };
  }

  // -------------------------------------------------------------------------
  // 3. Secret resolution (self-hosted SSH only)
  // -------------------------------------------------------------------------
  if (!env.secretRef) {
    throw new EnvironmentSecretMissingError(environmentId, '<missing>');
  }
  // Step 8 org branch. An org owned environment reached by a run whose
  // userId is that org's principal (a Step 5 org run) resolves its secretRef
  // name from the ORG's secret store, never from a person's scope. The
  // branch is selected from the record and the run's subject, never from a
  // caller supplied field. A non-principal can only be here through
  // isPublic, which org rows are refused at create and PATCH in the webapp;
  // such a caller falls through to the caller scope path below and never
  // touches the org store.
  if (env.ownerKind === 'org' && env.orgId && userId === `org:${env.orgId}`) {
    const orgSecretsResolver = deps.orgSecretsResolver ?? (await defaultOrgSecretsResolver());
    const sshKey = await orgSecretsResolver(env.secretRef, env.orgId, options.automationId);
    if (!sshKey) {
      throw new EnvironmentOrgSecretMissingError(environmentId, env.secretRef, env.orgId);
    }
    return { env, sshKey };
  }

  const secretsResolver = deps.secretsResolver ?? (await defaultSecretsResolver());

  // Resolve in the CALLER's scope. For the owner that IS their own scope, so
  // owner behaviour is unchanged. For a non-owner who reached this env via
  // `isPublic`, the key comes from the caller's own secret store and there is
  // deliberately NO fallback to the owner's scope: `isPublic` shares the
  // environment (host/port/user), never the owner's private key.
  const isOwner = env.userId === userId;
  const sshKey = await secretsResolver(env.secretRef, userId);
  if (!sshKey) {
    if (!isOwner) {
      throw new EnvironmentSharedSecretMissingError(environmentId, env.secretRef, userId);
    }
    throw new EnvironmentSecretMissingError(environmentId, env.secretRef);
  }

  return { env, sshKey };
}

// ---------------------------------------------------------------------------
// Default dependency factories — production-only
// ---------------------------------------------------------------------------

/**
 * Default `findEnvironment` — uses the active Mongoose connection's native
 * driver to look up `environments.findOne({ environmentId })`. Returns null
 * on miss.
 *
 * Lazily imports mongoose so the engine doesn't hard-depend on it for users
 * who only use Phase A in-process (no schema lookups).
 */
async function defaultFindEnvironment(): Promise<(environmentId: string) => Promise<Record<string, unknown> | null>> {
  const mongoose = (await import('mongoose')).default;
  return async (environmentId: string) => {
    const db = mongoose.connection?.db;
    if (!db) {
      throw new Error('loadAndResolveEnvironment: mongoose is not connected — call connectToDatabase() first');
    }
    const doc = await db.collection('environments').findOne({ environmentId });
    return doc as Record<string, unknown> | null;
  };
}

/**
 * Default `secretsResolver` — uses `@redbtn/redsecrets` scoped to the user
 * and the `redbtn` app namespace.
 *
 * Lazily imports redsecrets so the engine tarball remains usable in
 * environments where the package isn't installed (degraded behaviour: any
 * environmentId-based tool call will throw at this line, which is correct —
 * those tools fundamentally need the secret store).
 */
async function defaultSecretsResolver(): Promise<(name: string, userId: string) => Promise<string | null>> {
  const mongoose = (await import('mongoose')).default;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { repository: secretsRepo } = await import('@redbtn/redsecrets' as any);
  return async (name: string, userId: string) => {
    const db = mongoose.connection?.db;
    if (!db) {
      throw new Error('loadAndResolveEnvironment: mongoose is not connected — secret resolution requires Mongo');
    }
    const batch = await secretsRepo.resolve(
      db,
      {
        names: [name],
        appName: 'redbtn',
        scope: 'user',
        scopeId: userId,
        // Forward the (owner's) userId so the hardened redsecrets fallback only
        // matches that user's documents. Ignored by the installed 0.1.0.
        userId,
      },
      'secrets',
    );
    const value = batch?.[name];
    return typeof value === 'string' && value.length > 0 ? value : null;
  };
}

/**
 * Default `orgSecretsResolver` (Step 8) — uses `@redbtn/redsecrets` against
 * the org's secret store with the Step 4 Rule 3 order: the org bucket
 * (scope org, scopeId the org id) first, then the org owned automation's
 * bucket (scope automation) where the run has one, the more specific bucket
 * winning per name. Both calls pin the org principal as userId and pass
 * scopedOnly, so no person's documents and no platform global documents can
 * resolve here. Failing closed is the caller's job (a null return becomes
 * EnvironmentOrgSecretMissingError).
 */
async function defaultOrgSecretsResolver(): Promise<(name: string, orgId: string, automationId?: string) => Promise<string | null>> {
  const mongoose = (await import('mongoose')).default;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { repository: secretsRepo } = await import('@redbtn/redsecrets' as any);
  return async (name: string, orgId: string, automationId?: string) => {
    const db = mongoose.connection?.db;
    if (!db) {
      throw new Error('loadAndResolveEnvironment: mongoose is not connected — secret resolution requires Mongo');
    }
    const orgPrincipal = `org:${orgId}`;
    const orgBatch = await secretsRepo.resolve(
      db,
      {
        names: [name],
        appName: 'redbtn',
        scope: 'org',
        scopeId: orgId,
        userId: orgPrincipal,
        scopedOnly: true,
      },
      'secrets',
    );
    let value = orgBatch?.[name];
    if (automationId) {
      const automationBatch = await secretsRepo.resolve(
        db,
        {
          names: [name],
          appName: 'redbtn',
          scope: 'automation',
          scopeId: automationId,
          userId: orgPrincipal,
          scopedOnly: true,
        },
        'secrets',
      );
      const automationValue = automationBatch?.[name];
      if (typeof automationValue === 'string' && automationValue.length > 0) {
        value = automationValue;
      }
    }
    return typeof value === 'string' && value.length > 0 ? value : null;
  };
}
