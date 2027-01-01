import { activeCapabilityScope, activeRunContext, isCurrentRun } from '../run/private-desktops';
import { getAuditProfile, getCapabilityProfile } from '../run/contextLookup';
import { enforceToolCapability } from '../permissions/enforce';
import { recordGrantDifference } from '../permissions/resolve';
import { CapabilityDeniedError } from '../permissions/types';

// Transform steps and template lookups reach the hub without native dispatch.
function checkState(tool: string, namespace: string): void {
  const run = activeRunContext();
  if (!run?.identity) return;
  if (!isCurrentRun(run)) throw Error('Run no longer active');
  const state = { runId: run.runId, data: { _capabilityScope: activeCapabilityScope() } };
  if (run.callerGrantsEnforced) {
    enforceToolCapability(getCapabilityProfile(state), tool, { namespace });
    return;
  }
  const shadow = getAuditProfile(state);
  if (shadow === undefined) return;
  try {
    enforceToolCapability(shadow, tool, { namespace });
  } catch (err) {
    if (err instanceof CapabilityDeniedError) recordGrantDifference('graph_' + tool, err.resource, err.action);
  }
}

function segment(value: string): string {
  if (typeof value !== 'string' || value === '.' || value === '..') throw Error('Invalid global state path');
  return encodeURIComponent(value);
}

/**
 * Global State Client for AI Library
 *
 * Provides access to persistent global state that can be shared across
 * workflow executions. This enables workflows to read and write values
 * that persist beyond a single run.
 */

export class GlobalStateClient {
  private baseUrl: string;
  private userId?: string;
  private authToken?: string;
  private workflowId?: string;
  private internalKey?: string;
  private cache: Map<string, { value: any; timestamp: number }>;
  private cacheTTLMs: number;

