/**
 * Get Run — Native Run Tool
 *
 * Fetches the full state of a single run via the webapp API
 * (`GET /api/v1/runs/:runId`).
 *
 * Spec: TOOL-HANDOFF.md §4.11
 *   - inputs: runId
 *   - output: full RunState
 *
 * The webapp route returns either the live state from Redis (1 hour TTL) or
 * — implicitly via the engine's `getRunState` — a cached snapshot. Once a run
 * is older than the Redis TTL the route returns 404; for older history use
 * `get_recent_runs` which reads the long-term `runEvents` archive.
 *
 * Access is enforced server-side: the route compares `state.userId` with the
 * authenticated caller and returns 403 on mismatch. Forbidden / not-found
 * surface as `isError: true` here.
 *
 * Use this to:
 *   - poll for terminal status when an agent has previously called
 *     `trigger_automation` or `invoke_graph` with `wait: false`
 *   - inspect a recently-completed run's status, output, and graph progress
 *   - drive a UI bubble that re-attaches to an in-flight run after a refresh
 */

import { reads } from '../tool-annotations';
import type {
  NativeToolDefinition,
  NativeToolContext,
  NativeMcpResult,
} from '../native-registry';
import { redactSensitive } from '../../utils/redact-sensitive';
import {
  FULL_PARAM_SCHEMA,
  previewValue,
  shortError,
  shortText,
  wantFullResponse,
} from './_compact-api';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface GetRunArgs {
  runId?: string;
  full?: boolean;
}

const RUN_SCALAR_KEYS = new Set([
  'runId',
  'generationId',
  'graphId',
  'status',
  'startedAt',
  'completedAt',
  'updatedAt',
  'lastProgressAt',
  'durationMs',
  'currentNode',
  'currentNodeId',
  'conversationId',
]);

function compactRunState(redacted: AnyObject): { run: AnyObject; omittedFields: string[] } {
  const out: AnyObject = {};
  const omittedFields: string[] = [];

  for (const key of RUN_SCALAR_KEYS) {
    if (redacted[key] !== undefined && redacted[key] !== null && redacted[key] !== '') {
      out[key] = redacted[key];
    }
  }
  if (redacted.error !== undefined && redacted.error !== null) {
    out.error = shortError(redacted.error, 500);
  }
  if (redacted.graph && typeof redacted.graph === 'object') {
    const g = redacted.graph as AnyObject;
    const path = Array.isArray(g.executionPath) ? g.executionPath : [];
    out.graph = {
      ...(g.currentNode !== undefined ? { currentNode: g.currentNode } : {}),
      ...(path.length > 0 ? { executionPath: path.slice(-10), totalNodesExecuted: path.length } : {}),
    };
    if (Object.keys(g).some((k) => k !== 'currentNode' && k !== 'executionPath')) {
      omittedFields.push('graph');
    }
  }
  if (redacted.output !== undefined && redacted.output !== null) {
    if (typeof redacted.output === 'object' && !Array.isArray(redacted.output)) {
      const o = redacted.output as AnyObject;
      const summary: AnyObject = {};
      if (typeof o.content === 'string') {
        const p = previewValue(o.content, 600);
        summary.content = p.value;
        if (p.truncated) omittedFields.push('output.content');
      }
      if (o.data !== undefined) {
        const p = previewValue(o.data, 400);
        if (!p.truncated) {
          summary.data = p.value;
        } else if (typeof o.data === 'object' && o.data !== null && !Array.isArray(o.data)) {
          summary.dataKeys = Object.keys(o.data);
          omittedFields.push('output.data');
        } else {
          summary.dataPreview = p.value;
          omittedFields.push('output.data');
        }
      }
      if (Object.keys(summary).length > 0) {
        out.output = summary;
      } else {
        const p = previewValue(o, 600);
        out.output = p.value;
        if (p.truncated) omittedFields.push('output');
      }
    } else {
      const p = previewValue(redacted.output, 600);
      out.output = p.value;
      if (p.truncated) omittedFields.push('output');
    }
  }
  if (Array.isArray(redacted.tools)) {
    out.toolCallCount = redacted.tools.length;
    if (redacted.tools.length > 0) {
      out.recentTools = redacted.tools.slice(-5).map((t: AnyObject) => ({
        name: t?.toolName ?? t?.name,
        ...(t?.status ? { status: t.status } : {}),
        ...(t?.error ? { error: shortError(t.error, 120) } : {}),
      }));
      omittedFields.push('tools');
    }
  }
  if (redacted.input !== undefined && redacted.input !== null) {
    const p = previewValue(redacted.input, 200);
    if (!p.truncated) {
      out.input = p.value;
    } else if (typeof redacted.input === 'object' && !Array.isArray(redacted.input)) {
      out.inputKeys = Object.keys(redacted.input);
      omittedFields.push('input');
    } else {
      out.inputPreview = shortText(String(redacted.input), 200);
      omittedFields.push('input');
    }
  }

  const handled = new Set([...RUN_SCALAR_KEYS, 'error', 'graph', 'output', 'tools', 'input']);
  for (const [k, v] of Object.entries(redacted)) {
    if (handled.has(k) || v === undefined || v === null) continue;
    omittedFields.push(k);
  }

  return { run: out, omittedFields };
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

const getRunTool: NativeToolDefinition = {
  annotations: reads(),
  description:
    'Fetch the full live state of a single run by id (status, output, current node, graph progress, errors). Use to poll for terminal status after triggering a run with wait:false, or to inspect recent run details. Returns 404 once the run state expires from Redis (1 hour after completion); use get_recent_runs for older archived runs.',
  server: 'system',
  inputSchema: {
    type: 'object',
    properties: {
      runId: {
        type: 'string',
        description: 'The runId of the run to fetch.',
      },
      full: FULL_PARAM_SCHEMA,
    },
    required: ['runId'],
  },

  async handler(rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> {
    const args = rawArgs as Partial<GetRunArgs>;
    const runId = typeof args.runId === 'string' ? args.runId.trim() : '';

    if (!runId) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'runId is required and must be a non-empty string',
              code: 'VALIDATION',
            }),
          },
        ],
        isError: true,
      };
    }

    const baseUrl = getBaseUrl();
    const url = `${baseUrl}/api/v1/runs/${encodeURIComponent(runId)}`;

    try {
      const response = await fetch(url, { headers: buildHeaders(context) });

      if (!response.ok) {
        let errBody = '';
        try {
          errBody = await response.text();
        } catch {
          /* ignore */
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error:
                  `Run API ${response.status} ${response.statusText}` +
                  (errBody ? `: ${errBody.slice(0, 200)}` : ''),
                status: response.status,
                runId,
              }),
            },
          ],
          isError: true,
        };
      }

      // The webapp route returns the RunState document directly (no wrapper).
      // Surface it as `{ run: <state> }` so callers can pattern-match the
      // outer shape across all the runs-pack tools.
      const run = (await response.json()) as AnyObject;
      const redacted = redactSensitive(run) as AnyObject;

      if (wantFullResponse(args, context)) {
        return {
          content: [
            { type: 'text', text: JSON.stringify({ run: redacted }) },
          ],
        };
      }

      const { run: compact, omittedFields } = compactRunState(redacted);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              run: compact,
              ...(omittedFields.length > 0 ? { omittedFields } : {}),
              note: 'Compact view; pass full: true for full run state.',
            }),
          },
        ],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [
          { type: 'text', text: JSON.stringify({ error: message, runId }) },
        ],
        isError: true,
      };
    }
  },
};

export default getRunTool;
module.exports = getRunTool;
