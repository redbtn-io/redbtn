/**
 * Get Recent Runs — Native System Tool
 *
 * Reads the archived `runEvents` collection to expose recent run history as
 * a context source. Supports three query modes:
 *
 *   1. Graph mode  ({ graphId })  — runs of a specific graph (the original
 *      mode added in PR #3). Backed by the `{ graphId, userId, startedAt }`
 *      compound index on runEvents.
 *
 *   2. Stream mode ({ streamId }) — runs synthesised from stream parser
 *      output (Discord voice, Zoom, Meet, etc.). Each entry represents one
 *      assistant turn. Backed by the `{ streamId, userId, startedAt }`
 *      compound index on runEvents.
 *
 *   3. Activity mode ({}) — only runs executed by the caller, across resources.
 *
 * The `runEvents` collection is populated:
 *   - For graph runs: unconditionally by the BullMQ run-archiver (60-day TTL).
 *   - For stream turns: by the webapp's stream-turn-archiver, called from
 *     session-manager on each provider `turn_complete`.
 *
 * Use cases:
 *   - A graph reads its own (or a sibling graph's) prior outputs as
 *     context for a new run.
 *   - A graph reads recent assistant turns from a Discord-voice stream
 *     to follow up on what was said in the meeting.
 *   - Subagent graphs reading parent context.
 *
 * For graph and stream modes, the caller must be the resource owner, an explicit participant,
 * or the resource must be public/system. Mirrors `verifyGraphAccess` /
 * `verifyStreamAccess` on the webapp side. Rejects with isError when
 * forbidden.
 */

import { reads } from '../tool-annotations';
import mongoose from 'mongoose';
import type { Db } from 'mongodb';
import type { NativeToolDefinition, NativeMcpResult, NativeToolContext } from '../native-registry';
import { isSystemResource } from '../../system-resource';
import { redactSensitive } from '../../utils/redact-sensitive';
import { describeRescue } from '../../workspaces/rescue';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

interface GetRecentRunsArgs {
  graphId?: string;
  streamId?: string;
  limit?: number;
  includeOutput?: boolean;
  automationsOnly?: boolean;
  maxBytes?: number;
  status?: 'completed' | 'error' | 'interrupted' | 'running';
  since?: string;
  runId?: string;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024; // 64KB cap per run output to prevent worker OOM

// `interrupted` is the public-facing status for a non-terminal exit; the
// archiver writes `unknown` to the DB for that case. Translate here so
// callers don't need to know the implementation detail.
const STATUS_API_TO_DB: Record<string, string> = {
  completed: 'completed',
  error: 'error',
  interrupted: 'unknown',
  running: 'running',
};

/**
 * Pull the `output` payload off the `run_complete` event, if present.
 * Returns null when the run hasn't completed (still running, errored, or
 * stalled). Iterates in reverse since the terminal event is at the tail.
 */
function extractOutput(events: AnyObject[] | undefined): unknown {
  if (!events || events.length === 0) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'run_complete') {
      return ev?.data?.output ?? null;
    }
  }
  return null;
}

/**
 * Resolve the caller's role on a graph or stream using the same precedence
 * the webapp's `verifyResourceAccess` uses:
 *   1. participants[].userId === userId          → that role
 *   2. resource.userId === userId                → owner
 *   3. resource.isPublic === true                → viewer
 *   4. resource.isSystem === true || userId==='system' → viewer
 *   5. otherwise → null (forbidden)
 */
function resolveRole(resource: AnyObject, userId: string): 'owner' | 'member' | 'viewer' | null {
  const participants = resource?.participants as Array<{ userId: string; role: string; deletedAt?: unknown }> | undefined;
  if (Array.isArray(participants) && participants.length > 0) {
    const p = participants.find(x => x?.userId === userId && !x.deletedAt);
    if (p?.role === 'owner' || p?.role === 'member' || p?.role === 'viewer') {
      return p.role;
    }
  }
  if (resource?.userId && String(resource.userId) === userId) {
    return 'owner';
  }
  if (resource?.isPublic === true) {
    return 'viewer';
  }
  if (isSystemResource(resource)) {
    return 'viewer';
  }
  return null;
}

/**
 * Whose runs to list. The webapp's `runOwnerFilter` is the same rule: a caller
 * a public or system resource does not name sees only their own runs, the
 * people it names see each other's, and on a private resource they see all.
 */
function runOwnerFilter(resource: AnyObject, userId: string): AnyObject {
  const participants = Array.isArray(resource?.participants) ? resource.participants : [];
  const people = new Set<string>(
    [
      resource?.userId,
      ...participants.filter((p: AnyObject) => !p?.deletedAt).map((p: AnyObject) => p?.userId),
    ]
      .filter(Boolean)
      .map(String),
  );
  if (!people.has(userId)) return { userId };
  if (resource?.isPublic === true || isSystemResource(resource)) {
    return { userId: { $in: [...people] } };
  }
  return {};
}

