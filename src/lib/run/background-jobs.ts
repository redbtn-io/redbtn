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
import { endCommand, isJobId, parseEnd, type JobAddress, type JobEnd } from '../tools/native/_job-script';
import { fromRecord, getRedisClient, jobsHashKey, loadRunJobs, runJobsKey, updateJob, type AsyncJobMetadata } from '../tools/native/_job-store';
import { laneFor, type Lane } from './lane';
import { again, runControlRegistry, waitAtMost, type RunControlContext } from './RunControlRegistry';

/** Time a job gets between TERM and KILL. */
export const JOB_KILL_AFTER_SECONDS = 5;

/** Covers TERM, KILL, both waits and a slow machine. */
const END_TIMEOUT_MS = 30_000;
/** For so long an end is sent again whose answer was lost. It may well arrive twice. */
const END_AGAIN_MS = 20_000;

export interface RunJob {
  environmentId: string;
  meta: AsyncJobMetadata;
}

/** A job by its id: its record, or what the run that has it still knows when there is none (Redis was away). */
export async function findJob(environmentId: string, jobId: string, runId?: string | null): Promise<AsyncJobMetadata | null> {
  if (!isJobId(jobId)) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const redis: any = await getRedisClient();
    const raw = await redis.hget(jobsHashKey(environmentId), jobId);
    if (raw) return fromRecord(raw, jobId);
  } catch (err: unknown) {
    console.warn(`[jobs] Redis lookup failed for env=${environmentId} job=${jobId}: ${err instanceof Error ? err.message : err}`);
  }
  const known = runControlRegistry.get(runId ?? undefined)?.backgroundJobs?.get(jobId);
  return known?.environmentId === environmentId ? known.meta : null;
}

/** The run started the job, or continues the run that did. Looking at a job or waiting for it changes nothing here. */
export async function isJobOf(runId: string | null | undefined, jobId: string): Promise<boolean> {
  if (!runId) return false;
  if (runControlRegistry.get(runId)?.backgroundJobs?.has(jobId)) return true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const redis: any = await getRedisClient();
    return !!(await redis.hget(runJobsKey(runId), jobId));
  } catch {
    return false;
  }
}

/** Null when the answer was cut short, so nothing is known. */
async function askToEnd(session: Pick<IEnvironmentSession, 'exec'>, jobs: JobAddress[], signal: string, killAfterSeconds: number | null, everything: boolean) {
  const result = await session.exec(endCommand(jobs, signal, killAfterSeconds, everything), { timeout: END_TIMEOUT_MS, alongside: true });
  const ends = parseEnd(result.stdout);
  return ends && jobs.every((job) => ends.has(job.jobId)) ? ends : null;
}

/**
 * End a command that runs, at once. `everything`: it is in the lane's own container
 * (`inOwnContainer`), so independent processes of it end too. Throws when the machine
 * has not said that what is to end is gone.
 */
export function endAtOnce(session: Pick<IEnvironmentSession, 'exec'>, job: JobAddress, everything: boolean): Promise<JobEnd> {
  return again(async () => {
    const end = (await askToEnd(session, [job], 'KILL', 0, everything))?.get(job.jobId);
    if (!end || end.isRunning || end.remaining.length) throw new Error(`The machine has not confirmed the end of ${job.jobId}`);
    return end;
  }, END_AGAIN_MS);
}

/**
 * Signal jobs of one environment, look again, and write down what was seen. What that
 * ends, also with `everything`, is said in `_job-script.ts`. Does not wait for a
 * command that is running in the same session. Null when the answer was cut short, so
 * nothing is known.
 */
export async function endJobs(
  session: IEnvironmentSession,
  environmentId: string,
  jobs: AsyncJobMetadata[],
  everything: boolean,
  signal = 'TERM',
  killAfterSeconds: number | null = JOB_KILL_AFTER_SECONDS,
): Promise<Map<string, JobEnd> | null> {
  const ends = await askToEnd(session, jobs, signal, killAfterSeconds, everything);
  if (!ends) return null;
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
  if (!run.keepJobs) await endJobsOf(run, laneFor(run.runId)?.containers, redis);
}

/**
 * The agent of a lane has finished, however: its commands end, those somebody still
 * waits for and those that became background jobs (`fromCommand`). One that is over by
 * then keeps the servers it left, like any other command.
 * `released`: its workspace goes now, and what `ssh_run_async` started there ends
 * too, unless another run goes on with it. On a machine that stays, that was left
 * on purpose.
 */
export async function endLaneJobs(lane: Lane, run: RunControlContext | undefined, released: boolean): Promise<void> {
  await lane.endCommands();
  if (!run) return;
  const ends = (meta: AsyncJobMetadata) => !!meta.fromCommand || (released && !run.keepJobs);
  await waitAtMost(endJobsOf(run, lane.containers, run.runPublisher?.redis, ends), 45_000);
}

/** `own`: the containers of its lane, which may be closed already. */
async function endJobsOf(
  run: RunControlContext, own?: ReadonlySet<string>, redis?: unknown, which: (meta: AsyncJobMetadata) => boolean = () => true,
): Promise<void> {
  const jobs = new Map<string, RunJob>(run.backgroundJobs);
  const containers = new Set(own); // now: a release takes them away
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
    // Whatever its record says: only the machine knows whether a job is over.
    if (meta.outliveRun || !which(meta)) continue;
    byEnvironment.set(environmentId, [...(byEnvironment.get(environmentId) ?? []), meta]);
  }
  await Promise.all([...byEnvironment].map(async ([environmentId, metas]) => {
    const what = `run=${run.runId} env=${environmentId}`;
    try {
      const { env, sshKey } = await loadAndResolveEnvironment(environmentId, metas[0].userId!);
      const session = await environmentManager.acquire(env, sshKey, metas[0].userId!);
      const ends = await again(async () => {
        const answer = await endJobs(session, environmentId, metas, containers.has(environmentId));
        if (!answer) throw new Error('the answer was cut short');
        return answer;
      }, END_AGAIN_MS);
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
