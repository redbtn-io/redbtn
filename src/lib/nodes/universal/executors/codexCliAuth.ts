/**
 * Coordinated ChatGPT OAuth credential management for `codex-cli` neurons.
 *
 * # Why this module exists
 *
 * A `codex-cli` neuron authenticates with a dedicated ChatGPT subscription
 * sign-in stored as a Codex `auth.json` payload in RedSecrets (never copied
 * from a person's workstation). OpenAI rotates refresh tokens on single use:
 * if two workers or replicas refresh the same `refresh_token` concurrently,
 * the second call invalidates the sign-in and every worker stops working until
 * a human re-authenticates.
 *
 * A per-worker disk cache (like `agy-cli` uses) is therefore unsafe here.
 * Instead:
 *
 *   1. Before spawning a child, the engine checks whether the current access
 *      token outlives the step (with safety margin) and whether `last_refresh`
 *      stays well inside Codex's 8-day proactive refresh threshold.
 *   2. When a refresh is needed, exactly one process across the fleet holds a
 *      Redis distributed lock (`SET NX PX` + compare-and-delete Lua release).
 *   3. Inside the lock, the holder re-reads `auth.json` fresh from RedSecrets
 *      (bypassing `NeuronRegistry`'s 5-minute LRU config cache). If another
 *      worker already refreshed while we waited, we use the fresh token and
 *      skip the OAuth call.
 *   4. Otherwise, we POST `refresh_token` to OpenAI's OAuth token endpoint,
 *      write the rotated `auth.json` back to the exact RedSecrets bucket
 *      where it lives (`repository.set`), and only then release the lock and
 *      hand the credential to the child.
 *   5. When writing the child's private `$CODEX_HOME/auth.json`, we strip
 *      `refresh_token` to `""`. Verified on codex-cli 0.177.3 (2026-12-29):
 *      Codex accepts `refresh_token: ""`, sends `access_token` directly, and
 *      never calls `https://auth.openai.com/oauth/token`, even on HTTP 401.
 *      A child process can therefore never rotate or leak the shared refresh
 *      token.
 *
 * There is no second secret store. If the secret store or Redis lock is
 * unavailable when a refresh is needed, this module fails closed before
 * calling the OAuth endpoint.
 *
 * @module lib/nodes/universal/executors/codexCliAuth
 */

import * as crypto from 'crypto';
import { isSystemResource } from '../../../system-resource';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

// =============================================================================
// Constants
// =============================================================================

/** Default OpenAI OAuth token refresh endpoint used by Codex CLI. */
export const DEFAULT_CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';

/** Public OAuth client id registered for OpenAI Codex CLI. */
export const DEFAULT_CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

/** Extra validity margin beyond the step budget so the token never expires mid-step. */
export const ACCESS_TOKEN_SAFETY_MARGIN_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Cap on the proactive validity horizon requested from the access token.
 * Steps with `timeoutMs: 0` ("unlimited", ~24.8 days) cannot demand a 25-day
 * access token because OpenAI access tokens live ~10 days; 24 hours covers
 * normal and long steps while guaranteeing refresh well before expiry.
 */
export const MAX_PROACTIVE_HORIZON_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Codex CLI proactively refreshes when `last_refresh` is older than ~8 days.
 * We refresh once `now + horizon - last_refresh` would cross 7 days (or when
 * `last_refresh` itself is already >= 6 days old), keeping every child well
 * inside the fresh window.
 */
export const CODEX_PROACTIVE_REFRESH_AGE_MS = 6 * 24 * 60 * 60 * 1000; // 6 days
export const CODEX_LAST_REFRESH_CEILING_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Redis distributed lock TTL. Must cover the slowest honest holder: the 30 s
 * OAuth timeout plus every write attempt below. A lock that expires earlier
 * would let a second worker spend the same refresh token.
 */
export const AUTH_LOCK_TTL_MS = 120_000;

/** Default maximum wait for another worker's lock: longer than its TTL, so a crashed holder is waited out. */
export const AUTH_LOCK_WAIT_MS = 150_000;

