/**
 * Ending background jobs (`ssh_run_async`): for `ssh_kill`, and when the run
 * that started them is cancelled.
 *
 * `run()` registers `endRunJobs` once per run with `endJobsOnCancel`. Which jobs
 * belong to the run is kept on its control context and, for a run that another
 * worker takes up again after a restart, in Redis.
 *
 * A STEERED run is not cancelled: a new message replaces it, and the run that
 * continues the work still wants its build. Nor is one whose worker shuts down.
 * `cancel(…, { keepJobs: true })` leaves the jobs, and `adoptRunJobs` hands them
 * to the next run. A run that ended by itself has none to hand on (`forgetRunJobs`).
 *
 * A child run a lane waits for does lose its jobs when the lane's worker shuts
 * down. The lane keeps its own, but its cancel interrupts the child (`followChild`
 * in `waiting.ts`), and to the child that is an ordinary cancel. Leaving its jobs
 * would help nobody: the retried lane starts a new child, so no run ever takes
 * over the old child's jobs, and they would run on without an owner.
 *
 * @module lib/run/background-jobs
 */

import { environmentManager } from '../environments/EnvironmentManager';
import { loadAndResolveEnvironment } from '../environments/loadAndResolveEnvironment';
import type { IEnvironmentSession } from '../environments/IEnvironmentSession';
import { endCommand, isJobId, parseEnd, type JobEnd } from '../tools/native/_job-script';
import { loadRunJobs, updateJob, type AsyncJobMetadata } from '../tools/native/_job-store';
import type { Lane } from './lane';
import { runControlRegistry, waitAtMost, type RunControlContext } from './RunControlRegistry';

/** Time a job gets between TERM and KILL. */
export const JOB_KILL_AFTER_SECONDS = 5;

/** Covers TERM, KILL, both waits and a slow machine. */
const END_TIMEOUT_MS = 30_000;

export interface RunJob {
  environmentId: string;
  meta: AsyncJobMetadata;
}

/**
 * Signal jobs of one environment, look again, and write down what was seen.
 * Does not wait for a command that is running in the same session. Null when the
 * answer was cut short, so nothing is known.
 */
export async function endJobs(
  session: IEnvironmentSession,
  environmentId: string,
  jobs: AsyncJobMetadata[],
  signal = 'TERM',
  killAfterSeconds: number | null = JOB_KILL_AFTER_SECONDS,
): Promise<Map<string, JobEnd> | null> {
  const result = await session.exec(endCommand(jobs, signal, killAfterSeconds), {
    timeout: END_TIMEOUT_MS,
    alongside: true,
  });
  const ends = parseEnd(result.stdout);
  if (!ends || !jobs.every((job) => ends.has(job.jobId))) return null;
  await Promise.all(jobs.map((job) => {
    const end = ends.get(job.jobId)!;
    // Something is still there, or it is known to be over: the record is right as it is.
    if (end.isRunning || end.remaining.length > 0 || (!end.started && killAfterSeconds === null)) return undefined;
    if (job.status !== 'running' && job.exitCode === end.exitCode) return undefined;
    return updateJob(environmentId, {
      ...job,
      status: end.wasRunning || !end.started ? 'killed' : job.status === 'running' ? 'exited' : job.status,
      exitCode: end.exitCode ?? job.exitCode ?? null,
      exitedAt: job.exitedAt ?? new Date().toISOString(),
    });
  }));
  return ends;
}

/** End every job of a cancelled run, except those started to outlive it. */
export async function endRunJobs(run: RunControlContext, redis?: unknown): Promise<void> {
  if (!run.keepJobs) await endJobsOf(run, redis);
}

/**
 * The agent of a lane has finished, however: its commands end, those somebody still
 * waits for and those that became background jobs (`fromCommand`).
 * `released`: its workspace goes now, and what `ssh_run_async` started there ends
 * too, unless another run goes on with it. On a machine that stays, that was left
 * on purpose.
 */
export async function endLaneJobs(lane: Lane, run: RunControlContext | undefined, released: boolean): Promise<void> {
  await lane.endCommands();
  if (!run) return;
  const ends = (meta: AsyncJobMetadata) => !!meta.fromCommand || (released && !run.keepJobs);
  await waitAtMost(endJobsOf(run, run.runPublisher?.redis, ends), 45_000);
}

async function endJobsOf(run: RunControlContext, redis?: unknown, which: (meta: AsyncJobMetadata) => boolean = () => true): Promise<void> {
  const jobs = new Map<string, RunJob>(run.backgroundJobs);
  const userId = run.identity?.callerUserId ?? run.identity?.userId;
  const stored = await waitAtMost(loadRunJobs(run.runId, redis).catch((err: unknown) => {
    console.warn(`[jobs] Could not look up the jobs of run ${run.runId}:`, err instanceof Error ? err.message : err);
    return [];
  }), 5_000);
  for (const job of stored ?? []) {
    // The index can come from the run this one continues: only the same user's jobs.
    if (!jobs.has(job.meta.jobId) && isJobId(job.meta.jobId) && userId && job.meta.userId === userId) {
      jobs.set(job.meta.jobId, job);
    }
  }
  const byEnvironment = new Map<string, AsyncJobMetadata[]>();
  for (const { environmentId, meta } of jobs.values()) {
    // Whatever its record says: something of a job that is over may still run.
    if (meta.outliveRun || !which(meta)) continue;
    byEnvironment.set(environmentId, [...(byEnvironment.get(environmentId) ?? []), meta]);
  }
  await Promise.all([...byEnvironment].map(async ([environmentId, metas]) => {
    const what = `run=${run.runId} env=${environmentId}`;
    try {
      const { env, sshKey } = await loadAndResolveEnvironment(environmentId, metas[0].userId!);
      const session = await environmentManager.acquire(env, sshKey, metas[0].userId!);
      const ends = await endJobs(session, environmentId, metas);
      if (!ends) throw new Error('the answer was cut short');
      const left = [...ends].filter(([, end]) => end.remaining.length || end.leftAlone.length);
      console.log(`[jobs] ${what}: ended ${metas.length - left.length}/${metas.length} background job(s)`);
      for (const [jobId, end] of left) console.warn(`[jobs] ${what} job=${jobId} left behind:`, JSON.stringify(end));
    } catch (err: unknown) {
      console.warn(`[jobs] ${what}: could not end ${metas.length} background job(s):`, err instanceof Error ? err.message : err);
    }
  }));
}

/** Called once per run, by `run()`. */
export function endJobsOnCancel(run: RunControlContext, redis?: unknown): () => void {
  return runControlRegistry.registerOnCancel(run.runId, () => endRunJobs(run, redis));
}

/** True once the run was cancelled and its jobs are to end with it. Holds after the run is gone. */
export function endsWithRun(runId: string | null | undefined, run: RunControlContext | undefined): boolean {
  return !!runId && runControlRegistry.wasCancelled(runId) && !run?.keepJobs;
}