  constructor(options: Record<string, any> = {}) {
    this.cache = new Map();
    this.cacheTTLMs = 5000;
    this.baseUrl = options.baseUrl || process.env.WEBAPP_URL || 'http://localhost:3000';
    this.userId = activeRunContext()?.identity?.userId ?? options.userId;
    this.authToken = options.authToken;
    this.workflowId = options.workflowId;
    this.internalKey = options.internalKey || process.env.INTERNAL_SERVICE_KEY;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.authToken) headers['Authorization'] = `Bearer ${this.authToken}`;
    if (this.userId) headers['X-User-Id'] = this.userId;
    if (this.internalKey) headers['X-Internal-Key'] = this.internalKey;
    return headers;
  }

  async getValue(namespace: string, key: string): Promise<any> {
    checkState('get_global_state', namespace);
    const cacheKey = `${namespace}.${key}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.cacheTTLMs) return cached.value;

    try {
      const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${segment(namespace)}/values/${segment(key)}`, { headers: this.getHeaders() });
      if (!response.ok) { if (response.status === 404) return undefined; throw new Error(`Failed: ${response.statusText}`); }
      const data = await response.json();
      this.cache.set(cacheKey, { value: data.value, timestamp: Date.now() });
      return data.value;
    } catch (error) {
      console.error(`[GlobalStateClient] Error getting ${namespace}.${key}:`, error);
      return undefined;
    }
  }

  async getNamespaceValues(namespace: string): Promise<Record<string, any>> {
    checkState('list_global_state', namespace);
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${segment(namespace)}/values`, { headers: this.getHeaders() });
      if (!response.ok) { if (response.status === 404) return {}; throw new Error(`Failed: ${response.statusText}`); }
      const data = await response.json();
      for (const [key, value] of Object.entries(data.values || {})) {
        this.cache.set(`${namespace}.${key}`, { value, timestamp: Date.now() });
      }
      return data.values || {};
    } catch (error) {
      console.error(`[GlobalStateClient] Error getting namespace ${namespace}:`, error);
      return {};
    }
  }

  async setValue(namespace: string, key: string, value: any, options?: { description?: string; ttlSeconds?: number }): Promise<boolean | undefined> {
    checkState('set_global_state', namespace);
    const modifiedBy = this.workflowId ? `workflow:${this.workflowId}` : 'system';
    const maxRetries = 3;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${segment(namespace)}/values`, {
          method: 'POST', headers: this.getHeaders(),
          body: JSON.stringify({ key, value, description: options?.description, ttlSeconds: options?.ttlSeconds, modifiedBy }),
        });
        if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error((error as any).message || `Failed: ${response.statusText}`); }
        this.cache.set(`${namespace}.${key}`, { value, timestamp: Date.now() });
        return true;
      } catch (error: any) {
        if (attempt < maxRetries - 1) {
          console.warn(`[GlobalStateClient] setValue retry ${attempt + 1}/${maxRetries} for ${namespace}.${key}: ${error.message}`);
          await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
        } else {
          console.error(`[GlobalStateClient] Error setting ${namespace}.${key} after ${maxRetries} attempts:`, error);
          return false;
        }
      }
    }
  }

  /**
   * Atomically add `by` to a whole-key number via the webapp's
   * `POST .../values/:key/atomic` (`op: 'increment'`). One conditional Mongo
   * update server-side, so concurrent callers never lose increments — unlike
   * a getValue + setValue pair, which also reads through this client's 5s
   * cache.
   *
   * Never retried: an increment is not idempotent, so a blind retry after an
   * ambiguous failure could double-count.
   *
   * Returns `{ supported: false }` when the webapp predates the endpoint (a
   * 404/405 without a JSON error code), so callers can fall back.
   */
  async increment(
    namespace: string,
    key: string,
    by: number,
    options?: { initial?: number; onNonNumber?: 'error' | 'reset'; ttlSeconds?: number; description?: string },
  ): Promise<{ supported: false } | { supported: true; ok: true; value: number } | { supported: true; ok: false; error: string }> {
    checkState('set_global_state', namespace);
    const modifiedBy = this.workflowId ? `workflow:${this.workflowId}` : 'system';
    try {
      const response = await fetch(
        `${this.baseUrl}/api/v1/state/namespaces/${segment(namespace)}/values/${segment(key)}/atomic`,
        {
          method: 'POST',
          headers: this.getHeaders(),
          body: JSON.stringify({
            op: 'increment',
            by,
            ...(options?.initial !== undefined ? { initial: options.initial } : {}),
            ...(options?.onNonNumber ? { onNonNumber: options.onNonNumber } : {}),
            ...(options?.ttlSeconds ? { ttlMs: options.ttlSeconds * 1000 } : {}),
            ...(options?.description ? { description: options.description } : {}),
            // Writer attribution for the state-change trigger's loop guard.
            modifiedBy,
          }),
        },
      );
      const data: any = await response.json().catch(() => null);
      if (!response.ok) {
        if ((response.status === 404 || response.status === 405) && !(data && typeof data === 'object' && 'code' in data)) {
          return { supported: false };
        }
        return { supported: true, ok: false, error: (data && (data.error || data.message)) || `Failed: ${response.status} ${response.statusText}` };
      }
      const value = data?.value as number;
      this.cache.set(`${namespace}.${key}`, { value, timestamp: Date.now() });
      return { supported: true, ok: true, value };
    } catch (error: any) {
      console.error(`[GlobalStateClient] Error incrementing ${namespace}.${key}:`, error);
      return { supported: true, ok: false, error: error?.message ?? String(error) };
    }
  }

  async deleteValue(namespace: string, key: string): Promise<boolean> {
    checkState('delete_global_state', namespace);
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${segment(namespace)}/values/${segment(key)}`, { method: 'DELETE', headers: this.getHeaders() });
      if (!response.ok && response.status !== 404) throw new Error(`Failed: ${response.statusText}`);
      this.cache.delete(`${namespace}.${key}`);
      return true;
    } catch (error) {
      console.error(`[GlobalStateClient] Error deleting ${namespace}.${key}:`, error);
      return false;
    }
  }

  clearCache(): void { this.cache.clear(); }

  async prefetch(namespace: string): Promise<void> { await this.getNamespaceValues(namespace); }

  async resolveTemplatePath(path: string): Promise<any> {
    const parts = path.split('.');
    if (parts.length < 2) return undefined;
    const [namespace, ...keyParts] = parts;
    const key = keyParts[0];
    const value = await this.getValue(namespace, key);
    if (keyParts.length > 1 && value !== undefined && typeof value === 'object') {
      return keyParts.slice(1).reduce((obj: any, k: string) => obj?.[k], value);
    }
    return value;
  }
}

let defaultClient: GlobalStateClient | null = null;

export function getGlobalStateClient(options?: Record<string, any>): GlobalStateClient {
  // TENANT ISOLATION: an identity-bearing client (userId / authToken /
  // internalKey) must NEVER be stashed in the process-wide `defaultClient`
  // singleton. A worker process serves concurrent runs for different users;
  // if caller A's client is cached here, the next NO-OPTIONS caller
  // (templateRenderer's `{{globalState.*}}` lookups, `getGlobalValue` /
  // `setGlobalValue`) reuses A's identity AND A's non-user-keyed value cache
  // → cross-tenant read/write of persistent global state.
  //
  // So: when explicit options are supplied, always return a fresh,
  // caller-owned client (captured locally by the caller before any await).
  // Only the ambient, identity-less client is memoised.
  if (options || activeRunContext()) return new GlobalStateClient(options);
  if (!defaultClient) defaultClient = new GlobalStateClient();
  return defaultClient;
}

export async function getGlobalValue(namespace: string, key: string): Promise<any> {
  return getGlobalStateClient().getValue(namespace, key);
}

export async function setGlobalValue(namespace: string, key: string, value: any, options?: { description?: string; ttlSeconds?: number }): Promise<boolean | undefined> {
  return getGlobalStateClient().setValue(namespace, key, value, options);
}