/** Pauses between attempts to store a rotated credential. */
export const SECRET_WRITE_RETRY_MS: readonly number[] = [500, 2_000, 5_000];

/** Poll interval while waiting for the refresh lock. */
export const AUTH_LOCK_POLL_MS = 250;

/** HTTP timeout for OpenAI's OAuth token refresh request. */
export const OAUTH_REFRESH_TIMEOUT_MS = 30_000;

/** Lua compare-and-delete so a lock holder never removes another worker's lock. */
export const RELEASE_LOCK_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

// =============================================================================
// Types & Errors
// =============================================================================

export class CodexAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CodexAuthError';
    this.code = code;
  }
}

export interface CodexAuthTokens {
  access_token: string;
  refresh_token: string;
  id_token?: string;
  account_id?: string;
  [key: string]: unknown;
}

export interface CodexAuthFile {
  auth_mode?: string;
  OPENAI_API_KEY?: string | null;
  tokens: CodexAuthTokens;
  last_refresh?: string;
  [key: string]: unknown;
}

export interface CodexSecretLocation {
  name: string;
  appName: string;
  scope: 'user' | 'global';
  scopeId?: string;
  userId: string;
}

/** Minimal RedSecrets read/write seam for coordinated refresh and unit tests. */
export interface CodexAuthStore {
  read(): Promise<{ raw: string; location: CodexSecretLocation } | null>;
  write(raw: string, location: CodexSecretLocation): Promise<void>;
}

/** Minimal Redis client seam for the distributed refresh lock. */
export interface CodexLockRedisClient {
  set(key: string, value: string, pxMode: 'PX', ttlMs: number, nxMode: 'NX'): Promise<unknown>;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface CodexOAuthRefreshResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  [key: string]: unknown;
}

export interface PrepareCodexAuthOptions {
  /** Initial secret string from `neuronCfg.apiKey` (may be LRU-cached). */
  initialRawAuth: string;
  /** RedSecrets entry name on the neuron document. */
  secretName?: string;
  /** Owner userId under which the secret resolves. */
  ownerUserId?: string;
  /** Remaining wall-clock budget of this step (ms). */
  stepBudgetMs: number;
  /** Abort signal for the step. */
  abortSignal?: AbortSignal;
  /** Called after a successful write-back so caches can be invalidated. */
  onRefreshed?: () => void;
  /** Optional seams for tests; never configurable from neuron documents. */
  store?: CodexAuthStore | null;
  redisFactory?: (opts: { signal?: AbortSignal; timeoutMs: number }) => Promise<CodexLockRedisClient>;
  fetchFn?: typeof fetch;
  now?: () => number;
  lockTtlMs?: number;
  lockWaitMs?: number;
  lockPollMs?: number;
  writeRetryMs?: readonly number[];
}

export interface PreparedCodexAuth {
  /** Full parsed auth record (including rotated refresh_token, never written to child). */
  auth: CodexAuthFile;
  /** Child-safe JSON string with `refresh_token: ""` and `OPENAI_API_KEY: null`. */
  childAuthJson: string;
  /** True if this call performed a coordinated OAuth refresh. */
  refreshed: boolean;
  /** Tokens to scrub from logs and stderr. */
  secretsToRedact: string[];
}

// =============================================================================
// Auth JSON parsing & freshness checks
// =============================================================================

/**
 * Decode the `exp` claim (milliseconds since epoch) from a JWT access token.
 * Returns `null` when the string is not a decodable JWT with a numeric `exp`.
 */
export function decodeJwtExpMs(token: string): number | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4));
    const decoded = Buffer.from(base64 + pad, 'base64').toString('utf8');
    const payload = JSON.parse(decoded) as AnyObject;
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

/**
 * Parse and validate a Codex `auth.json` secret payload.
 *
 * Refuses API-key payloads so a subscription neuron can never silently run on
 * a metered OpenAI API key.
 */
