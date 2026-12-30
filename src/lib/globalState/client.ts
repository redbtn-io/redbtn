import { runIdentity, globalStateOptions, serviceHeaders } from '../run/identity';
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
    this.userId = options.userId;
    this.authToken = options.authToken;
    this.workflowId = options.workflowId;
    this.internalKey = options.internalKey || process.env.INTERNAL_SERVICE_KEY;
  }

  private getHeaders(): Record<string, string> {
    if (this.userId) return serviceHeaders(this.userId, 'application/json', this.authToken, this.internalKey);
    if (this.authToken?.trim()) return { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.authToken };
    throw new TypeError('Global state requires a userId or an authToken.');
  }

  async getValue(namespace: string, key: string): Promise<any> {
    const cacheKey = `${namespace}.${key}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.cacheTTLMs) return cached.value;

    const headers = this.getHeaders();
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${namespace}/values/${key}`, { headers });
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
    const headers = this.getHeaders();
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${namespace}/values`, { headers });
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
    const modifiedBy = this.workflowId ? `workflow:${this.workflowId}` : 'system';
    const headers = this.getHeaders();
    const maxRetries = 3;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${namespace}/values`, {
          method: 'POST', headers,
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
    const modifiedBy = this.workflowId ? `workflow:${this.workflowId}` : 'system';
    const headers = this.getHeaders();
    try {
      const response = await fetch(
        `${this.baseUrl}/api/v1/state/namespaces/${encodeURIComponent(namespace)}/values/${encodeURIComponent(key)}/atomic`,
        {
          method: 'POST',
          headers,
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
    const headers = this.getHeaders();
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/state/namespaces/${namespace}/values/${key}`, { method: 'DELETE', headers });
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
  if (options) return new GlobalStateClient(options);
  if (runIdentity()) return new GlobalStateClient(globalStateOptions());
  if (!defaultClient) defaultClient = new GlobalStateClient();
  return defaultClient;
}

export async function getGlobalValue(namespace: string, key: string): Promise<any> {
  return getGlobalStateClient().getValue(namespace, key);
}

export async function setGlobalValue(namespace: string, key: string, value: any, options?: { description?: string; ttlSeconds?: number }): Promise<boolean | undefined> {
  return getGlobalStateClient().setValue(namespace, key, value, options);
}
