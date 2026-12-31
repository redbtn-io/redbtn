/**
 * ssh_jobs — Native System Tool (Env Phase D — process pack)
 *
 * Enumerate the jobs known to a managed Environment. Reads the per-environment
 * Redis hash that `ssh_run_async` populates and `ssh_tail` / `ssh_kill` keep
 * in sync.
 *
 * # What this returns vs reality
 *
 * The hash is the engine's knowledge of jobs it has launched. It does NOT tell
 * you about processes started outside this tool (e.g. via plain `ssh_shell`) —
 * those are invisible to us by design. A job whose Redis entry expired (24h TTL)
 * is gone from the index.
 *
 * A job recorded as running may have ended since, and nobody writes that down
 * but us. So those, and only those, are looked at on the machine: one command
 * for all of them, next to whatever else runs there, and what it finds is
 * recorded. When the machine does not answer within 10 s the record is all we
 * have; the jobs then carry `verified: false`.
 *
 * We DO still validate the user's access to the environment via
 * `loadAndResolveEnvironment` because the per-environment job index could
 * theoretically expose execution metadata (commands, env vars) that the
 * caller shouldn't see.
 *
 * # Inputs / outputs
 *
 *   Input:  { environmentId }
 *   Output: { jobs: [{ jobId, command, startedAt, status, exitCode?,
 *                       isRunning, pid, exitedAt?, outliveRun?, verified? }] }
 *
 * Jobs are sorted by `startedAt` descending (newest first) — usually what an
 * agent wants when tail-listing.
 *
 * @module lib/tools/native/ssh-jobs
 */

import { reads } from '../tool-annotations';
import type {
  NativeToolDefinition,
  NativeMcpResult,
  NativeToolContext,
} from '../native-registry';
import { loadAndResolveEnvironment } from '../../environments/loadAndResolveEnvironment';
import { environmentManager } from '../../environments/EnvironmentManager';
import { waitAtMost } from '../../run/RunControlRegistry';
import { isJobId, parseStates, statesCommand, type JobState } from './_job-script';
import { jobsHashKey, getRedisClient, updateJob, type AsyncJobMetadata } from './_job-store';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/** How long the machine gets to say which jobs still run. */
const LOOK_TIMEOUT_MS = 10_000;

interface SshJobsArgs {
  environmentId?: string;
}

function validationError(message: string, code = 'VALIDATION'): NativeMcpResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ success: false, error: message, code }),
      },
    ],
    isError: true,
  };
}

function resolveUserId(context: NativeToolContext): string {
  const state = (context?.state ?? {}) as AnyObject;
  // Delegated caller identity first (run-as-caller): SSH session ownership
  // must follow the identity whose environment/credentials opened it.
  return String(state.callerUserId || state?.data?.callerUserId || state.userId || state?.data?.userId || '');
}