export function parseCodexAuthJson(raw: string): CodexAuthFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CodexAuthError(
      'codex_invalid_auth',
      `Codex auth secret is not valid JSON (${err instanceof Error ? err.message : String(err)}). ` +
        'Store the full contents of auth.json produced by `codex login --device-auth`.',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CodexAuthError(
      'codex_invalid_auth',
      'Codex auth secret must be a JSON object produced by `codex login --device-auth`.',
    );
  }
  const obj = parsed as AnyObject;
  if (typeof obj.OPENAI_API_KEY === 'string' && obj.OPENAI_API_KEY.trim().length > 0) {
    throw new CodexAuthError(
      'codex_invalid_auth',
      'Codex auth secret contains a non-empty OPENAI_API_KEY. codex-cli requires a ChatGPT ' +
        'subscription auth.json (from `codex login --device-auth`), never a metered API key.',
    );
  }
  if (typeof obj.auth_mode === 'string' && obj.auth_mode.toLowerCase() === 'apikey') {
    throw new CodexAuthError(
      'codex_invalid_auth',
      'Codex auth secret has auth_mode "apikey". codex-cli requires a ChatGPT subscription sign-in.',
    );
  }
  const tokens = obj.tokens;
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
    throw new CodexAuthError(
      'codex_invalid_auth',
      'Codex auth secret is missing the `tokens` object from `codex login --device-auth`.',
    );
  }
  const accessToken = typeof (tokens as AnyObject).access_token === 'string'
    ? ((tokens as AnyObject).access_token as string).trim()
    : '';
  if (!accessToken) {
    throw new CodexAuthError(
      'codex_invalid_auth',
      'Codex auth secret is missing `tokens.access_token`.',
    );
  }
  const refreshToken = typeof (tokens as AnyObject).refresh_token === 'string'
    ? ((tokens as AnyObject).refresh_token as string).trim()
    : '';
  return {
    ...obj,
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      ...(tokens as AnyObject),
      access_token: accessToken,
      refresh_token: refreshToken,
    },
  };
}

/**
 * Effective validity horizon required for a step so the access token outlives
 * it with headroom.
 */
export function requiredValidityMs(stepBudgetMs: number): number {
  const bounded = Number.isFinite(stepBudgetMs) && stepBudgetMs > 0
    ? Math.min(stepBudgetMs, MAX_PROACTIVE_HORIZON_MS)
    : MAX_PROACTIVE_HORIZON_MS;
  return bounded + ACCESS_TOKEN_SAFETY_MARGIN_MS;
}

/**
 * True when the stored `auth.json` should be refreshed before spawning a child.
 *
 * Refreshes when either:
 *   1. `tokens.access_token`'s JWT `exp` is absent or within `requiredValidityMs`
 *      of `nowMs`, OR
 *   2. `last_refresh` is absent/invalid, already >= 6 days old, or would cross
 *      7 days before the step ends (Codex's own proactive threshold is 8 days).
 */
export function codexAuthNeedsRefresh(
  auth: CodexAuthFile,
  nowMs: number,
  stepBudgetMs: number,
): boolean {
  const needed = requiredValidityMs(stepBudgetMs);
  const expMs = decodeJwtExpMs(auth.tokens.access_token);
  if (expMs === null || expMs - nowMs <= needed) {
    return true;
  }
  const lastRefreshMs = typeof auth.last_refresh === 'string' ? Date.parse(auth.last_refresh) : NaN;
  if (!Number.isFinite(lastRefreshMs)) {
    return true;
  }
  const ageNow = nowMs - lastRefreshMs;
  if (ageNow >= CODEX_PROACTIVE_REFRESH_AGE_MS) {
    return true;
  }
  const ageAtStepEnd = nowMs + Math.min(Math.max(0, stepBudgetMs), MAX_PROACTIVE_HORIZON_MS) - lastRefreshMs;
  if (ageAtStepEnd >= CODEX_LAST_REFRESH_CEILING_MS) {
    return true;
  }
  return false;
}