function addOutput(base: AnyObject, rawOutput: unknown, maxOutputBytes: number) {
  if (rawOutput !== null && rawOutput !== undefined) {
    try {
      const strOutput = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput);
      if (strOutput && strOutput.length > maxOutputBytes) {
        base.output = `${strOutput.slice(0, maxOutputBytes)}… [clipped, ${strOutput.length} chars total, byte cap: ${maxOutputBytes}]`;
        base.outputTruncated = true;
      } else {
        base.output = rawOutput;
      }
    } catch {
      base.output = rawOutput;
    }
  } else {
    base.output = null;
  }
}

// The publisher puts the final graph state in output, with content and
// response aliases for the actual reply. Prefer those over state metadata.
function resultSummary(output: unknown, error: unknown): string | null {
  let result = output ?? error;
  if (result && typeof result === 'object') {
    const state = result as AnyObject;
    const response = state.response ?? state.data?.response;
    result = state.content || response?.content || response || state.text || state.summary
      || state.result || state.message || ('content' in state ? null : state);
  }
  if (result == null) return null;
  // Mask structured values first. Redact the serialized text too, since
  // masking a token in a property name can increase the length.
  const safe = redactSensitive(result);
  const text = typeof safe === 'string' ? safe : redactSensitive(JSON.stringify(safe));
  return text.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
}

async function resourceNames(db: Db, runs: AnyObject[], kind: 'graph' | 'automation') {
  const id = `${kind}Id`;
  const ids = new Set<string>();
  for (const run of runs) {
    if (!run[`${kind}Name`] && typeof run[id] === 'string' && run[id]) ids.add(run[id]);
  }
  if (!ids.size) return new Map<string, string>();
  const docs = await db.collection(`${kind}s`).find(
    { [id]: { $in: [...ids] } },
    { projection: { _id: 0, [id]: 1, name: 1 } },
  ).toArray();
  return new Map<string, string>(docs.map(doc => [doc[id], doc.name]));
}

async function recentActivity(
  db: Db, query: AnyObject, limit: number, includeOutput: boolean, maxOutputBytes: number,
) {
  // Recovery details belong in this owner-only view. Graph and stream
  // listings below can include runs belonging to other participants.
  // Bring back only the last terminal event, even for runs with long traces.
  // Consume the cursor incrementally so we don't retain a page of final states.
  const projection = {
    _id: 0, runId: 1, rescue: 1, waitedFor: 1, graphId: 1, graphName: 1, automationId: 1, automationName: 1,
    streamId: 1, trigger: 1, status: 1, startedAt: 1, completedAt: 1,
    terminal: {
      $arrayElemAt: [
        { $filter: {
          input: '$events',
          cond: { $in: ['$$this.type', ['run_complete', 'run_error', 'run_failed', 'run_interrupted']] },
        } },
        -1,
      ],
    },
  };
  // See ops/migrations/2026-12-30-recent-runs.js. Fail closed if the index is missing.
  const cursor = db.collection('runEvents')
    .find(query, { projection, hint: { userId: 1, startedAt: -1 } })
    .sort({ startedAt: -1 })
    .limit(limit);

  const runs: AnyObject[] = [];
  for await (const doc of cursor) {
    const duration = doc.completedAt != null && doc.startedAt != null
      ? new Date(doc.completedAt).getTime() - new Date(doc.startedAt).getTime()
      : null;
    const data = doc.terminal?.data;
    const output = data?.output ?? null;
    const run: AnyObject = {
      runId: doc.runId,
      ...(doc.rescue ? { rescue: doc.rescue, rescueMessage: doc.rescue.map(describeRescue).filter(Boolean).join('\n') } : {}),
      ...(doc.waitedFor ? { waitedFor: doc.waitedFor } : {}),
      graphId: doc.graphId ?? null,
      graphName: doc.graphName ?? null,
      automationId: doc.automationId ?? null,
      automationName: doc.automationName ?? null,
      streamId: doc.streamId ?? null,
      trigger: doc.trigger ?? null,
      status: doc.status,
      startedAt: doc.startedAt,
      durationMs: duration,
      summary: resultSummary(output, data?.error),
    };
    if (includeOutput) addOutput(run, redactSensitive(output), maxOutputBytes);
    runs.push(run);
  }

  // Resolve only names missing from this page, in at most two lookups.
  const [graphs, automations] = await Promise.all([
    resourceNames(db, runs, 'graph'),
    resourceNames(db, runs, 'automation'),
  ]);
  for (const run of runs) {
    run.graphName ??= graphs.get(run.graphId) ?? null;
    run.automationName ??= automations.get(run.automationId) ?? null;
  }
  return runs;
}

