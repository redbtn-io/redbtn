/**
 * Set Global State — Native Tool
 *
 * Writes a single value into a global-state namespace via the webapp API
 * (`POST /api/v1/state/namespaces/:namespace/values`).
 *
 * Spec: TOOL-HANDOFF.md §4.2
 *   - inputs: namespace (required), key (required), value (required, arbitrary JSON),
 *             description? (string, UI metadata),
 *             ttlSeconds? (number, server-enforced TTL)
 *   - output: { ok: true }
 *
 * Auth: same Bearer / X-Internal-Key fallback pattern as other state tools.
 *
 * Notes:
 *   - The underlying API will lazily create the namespace on first write
 *     with the caller as owner (see `ensureNamespaceForWrite`).
 *   - If the namespace exists but the caller lacks member+ access, the
 *     API returns 403 — that surfaces here as `isError: true`.
 *   - Per the handoff spec, we do NOT use GlobalStateClient's in-memory
 *     cache. Each tool call is independent.
 */

import { destroys } from '../tool-annotations';
import type {
  NativeToolDefinition,
  NativeToolContext,
  NativeMcpResult,
} from '../native-registry';
import { formatStateApiError } from '../state-error';
import {
  containsSecretSetMark,
  isExactSecretMark,
  preserveStoredSecrets,
} from '../../utils/stored-secrets';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface SetGlobalStateArgs {
  namespace: string;
  key: string;
  value: unknown;
  description?: string;
  ttlSeconds?: number;
}

function getBaseUrl(): string {
  return process.env.WEBAPP_URL || 'http://localhost:3000';
}

function buildHeaders(context: NativeToolContext): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  const authToken =
    (context?.state?.authToken as string | undefined) ||
    (context?.state?.data?.authToken as string | undefined);
  const userId =
    (context?.state?.userId as string | undefined) ||
    (context?.state?.data?.userId as string | undefined);
  const internalKey = process.env.INTERNAL_SERVICE_KEY;

  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  if (userId) headers['X-User-Id'] = userId;
  if (internalKey) headers['X-Internal-Key'] = internalKey;

  return headers;
}

const setGlobalStateTool: NativeToolDefinition = {
  annotations: destroys(),
  description:
    'Write a value into a global-state namespace. Use to persist data that survives across runs (e.g. a counter, a learned preference, a cached lookup).',
  server: 'state',
  inputSchema: {
    type: 'object',
    properties: {
      namespace: {
        type: 'string',
        description: 'The namespace name (created on first write if absent).',
      },
      key: {
        type: 'string',
        description: 'The key within the namespace.',
      },
      value: {
        // Declaring every JSON type (rather than leaving it untyped) nudges the
        // model to emit a NATIVE value instead of a JSON string. The value is
        // any-typed against this tool's schema, so engine-side coercion does not
        // touch it — the webapp validates/coerces it against the namespace's
        // actual schema (see webapp validateNamespaceWriteValue).
        
        description:
          'The value to store. Accepts any JSON-serialisable value (string, number, boolean, object, array, null).',
      },
      description: {
        type: 'string',
        description:
          'Optional UI-facing description for this entry. Stored as metadata; does not affect retrieval.',
      },
      ttlSeconds: {
        type: 'integer',
        description:
          'Optional time-to-live in seconds. The value is automatically evicted after this many seconds.',
        minimum: 1,
      },
    },
    required: ['namespace', 'key', 'value'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<SetGlobalStateArgs>;
    const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : '';
    const key = typeof args.key === 'string' ? args.key.trim() : '';
    const value = args.value;
    const description = typeof args.description === 'string' ? args.description : undefined;
    const ttlSeconds =
      args.ttlSeconds !== undefined && Number.isFinite(Number(args.ttlSeconds))
        ? Math.max(1, Math.floor(Number(args.ttlSeconds)))
        : undefined;

    if (!namespace) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'namespace is required and must be a non-empty string',
              code: 'VALIDATION',
            }),
          },
        ],
        isError: true,
      };
    }

    if (!key) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'key is required and must be a non-empty string',
              code: 'VALIDATION',
            }),
          },
        ],
        isError: true,
      };
    }

    if (value === undefined) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'value is required (use null for an explicit null value)',
              code: 'VALIDATION',
            }),
          },
        ],
        isError: true,
      };
    }

    const baseUrl = getBaseUrl();
    const url =
      `${baseUrl}/api/v1/state/namespaces/${encodeURIComponent(namespace)}/values`;
    const headers = buildHeaders(context);

    try {
      let effectiveValue = value;
      if (containsSecretSetMark(value)) {
        const keyUrl = `${url}/${encodeURIComponent(key)}`;
        const existingRes = await fetch(keyUrl, { headers });
        if (!existingRes.ok && existingRes.status !== 404) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: `Failed to fetch existing state key (${existingRes.status}) to preserve secret fields`,
                  status: existingRes.status,
                  code: 'SECRET_PRESERVE_FAILED',
                }),
              },
            ],
            isError: true,
          };
        }
        const existingData = existingRes.ok
          ? ((await existingRes.json().catch(() => ({}))) as AnyObject)
          : null;
        const existingValue = existingData?.value;
        const existingSchema = existingData?.schema;

        if (isExactSecretMark(value)) {
          if (!existingRes.ok || existingValue === undefined) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error: 'Cannot write secret placeholder mark when no existing value is stored',
                    code: 'VALIDATION',
                  }),
                },
              ],
              isError: true,
            };
          }
          if (description === undefined && ttlSeconds === undefined) {
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
            };
          }
          effectiveValue = existingValue;
        } else {
          effectiveValue = preserveStoredSecrets(value, existingValue, {
            documentType: 'state',
            rootKey: key,
            schema: existingSchema,
          });
        }
      }

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ key, value: effectiveValue, description, ttlSeconds }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const errorBody = formatStateApiError(
          data,
          response.status,
          response.statusText,
          'Global state API',
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(errorBody),
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true }),
          },
        ],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ error: message }),
          },
        ],
        isError: true,
      };
    }
  },
};

export default setGlobalStateTool;
module.exports = setGlobalStateTool;