/**
 * Build the `auth.json` written into a child's private `$CODEX_HOME`.
 *
 * Strips `refresh_token` to `""` so the child process can never call OpenAI's
 * OAuth refresh endpoint or rotate/exfiltrate the shared refresh token.
 */
export function buildChildCodexAuthJson(auth: CodexAuthFile, nowMs: number): string {
  const childAuth: CodexAuthFile = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      ...(auth.tokens.id_token ? { id_token: auth.tokens.id_token } : {}),
      access_token: auth.tokens.access_token,
      refresh_token: '',
      ...(auth.tokens.account_id ? { account_id: auth.tokens.account_id } : {}),
    },
    last_refresh:
      typeof auth.last_refresh === 'string' && Number.isFinite(Date.parse(auth.last_refresh))
        ? auth.last_refresh
        : new Date(nowMs).toISOString(),
  };
  return JSON.stringify(childAuth, null, 2);
}

/** Compute the RedSecrets owner userId matching `NeuronRegistry.getConfig`. */
export function resolveSecretOwnerUserId(
  neuronCfg: AnyObject,
  callerUserId: string | undefined,
): string | undefined {
  if (isSystemResource(neuronCfg)) {
    return callerUserId || (typeof neuronCfg?.userId === 'string' ? neuronCfg.userId : undefined);
  }
  if (typeof neuronCfg?.userId === 'string' && neuronCfg.userId) return neuronCfg.userId;
  return callerUserId;
}

// =============================================================================
// RedSecrets store adapter (no second store)
// =============================================================================

/**
 * Create a RedSecrets adapter targeting the exact secret bucket that
 * `NeuronRegistry.resolveSecret` reads from.
 *
 * `repository.resolve` checks three levels in order:
 *   1. `{ appName: 'redbtn', scope: 'user', scopeId: ownerUserId, userId: ownerUserId }`
 *   2. `{ appName: 'redbtn', scope: 'global', userId: ownerUserId }`
 *   3. `{ appName: '*', scope: 'global', userId: ownerUserId }`
 *
 * By probing in that exact order with `repository.get`, we always read the
 * authoritative copy fresh (never `NeuronRegistry`'s 5-minute LRU cache) and
 * write refreshed tokens back to the exact same document.
 */