const sshJobs: NativeToolDefinition = {
  annotations: reads(),
  description:
    'List all jobs the engine knows about for a managed Environment. Jobs recorded as running are checked on the machine; `verified: false` means it did not answer and the last known status is shown. Use ssh_tail for output. Jobs older than 24h with no activity are auto-pruned.',
  server: 'system',

  inputSchema: {
    type: 'object',
    properties: {
      environmentId: {
        type: 'string',
        description: 'ID of the managed Environment whose jobs to list.',
      },
    },
    required: ['environmentId'],
  },

  handler: async (rawArgs: AnyObject, context: NativeToolContext): Promise<NativeMcpResult> => {
    const args = (rawArgs ?? {}) as SshJobsArgs;

    if (!args.environmentId || typeof args.environmentId !== 'string') {
      return validationError('environmentId is required and must be a string');
    }

    const userId = resolveUserId(context);
    if (!userId) {
      return validationError(
        'ssh_jobs requires a userId in graph state — got empty.',
        'MISSING_USER',
      );
    }

    const { environmentId } = args;

    // ── Access check ────────────────────────────────────────────────────────
    // Also when nothing has to be looked at: the caller must be allowed to see
    // this env's jobs. The owner-or-public policy in loadAndResolveEnvironment is
    // the right gate.
    let envDoc, sshKey;
    try {
      const resolved = await loadAndResolveEnvironment(environmentId, userId);
      envDoc = resolved.env;
      sshKey = resolved.sshKey;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string })?.code || 'ENV_RESOLVE_FAILED';
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ success: false, error: msg, code, environmentId }),
        }],
        isError: true,
      };
    }

    // ── HGETALL the per-env hash ────────────────────────────────────────────
    let raw: Record<string, string> = {};
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const redis: any = await getRedisClient();
      raw = (await redis.hgetall(jobsHashKey(environmentId))) ?? {};
    } catch (redisErr: unknown) {
      const msg = redisErr instanceof Error ? redisErr.message : String(redisErr);
      console.warn(`[ssh_jobs] Redis HGETALL failed for env=${environmentId}: ${msg}`);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: `Failed to read jobs hash: ${msg}`,
            code: 'REDIS_FAILED',
            environmentId,
          }),
        }],
        isError: true,
      };
    }

    const metas: AsyncJobMetadata[] = [];
    for (const [jobId, json] of Object.entries(raw)) {
      try {
        metas.push({ ...(JSON.parse(json) as AsyncJobMetadata), jobId });
      } catch (parseErr: unknown) {
        // A malformed entry shouldn't block the rest of the listing. Log it
        // and move on — Redis hash entries can occasionally get scrambled if
        // someone manually edits them.
        const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        console.warn(`[ssh_jobs] Skipping malformed entry for env=${environmentId} jobId=${jobId}: ${msg}`);
      }
    }

    // ── Which of them still run ─────────────────────────────────────────────
    const running = metas.filter((meta) => meta.status === 'running' && isJobId(meta.jobId));
    let states: Map<string, JobState> | null = null;
    if (running.length > 0) {
      const look = async (): Promise<Map<string, JobState> | null> => {
        const session = await environmentManager.acquire(envDoc, sshKey, userId);
        const result = await session.exec(statesCommand(running), { timeout: LOOK_TIMEOUT_MS, alongside: true });
        return parseStates(result.stdout);
      };
      states = (await waitAtMost(look().catch((err: unknown) => {
        console.warn(`[ssh_jobs] Could not look at the jobs of env=${environmentId}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }), LOOK_TIMEOUT_MS)) ?? null;
    }

    const jobs: Array<{
      jobId: string;
      command: string;
      cwd?: string;
      startedAt: string;
      status: 'running' | 'exited' | 'killed';
      exitCode?: number | null;
      isRunning: boolean;
      pid: number;
      exitedAt?: string;
      outliveRun?: boolean;
      verified?: boolean;
    }> = [];

    for (let meta of metas) {
      const state = states?.get(meta.jobId);
      if (state && !state.isRunning) {
        meta = { ...meta, status: 'exited', exitCode: state.exitCode, exitedAt: new Date().toISOString() };
        await updateJob(environmentId, meta);
      }
      const isRunning = meta.status === 'running';
      jobs.push({
        jobId: meta.jobId,
        command: meta.command,
        cwd: meta.cwd,
        startedAt: meta.startedAt,
        status: meta.status,
        ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
        isRunning,
        pid: meta.pid,
        ...(meta.exitedAt ? { exitedAt: meta.exitedAt } : {}),
        ...(meta.outliveRun ? { outliveRun: true } : {}),
        ...(isRunning && !state ? { verified: false } : {}),
      });
    }

    // Sort newest-first by startedAt. Defensive against missing/invalid dates.
    jobs.sort((a, b) => {
      const ta = Date.parse(a.startedAt) || 0;
      const tb = Date.parse(b.startedAt) || 0;
      return tb - ta;
    });

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          environmentId,
          count: jobs.length,
          jobs,
        }),
      }],
    };
  },
};

export default sshJobs;
// See ssh-run-async.ts footer for the CJS-shim explanation.