const getRecentRuns: NativeToolDefinition = {
  annotations: reads(),
  description:
    'Use this to answer questions about recent activity. Omit graphId and streamId for the latest runs by the caller across all graphs and streams, newest first, with result summaries. For the last three automation runs use { "automationsOnly": true, "limit": 3 }. Set includeOutput to true for final output state. Pass graphId for one graph or streamId for archived assistant turns.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      graphId: {
        type: 'string',
        description: 'Graph to query. Mutually exclusive with streamId.',
      },
      streamId: {
        type: 'string',
        description: 'Stream to query. Returns assistant turns archived from stream parser output. Mutually exclusive with graphId.',
      },
      limit: {
        type: 'number',
        description: `Maximum runs to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
        default: DEFAULT_LIMIT,
        maximum: MAX_LIMIT,
      },
      includeOutput: {
        type: 'boolean',
        description: 'Include final output in addition to summaries. Defaults to false for recent activity and true with graphId or streamId.',
      },
      automationsOnly: {
        type: 'boolean',
        description: 'Only include runs with an automation ID in caller-wide recent activity.',
      },
      status: {
        type: 'string',
        enum: ['completed', 'error', 'interrupted', 'running'],
        description: 'Filter by run status.',
      },
      since: {
        type: 'string',
        format: 'date-time',
        description: 'Only return runs started after this ISO timestamp.',
      },
      runId: {
        type: 'string',
        description: 'One of your own runs: how it ended, its rescue and the runs it waited for.',
      },
      maxBytes: {
        type: 'integer',
        description: 'Maximum bytes per run output before truncation (default 65536). Bounds memory to prevent worker OOM.',
      },
    },
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = rawArgs as GetRecentRunsArgs;
    const { graphId, streamId, status, since } = args;
    const requestedLimit =
      typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
        ? Math.min(Math.floor(args.limit), MAX_LIMIT)
        : DEFAULT_LIMIT;
    const maxOutputBytes =
      typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes) && args.maxBytes > 0
        ? Math.floor(args.maxBytes)
        : DEFAULT_MAX_OUTPUT_BYTES;

    const hasGraphId = typeof graphId === 'string' && graphId.length > 0;
    const hasStreamId = typeof streamId === 'string' && streamId.length > 0;

    const activity = !hasGraphId && !hasStreamId;
    const includeOutput = activity ? args.includeOutput === true : args.includeOutput !== false;

    if (activity && (graphId !== undefined || streamId !== undefined)) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ error: 'Exactly one of graphId or streamId is required' }),
        }],
        isError: true,
      };
    }
    if (hasGraphId && hasStreamId) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ error: 'graphId and streamId are mutually exclusive — provide only one' }),
        }],
        isError: true,
      };
    }

    if (status && !STATUS_API_TO_DB[status]) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: `Invalid status: must be one of ${Object.keys(STATUS_API_TO_DB).join(', ')}`,
            }),
          },
        ],
        isError: true,
      };
    }

    let sinceDate: Date | null = null;
    if (since) {
      const d = new Date(since);
      if (Number.isNaN(d.getTime())) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid `since`: must be an ISO date' }) }],
          isError: true,
        };
      }
      sinceDate = d;
    }

    // Resolve caller userId from graph state. Mirrors the convention used
    // by neuronExecutor / graphExecutor — `state.userId` first, fall back
    // to `state.data.userId` for callers that nest under data.
    const publisherUserId =
      typeof (context?.publisher as AnyObject | undefined)?.user === 'string'
        ? ((context?.publisher as AnyObject).user as string).trim()
        : '';
    const stateUserId =
      typeof context?.state?.userId === 'string' ? context.state.userId.trim() : '';
    const stateDataUserId =
      typeof context?.state?.data?.userId === 'string' ? context.state.data.userId.trim() : '';
    const callerUserId =
      publisherUserId || stateUserId || stateDataUserId || null;

    if (!callerUserId) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'No userId available in graph state — cannot perform access check',
            }),
          },
        ],
        isError: true,
      };
    }

    const startTime = Date.now();
    const publisher = context?.publisher || null;
    const nodeId = context?.nodeId || 'get_recent_runs';

    try {
      const db = mongoose.connection.db;
      if (!db) throw new Error('MongoDB connection not available');

      const filters: AnyObject = {};
      if (status) filters.status = STATUS_API_TO_DB[status];
      if (sinceDate) filters.startedAt = { $gt: sinceDate };

      if (activity) {
        // Sharing a graph never broadens the caller's personal history.
        const query: AnyObject = { ...filters, userId: callerUserId };
        if (typeof args.runId === 'string' && args.runId) query.runId = args.runId;
        const automationsOnly = args.automationsOnly === true;
        if (automationsOnly) query.automationId = { $type: 'string', $ne: '' };
        const limit = Math.max(1, requestedLimit); // MongoDB limit(0) is unbounded.
        const runs = await recentActivity(db, query, limit, includeOutput, maxOutputBytes);
        const body = {
          count: runs.length, limit, status: status ?? null, since: sinceDate?.toISOString() ?? null,
          includeOutput, automationsOnly, runs,
        };
        return { content: [{ type: 'text', text: JSON.stringify(redactSensitive(body)) }] };
      }

      const mode = hasGraphId ? 'graph' : 'stream';
      const targetId = hasGraphId ? graphId! : streamId!;

      // ── 1. Access check ──────────────────────────────────────────────
      // Look up the underlying resource (graph or stream) to verify the
      // caller is allowed to read its run history.
      const collectionName = mode === 'graph' ? 'graphs' : 'streams';
      const idField = mode === 'graph' ? 'graphId' : 'streamId';
      const resourceCol = db.collection(collectionName);
      const resource = await resourceCol.findOne({ [idField]: targetId });
      if (!resource) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ error: `${mode === 'graph' ? 'Graph' : 'Stream'} not found: ${targetId}` }),
          }],
          isError: true,
        };
      }

      const role = resolveRole(resource, callerUserId);
      if (!role) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Forbidden: caller does not have access to ${mode} ${targetId}`,
              }),
            },
          ],
          isError: true,
        };
      }

      // ── 2. Build query ───────────────────────────────────────────────
      // The compound indexes added to runEvents are:
      //   { graphId: 1, userId: 1, startedAt: -1 }   ← graph mode
      //   { streamId: 1, userId: 1, startedAt: -1 }  ← stream mode
      // Either index is hit naturally by filtering on the lead key here.
      const query = { ...runOwnerFilter(resource, callerUserId), [idField]: targetId, ...filters };

      // Project only what we need. Pull `events` only when output requested.
      const projection: AnyObject = {
        runId: 1,
        status: 1,
        startedAt: 1,
        completedAt: 1,
        conversationId: 1,
        automationId: 1,
        // Stream-mode entries also carry sessionId — surface it so the
        // caller can correlate turns to the originating session.
        sessionId: 1,
        trigger: 1,
      };
      if (includeOutput) {
        projection.events = 1;
      }

      // ── 3. Fetch ─────────────────────────────────────────────────────
      const runEventsCol = db.collection('runEvents');
      const docs = await runEventsCol
        .find(query, { projection })
        .sort({ startedAt: -1 })
        .limit(requestedLimit)
        .toArray();

      const runs = docs.map((d: AnyObject) => {
        const base: AnyObject = {
          runId: d.runId,
          status: d.status,
          startedAt: d.startedAt,
          completedAt: d.completedAt ?? null,
          conversationId: d.conversationId ?? null,
          automationId: d.automationId ?? null,
          sessionId: d.sessionId ?? null,
          trigger: d.trigger ?? null,
        };
        if (includeOutput) {
          const rawOutput = extractOutput(d.events as AnyObject[] | undefined);
          addOutput(base, rawOutput, maxOutputBytes);
        }
        return base;
      });

      const duration = Date.now() - startTime;
      console.log(
        `[get_recent_runs] ${mode}=${targetId} status=${status ?? 'any'} returned=${runs.length} duration=${duration}ms role=${role}`
      );

      if (publisher) {
        try {
          (publisher as AnyObject).publish({
            type: 'tool_output',
            nodeId,
            data: {
              chunk: `[get_recent_runs] ${runs.length} run(s) for ${mode} ${targetId} (${duration}ms)\n`,
              stream: 'stdout',
            },
          });
        } catch (_) { /* ignore */ }
      }

      const responseBody: AnyObject = {
        count: runs.length,
        limit: requestedLimit,
        status: status ?? null,
        since: sinceDate?.toISOString() ?? null,
        includeOutput,
        runs,
      };
      // Echo back whichever id the caller used + the resource name.
      if (mode === 'graph') {
        responseBody.graphId = targetId;
        responseBody.graphName = resource.name ?? null;
      } else {
        responseBody.streamId = targetId;
        responseBody.streamName = resource.name ?? null;
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(redactSensitive(responseBody)),
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const duration = Date.now() - startTime;
      console.error(`[get_recent_runs] Error: ${msg}`);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: false, error: msg, durationMs: duration }),
          },
        ],
        isError: true,
      };
    }
  },
};

export default getRecentRuns;
module.exports = getRecentRuns;