export function createRedSecretsCodexAuthStore(
  secretName: string,
  ownerUserId: string,
): CodexAuthStore {
  const candidates: CodexSecretLocation[] = [
    { name: secretName, appName: 'redbtn', scope: 'user', scopeId: ownerUserId, userId: ownerUserId },
    { name: secretName, appName: 'redbtn', scope: 'global', userId: ownerUserId },
    { name: secretName, appName: '*', scope: 'global', userId: ownerUserId },
  ];

  async function loadSecretsContext(): Promise<{ db: unknown; repo: AnyObject }> {
    let db: unknown = undefined;
    try {
      const mongoose = (await import('mongoose')).default;
      db = mongoose.connection?.db;
    } catch {
      db = undefined;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: AnyObject = await import('@redbtn/redsecrets' as any);
    const repo = mod?.repository;
    if (!repo || typeof repo.get !== 'function' || typeof repo.set !== 'function') {
      throw new CodexAuthError(
        'codex_secret_write_failed',
        'Cannot read/write Codex auth secret: @redbtn/redsecrets repository.get/set is unavailable.',
      );
    }
    const mode = typeof mod.routingMode === 'function' ? mod.routingMode((db as AnyObject)?.databaseName) : 'direct';
    if (!db && mode !== 'service') {
      throw new CodexAuthError(
        'codex_secret_write_failed',
        'Cannot access RedSecrets: mongoose is not connected and redsecrets service mode is not active.',
      );
    }
    return { db, repo };
  }

  return {
    async read() {
      const { db, repo } = await loadSecretsContext();
      for (const loc of candidates) {
        const value = await repo.get(
          db,
          {
            name: loc.name,
            appName: loc.appName,
            scope: loc.scope,
            ...(loc.scopeId ? { scopeId: loc.scopeId } : {}),
            userId: loc.userId,
          },
          'secrets',
        );
        if (typeof value === 'string' && value.trim().length > 0) {
          return { raw: value, location: loc };
        }
      }
      return null;
    },

    async write(raw: string, loc: CodexSecretLocation) {
      const { db, repo } = await loadSecretsContext();
      await repo.set(
        db,
        {
          name: loc.name,
          value: raw,
          appName: loc.appName,
          scope: loc.scope,
          ...(loc.scopeId ? { scopeId: loc.scopeId } : {}),
          userId: loc.userId,
          updatedBy: 'codex-cli-executor',
        },
        'secrets',
      );
    },
  };
}

// =============================================================================
// Redis distributed lock
// =============================================================================

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError('Codex auth refresh aborted while waiting for lock'));
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError('Codex auth refresh aborted while waiting for lock'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultRedisFactory(opts: {
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<CodexLockRedisClient> {
  const redisUrl = process.env.REDIS_URL;
  if (typeof redisUrl !== 'string' || redisUrl.trim() === '') {
    throw new CodexAuthError(
      'codex_secret_write_failed',
      'REDIS_URL is required to coordinate Codex OAuth token refresh across workers.',
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const Redis = require('ioredis');
  const client = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: Math.max(1, Math.min(5_000, opts.timeoutMs)),
    commandTimeout: 5_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (opts.signal?.aborted) {
      client.disconnect();
      reject(abortError('Codex auth refresh aborted before Redis connect'));
      return;
    }
    onAbort = () => {
      client.disconnect();
      reject(abortError('Codex auth refresh aborted during Redis connect'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([client.connect(), aborted]);
    return client as CodexLockRedisClient;
  } catch (err) {
    client.disconnect();
    throw err;
  } finally {
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** Stable Redis lock key for one RedSecrets credential (no secret material in key). */
export function codexRefreshLockKey(ownerUserId: string, secretName: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${ownerUserId}\0${secretName}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `redbtn:codex-cli:auth-refresh:${hash}`;
}

export async function withCodexRefreshLock<T>(
  opts: {
    lockKey: string;
    abortSignal?: AbortSignal;
    ttlMs?: number;
    waitMs?: number;
    pollMs?: number;
    redisFactory?: (opts: { signal?: AbortSignal; timeoutMs: number }) => Promise<CodexLockRedisClient>;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const ttlMs = opts.ttlMs ?? AUTH_LOCK_TTL_MS;
  const waitMs = opts.waitMs ?? AUTH_LOCK_WAIT_MS;
  const pollMs = opts.pollMs ?? AUTH_LOCK_POLL_MS;
  const startedAt = Date.now();
  const factory = opts.redisFactory ?? defaultRedisFactory;

  let client: CodexLockRedisClient;
  try {
    client = await factory({ signal: opts.abortSignal, timeoutMs: waitMs });
  } catch (err) {
    if ((err as AnyObject)?.name === 'AbortError' || err instanceof CodexAuthError) throw err;
    throw new CodexAuthError(
      'codex_refresh_lock_timeout',
      `Could not connect to Redis for Codex OAuth refresh lock: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const lockToken = crypto.randomUUID();
  let acquired = false;
  try {
    while (!acquired) {
      if (opts.abortSignal?.aborted) {
        throw abortError('Codex auth refresh aborted while waiting for lock');
      }
      const res = await client.set(opts.lockKey, lockToken, 'PX', ttlMs, 'NX');
      if (res === 'OK' || res === true) {
        acquired = true;
        break;
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= waitMs) {
        throw new CodexAuthError(
          'codex_refresh_lock_timeout',
          `Timed out after ${waitMs} ms waiting for the Redis lock to refresh the Codex OAuth token.`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, waitMs - elapsed)), opts.abortSignal);
    }

    return await fn();
  } finally {
    if (acquired) {
      try {
        await client.eval(RELEASE_LOCK_SCRIPT, 1, opts.lockKey, lockToken);
      } catch (err) {
        console.warn('[CodexCli] failed to release Redis auth refresh lock:', err);
      }
    }
    try {
      await client.quit?.();
    } catch {
      client.disconnect?.();
    }
  }
}

// =============================================================================
// OAuth refresh HTTP call
// =============================================================================

export async function refreshCodexOAuthToken(params: {
  refreshToken: string;
  fetchFn?: typeof fetch;
  abortSignal?: AbortSignal;
  tokenUrl?: string;
  clientId?: string;
}): Promise<CodexOAuthRefreshResponse> {
  const tokenUrl = params.tokenUrl || process.env.CODEX_OAUTH_TOKEN_URL || DEFAULT_CODEX_OAUTH_TOKEN_URL;
  const clientId = params.clientId || process.env.CODEX_OAUTH_CLIENT_ID || DEFAULT_CODEX_OAUTH_CLIENT_ID;
  const fetchImpl = params.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OAUTH_REFRESH_TIMEOUT_MS);
  timer.unref?.();
  const onParentAbort = () => controller.abort();
  if (params.abortSignal) {
    if (params.abortSignal.aborted) controller.abort();
    else params.abortSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: params.refreshToken,
        client_id: clientId,
      }),
      signal: controller.signal,
    });

    const bodyText = await response.text().catch(() => '');
    let bodyJson: AnyObject | null = null;
    try {
      bodyJson = bodyText ? (JSON.parse(bodyText) as AnyObject) : null;
    } catch {
      bodyJson = null;
    }

    if (!response.ok) {
      const errorCode = String(bodyJson?.error?.code ?? bodyJson?.error ?? '');
      const errorDesc = String(
        bodyJson?.error_description ?? bodyJson?.error?.message ?? bodyText.slice(0, 300),
      ).trim();

      if (
        response.status === 400 ||
        response.status === 401 ||
        response.status === 403 ||
        /invalid_grant|refresh_token_reused|refresh_token_invalidated|refresh_token_expired|unauthorized/i.test(
          `${errorCode} ${errorDesc}`,
        )
      ) {
        throw new CodexAuthError(
          'codex_auth_required',
          `ChatGPT OAuth token refresh was rejected (HTTP ${response.status}${errorCode ? ` ${errorCode}` : ''}): ` +
            `${errorDesc || 'refresh token rejected'}. Re-authenticate with \`codex login --device-auth\` ` +
            'into an empty CODEX_HOME and update the RedSecrets entry.',
        );
      }
      if (response.status === 429) {
        throw new CodexAuthError(
          'codex_rate_limited',
          `OpenAI OAuth token endpoint rate limited (HTTP 429): ${errorDesc || 'too many requests'}`,
        );
      }
      throw new CodexAuthError(
        'codex_error_result',
        `OpenAI OAuth token refresh failed (HTTP ${response.status}): ${errorDesc || 'upstream error'}`,
      );
    }

    const accessToken = typeof bodyJson?.access_token === 'string' ? bodyJson.access_token.trim() : '';
    if (!accessToken) {
      throw new CodexAuthError(
        'codex_error_result',
        'OpenAI OAuth token refresh succeeded (HTTP 200) but returned no access_token.',
      );
    }
    return {
      ...bodyJson,
      access_token: accessToken,
      ...(typeof bodyJson?.refresh_token === 'string' && bodyJson.refresh_token.trim()
        ? { refresh_token: bodyJson.refresh_token.trim() }
        : {}),
      ...(typeof bodyJson?.id_token === 'string' && bodyJson.id_token.trim()
        ? { id_token: bodyJson.id_token.trim() }
        : {}),
    };
  } catch (err) {
    if (err instanceof CodexAuthError) throw err;
    if (params.abortSignal?.aborted) {
      throw abortError('Codex OAuth refresh aborted');
    }
    throw new CodexAuthError(
      'codex_error_result',
      `OpenAI OAuth token refresh request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
    if (params.abortSignal) params.abortSignal.removeEventListener('abort', onParentAbort);
  }
}

/** Merge a token refresh response back into the `auth.json` document. */
export function mergeRefreshedAuth(
  previous: CodexAuthFile,
  refreshed: CodexOAuthRefreshResponse,
  nowMs: number,
): CodexAuthFile {
  return {
    ...previous,
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      ...previous.tokens,
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token || previous.tokens.refresh_token,
      ...(refreshed.id_token ? { id_token: refreshed.id_token } : {}),
    },
    last_refresh: new Date(nowMs).toISOString(),
  };
}

// =============================================================================
// Top-level coordinator
// =============================================================================

function collectRedactions(auth: CodexAuthFile): string[] {
  const out: string[] = [];
  for (const val of [auth.tokens.access_token, auth.tokens.refresh_token, auth.tokens.id_token]) {
    if (typeof val === 'string' && val.length >= 8) out.push(val);
  }
  return out;
}

/**
 * Resolve a guaranteed-fresh ChatGPT subscription credential for one step.
 *
 * Guarantees:
 *   - Never shares or rotates a refresh token concurrently across workers
 *     (coordinated under a Redis distributed lock).
 *   - Writes the rotated `auth.json` back to RedSecrets BEFORE releasing the
 *     lock and BEFORE any child uses the new access token.
 *   - Strips `refresh_token` from the child's `auth.json` so a child never
 *     refreshes by itself.
 *   - Fails closed if a refresh is needed and either Redis or RedSecrets write
 *     access is unavailable.
 */
export async function prepareCodexAuth(
  options: PrepareCodexAuthOptions,
): Promise<PreparedCodexAuth> {
  const now = options.now ?? Date.now;
  const store =
    options.store !== undefined
      ? options.store
      : options.secretName && options.ownerUserId
        ? createRedSecretsCodexAuthStore(options.secretName, options.ownerUserId)
        : null;

  // Step 1: Prefer a fresh read from RedSecrets when available, because
  // `NeuronRegistry.getConfig()` caches `apiKey` for 5 minutes and another
  // worker may have rotated the credential since then.
  let currentRaw = options.initialRawAuth;
  if (store) {
    try {
      const fresh = await store.read();
      if (fresh?.raw) currentRaw = fresh.raw;
    } catch {
      // If the store cannot be read yet (for example in unit tests without
      // Mongo), we still validate `initialRawAuth`. If a refresh turns out to
      // be needed below, we fail closed inside the lock.
    }
  }

  const parsedInitial = parseCodexAuthJson(currentRaw);
  const redactions = new Set<string>(collectRedactions(parsedInitial));

  // Fast path: access token outlives this step and `last_refresh` is fresh.
  if (!codexAuthNeedsRefresh(parsedInitial, now(), options.stepBudgetMs)) {
    return {
      auth: parsedInitial,
      childAuthJson: buildChildCodexAuthJson(parsedInitial, now()),
      refreshed: false,
      secretsToRedact: [...redactions],
    };
  }

  // Slow path: refresh is required. Never refresh without a writable secret
  // store and a distributed Redis lock.
  if (!store || !options.secretName || !options.ownerUserId) {
    throw new CodexAuthError(
      'codex_secret_write_failed',
      'Codex access token needs refresh, but this neuron has no writable RedSecrets entry ' +
        '(set secretName on the neuron so the rotated refresh token can be persisted before use).',
    );
  }

  const lockKey = codexRefreshLockKey(options.ownerUserId, options.secretName);
  const lockWaitMs = options.lockWaitMs ?? Math.min(AUTH_LOCK_WAIT_MS, Math.max(5_000, options.stepBudgetMs));

  return await withCodexRefreshLock(
    {
      lockKey,
      abortSignal: options.abortSignal,
      ttlMs: options.lockTtlMs,
      waitMs: lockWaitMs,
      pollMs: options.lockPollMs,
      redisFactory: options.redisFactory,
    },
    async () => {
      // Double-check under the lock: another worker may have refreshed and
      // written the new auth.json while we waited.
      let loaded: { raw: string; location: CodexSecretLocation } | null;
      try {
        loaded = await store.read();
      } catch (err) {
        if (err instanceof CodexAuthError) throw err;
        throw new CodexAuthError(
          'codex_secret_write_failed',
          `Cannot read Codex auth secret from RedSecrets before refresh: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!loaded) {
        throw new CodexAuthError(
          'codex_secret_write_failed',
          `Secret '${options.secretName}' was not found in RedSecrets for owner '${options.ownerUserId}'; ` +
            'refusing to refresh without a target secret entry to persist the rotated token.',
        );
      }

      const latest = parseCodexAuthJson(loaded.raw);
      for (const s of collectRedactions(latest)) redactions.add(s);

      if (!codexAuthNeedsRefresh(latest, now(), options.stepBudgetMs)) {
        return {
          auth: latest,
          childAuthJson: buildChildCodexAuthJson(latest, now()),
          refreshed: false,
          secretsToRedact: [...redactions],
        };
      }

      if (!latest.tokens.refresh_token) {
        throw new CodexAuthError(
          'codex_auth_required',
          'Codex access token is expiring and `tokens.refresh_token` is empty. ' +
            'Re-authenticate with `codex login --device-auth` into an empty CODEX_HOME and update the secret.',
        );
      }

      if (options.abortSignal?.aborted) {
        throw abortError('Codex auth refresh aborted before it started');
      }

      // Prove that we may write before spending the refresh token: store the
      // current value again. Without this, a worker that can only read secrets
      // would retire the old token and then fail to save the new one.
      try {
        await store.write(loaded.raw, loaded.location);
      } catch (err) {
        if (err instanceof CodexAuthError) throw err;
        throw new CodexAuthError(
          'codex_secret_write_failed',
          `This worker may not write the secret '${options.secretName}', so the Codex sign-in was not refreshed ` +
            `and is still intact: ${err instanceof Error ? err.message : String(err)}. ` +
            'Give the worker write access to this one secret.',
        );
      }

      // From here to the write, a cancelled step must not stop us. OpenAI retires
      // the old refresh token when it answers, so dropping the answer would end
      // the sign-in for every worker. Only the request's own timeout applies.
      const refreshedResp = await refreshCodexOAuthToken({
        refreshToken: latest.tokens.refresh_token,
        fetchFn: options.fetchFn,
      });

      const refreshNow = now();
      const updatedAuth = mergeRefreshedAuth(latest, refreshedResp, refreshNow);
      for (const s of collectRedactions(updatedAuth)) redactions.add(s);

      // Persist the rotated credential to RedSecrets BEFORE releasing the lock
      // and BEFORE any child uses the new access token.
      const retries = options.writeRetryMs ?? SECRET_WRITE_RETRY_MS;
      let writeError: unknown;
      for (let attempt = 0; attempt <= retries.length; attempt += 1) {
        try {
          await store.write(JSON.stringify(updatedAuth, null, 2), loaded.location);
          writeError = undefined;
          break;
        } catch (err) {
          writeError = err ?? new Error('unknown write error');
          if (attempt < retries.length) await sleep(retries[attempt]);
        }
      }
      if (writeError !== undefined) {
        const err = writeError;
        if (err instanceof CodexAuthError) throw err;
        throw new CodexAuthError(
          'codex_secret_write_failed',
          `Refreshed Codex OAuth token could not be written back to RedSecrets ` +
            `(${loaded.location.appName}/${loaded.location.scope}/${loaded.location.name}): ` +
            `${err instanceof Error ? err.message : String(err)}. ` +
            'The rotated refresh token may need re-authentication if it was not persisted.',
        );
      }

      try {
        options.onRefreshed?.();
      } catch {
        /* cache invalidation is best-effort */
      }

      return {
        auth: updatedAuth,
        childAuthJson: buildChildCodexAuthJson(updatedAuth, refreshNow),
        refreshed: true,
        secretsToRedact: [...redactions],
      };
    },
  );
}
