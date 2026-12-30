/**
 * get_workspace_task — compact status of a run started by `workspace_task`.
 *
 *   queued       accepted, the worker has not made progress yet
 *   working      the worker is making progress
 *   shipped      finished and opened a pull request (prUrl)
 *   completed    finished without shipping
 *   failed       the run ended in an error
 *   interrupted  the run was interrupted, or made no progress for 15 minutes
 *                (none since it started, or since its last heartbeat) —
 *                workspace_task children are in-process runs, so a
 *                worker redeploy kills them and nothing requeues them: start
 *                the task again if it still needs doing
 *   unknown      no record of the run is left (run state expired, no archive)
 *
 * Gated `workspace:read` on the task's workspace (DATA_TOOL_RULES). Only runs
 * of the `workspace-task` graph that belong to the run's user are visible;
 * anything else reads as not found.
 */
import { reads } from '../tool-annotations';
import type { NativeToolDefinition, NativeToolContext, NativeMcpResult } from '../native-registry';
import { toolOk, toolError, resolveRunUserId, resolveWorkspaceDb } from './workspace-common';
import { WORKSPACE_TASK_GRAPH_ID, readWorkspaceTaskState } from '../../workspaces/workspace-task-contract';
import { runPullRequests } from '../../workspaces/workspace-pull-requests';
import { isRunProgressStale } from '../../run/progress-heartbeat';

type AnyObject = Record<string, any>;

/** A worker that has not advanced its heartbeat for this long is reported interrupted. */
export const WORKSPACE_TASK_STALE_MS = 15 * 60 * 1000;
const SUMMARY_CHARS = 2000;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** ISO string of a date-ish value (Date, epoch ms, ISO string), or undefined. */
function isoOf(v: unknown): string | undefined {
  if (!(v instanceof Date) && typeof v !== 'string' && typeof v !== 'number') return undefined;
  const d = new Date(v as string | number | Date);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

function prsFromTools(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const urls: string[] = [];
  for (const t of tools) {
    if (t?.toolName !== 'workspace_ship' && t?.name !== 'workspace_ship') continue;
    const raw = t.result ?? t.output;
    const text =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw?.content)
          ? raw.content.map((c: AnyObject) => (typeof c?.text === 'string' ? c.text : '')).join('')
          : JSON.stringify(raw ?? '');
    const m = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/.exec(text);
    if (m) urls.push(m[0]);
  }
  return urls;
}

const tool: NativeToolDefinition = {
  annotations: reads(),
  description:
    'Status of a worker run started by workspace_task: queued | working | shipped | completed | failed | interrupted | ' +
    'unknown, with prUrl when it shipped and prUrls for multi-repository tasks and a short summary of what it reported. "interrupted" means the worker stopped ' +
    '(e.g. a platform redeploy) and will not resume — start the task again with workspace_task if it still needs doing.',
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', description: 'The runId workspace_task returned.' },
    },
    required: ['runId'],
  },
  handler: async (args: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const runId = str(args?.runId);
    if (!/^run_[A-Za-z0-9_-]{4,80}$/.test(runId)) return toolError('runId is not a run id');
    const state: AnyObject = context?.state || {};
    const owner: string = (typeof state.userId === 'string' && state.userId) || str(state.data?.userId);
    if (!owner) return toolError('the run has no userId', 'NO_USER');

    const caller = resolveRunUserId(context);
    const rs = await readWorkspaceTaskState(context, runId);
    if (rs) {
      if (rs.graphId !== WORKSPACE_TASK_GRAPH_ID || rs.userId !== owner) {
        return toolError(`workspace task ${runId} not found`, 'NOT_FOUND');
      }
      const workspaceId = str(rs.input?.workspaceId) || null;
      const reported = rs.output?.data?.prUrls;
      const tools = prsFromTools(rs.tools);
      const { prUrls, prUrl, multiple, visible } = await runPullRequests(
        workspaceId ? resolveWorkspaceDb(context) : null, runId, workspaceId,
        [...(Array.isArray(reported) ? reported.filter(url => typeof url === 'string') : []), ...tools],
        rs.input?.repos?.length > 1, caller,
      );
      if (!visible) return toolError(`workspace task ${runId} not found`, 'NOT_FOUND');
      const content = typeof rs.output?.content === 'string' ? rs.output.content : '';
      let status: string;
      switch (rs.status) {
        case 'completed':
          status = prUrl ? 'shipped' : 'completed';
          break;
        case 'error':
        case 'failed':
          status = 'failed';
          break;
        case 'interrupted':
          status = 'interrupted';
          break;
        default: {
          // Liveness is the progress heartbeat, else the start time: a run that
          // has done nothing for the stale window (killed before its first
          // heartbeat, or since its last one) will not resume.
          const started = Array.isArray(rs.graph?.executionPath) && rs.graph.executionPath.length > 0;
          const since = isoOf(rs.lastProgressAt) ?? isoOf(rs.startedAt);
          const stale = since ? isRunProgressStale(since, { staleAfterMs: WORKSPACE_TASK_STALE_MS }) : false;
          status = stale ? 'interrupted' : !rs.lastProgressAt && !started ? 'queued' : 'working';
        }
      }
      return toolOk({
        runId,
        workspaceId,
        status,
        ...(multiple ? { prUrls } : {}),
        ...(prUrl ? { prUrl } : {}),
        summary: content ? content.slice(-SUMMARY_CHARS) : null,
        ...(rs.error ? { error: String(rs.error).slice(0, 500) } : {}),
        startedAt: isoOf(rs.startedAt) ?? null,
        completedAt: isoOf(rs.completedAt) ?? null,
        lastProgressAt: isoOf(rs.lastProgressAt) ?? null,
      });
    }

    // Run state expires an hour after the run ends: fall back to the archive.
    const db = resolveWorkspaceDb(context);
    if (!db) return toolOk({ runId, status: 'unknown' });
    try {
      const doc = await (db as any)
        .collection('runEvents')
        .findOne({ runId }, { projection: { runId: 1, graphId: 1, userId: 1, status: 1, startedAt: 1, completedAt: 1 } });
      if (!doc) return toolOk({ runId, status: 'unknown' });
      if (doc.graphId !== WORKSPACE_TASK_GRAPH_ID || doc.userId !== owner) {
        return toolError(`workspace task ${runId} not found`, 'NOT_FOUND');
      }
      const { prUrls, prUrl, multiple, visible } = await runPullRequests(db, runId, null, [], false, caller);
      if (!visible && caller !== owner) return toolError(`workspace task ${runId} not found`, 'NOT_FOUND');
      const status =
        doc.status === 'completed' ? (prUrl ? 'shipped' : 'completed')
          : doc.status === 'error' || doc.status === 'failed' ? 'failed'
            : 'interrupted';
      return toolOk({
        runId,
        status,
        ...(multiple ? { prUrls } : {}),
        ...(prUrl ? { prUrl } : {}),
        startedAt: isoOf(doc.startedAt) ?? null,
        completedAt: isoOf(doc.completedAt) ?? null,
      });
    } catch (err: unknown) {
      return toolError(`get_workspace_task failed: ${err instanceof Error ? err.message : String(err)}`, 'FAILED');
    }
  },
};

export default tool;
module.exports = tool;
