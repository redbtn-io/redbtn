/**
 * What the engine remembers about background jobs: one Redis hash per
 * environment, `jobId → AsyncJobMetadata`, and one per run, `jobId →
 * environmentId`, both for 24 h. The truth about a job is on its machine
 * (see `_job-script.ts`); this only says where to look.
 *
 * Filename is prefixed with `_`: a helper, not a registrable native tool.
 */

import { channelKey } from '../../channel';

/** TTL on the job hashes. After 24h with no new job they expire. */
const JOBS_HASH_TTL_SECONDS = 24 * 60 * 60;

/** Per-environment Redis hash key holding `jobId → JSON metadata`. */
export function jobsHashKey(environmentId: string): string {
  return channelKey(`env:${environmentId}:jobs`);
}

/** Per-run Redis hash key holding `jobId → environmentId`: what ends with the run. */
export function runJobsKey(runId: string): string {
  return channelKey(`run:${runId}:jobs`);
}

/** JSON metadata stored in the per-environment Redis hash. */
export interface AsyncJobMetadata {
  jobId: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  startedAt: string;     // ISO 8601
  status: 'running' | 'exited' | 'killed';
  /** Missing when the answer to the start was lost: the job's own file on the machine has it. */
  pid?: number;
  /** Start time of `pid` as its machine words it. Jobs of an older version have none. */
  startTime?: string;
  /** Whose environment access started it. */
  userId?: string;
  /** Not ended when the run that started it is cancelled. */
  outliveRun?: boolean;
  /** Began as a `run_command` of a lane: ends with the agent's work. */
  fromCommand?: boolean;
  /** Exit code, once seen. */
  exitCode?: number | null;
  /** When the job was observed exiting. */
  exitedAt?: string;
}

/**
 * A record as it is saved. 0.0.358-alpha, live beside this version during a
 * rollout, sends `kill` with whatever `pid` it finds there, also for a job that
 * is over: 0 would be the connector's own group, and the number of an ended job
 * may be somebody else's by now. So `pid` is only there while the job runs.
 */
function toRecord(meta: AsyncJobMetadata): string {
  const pid = meta.pid && meta.pid > 1 ? meta.pid : undefined;
  return JSON.stringify(meta.status === 'running' ? { ...meta, pid } : { ...meta, pid: undefined, endedPid: pid });
}

export function fromRecord(json: string, jobId: string): AsyncJobMetadata {
  const { endedPid, ...meta } = JSON.parse(json) as AsyncJobMetadata & { endedPid?: number };
  return { ...meta, ...(endedPid ? { pid: endedPid } : {}), jobId };
}

/** Remember a new job; with `runId` it also ends when that run is cancelled. */
export async function saveNewJob(environmentId: string, meta: AsyncJobMetadata, runId?: string | null): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const redis: any = await getRedisClient();
  const pipeline = redis.pipeline();
  const put = (key: string, value: string) => {
    pipeline.hset(key, meta.jobId, value);
    pipeline.expire(key, JOBS_HASH_TTL_SECONDS);
  };
  put(jobsHashKey(environmentId), toRecord(meta));
  if (runId) put(runJobsKey(runId), environmentId);
  await pipeline.exec();
}

/** Best effort: the next look at the machine finds the same again. */
export async function updateJob(environmentId: string, meta: AsyncJobMetadata): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const redis: any = await getRedisClient();
    await redis.hset(jobsHashKey(environmentId), meta.jobId, toRecord(meta));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[jobs] Redis update failed for env=${environmentId} job=${meta.jobId}: ${msg}`);
  }
}

/**
 * The jobs that end with a run, with the environment each is in. `run()` passes
 * its own Redis: most runs have no job, and need no second connection.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadRunJobs(runId: string, redis?: any): Promise<Array<{ environmentId: string; meta: AsyncJobMetadata }>> {
  redis ??= await getRedisClient();
  const index = Object.entries(((await redis.hgetall(runJobsKey(runId))) ?? {}) as Record<string, string>);
  const jobs = await Promise.all(index.map(async ([jobId, environmentId]) => {
    const raw = await redis.hget(jobsHashKey(environmentId), jobId);
    try {
      return raw ? [{ environmentId, meta: fromRecord(raw, jobId) }] : [];
    } catch {
      return [];
    }
  }));
  return jobs.flat();
}

/** A run that continues a stopped one takes over the jobs that were left running for it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function adoptRunJobs(fromRunId: string, runId: string, redis?: any): Promise<void> {
  redis ??= await getRedisClient();
  const index = Object.entries(((await redis.hgetall(runJobsKey(fromRunId))) ?? {}) as Record<string, string>);
  if (!index.length) return;
  const pipeline = redis.pipeline();
  for (const [jobId, environmentId] of index) pipeline.hset(runJobsKey(runId), jobId, environmentId);
  pipeline.expire(runJobsKey(runId), JOBS_HASH_TTL_SECONDS);
  await pipeline.exec();
}

/** The run ended by itself: what it left running was left on purpose, and no later run takes it over. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function forgetRunJobs(runId: string, redis: any): Promise<void> {
  await redis.del(runJobsKey(runId));
}

// ---------------------------------------------------------------------------
// Redis client — module-level singleton shared by all process-pack tools.
// Created on first use; reused across calls. We do NOT use the run publisher's
// Redis (it's a private field) because jobs can outlive the run that started
// them.
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _redisClient: any = null;

/**
 * Get-or-create the shared Redis client. We import ioredis lazily so this
 * file can be loaded in environments where ioredis isn't installed (the tool
 * call would fail at this line, which is correct).
 */
export async function getRedisClient(): Promise<unknown> {
  if (_redisClient) return _redisClient;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Redis = require('ioredis');
  // ioredis exports either as `module.exports = Redis` or as `{ default: Redis }`
  // depending on the version. Support both.
  const RedisCtor = Redis.default || Redis;
  const url = process.env.REDIS_URL || 'redis://localhost:6379';
  _redisClient = new RedisCtor(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });
  // Surface errors but don't crash the worker — the next call will retry.
  _redisClient.on('error', (err: Error) => {
    console.warn(`[jobs] Redis client error: ${err.message}`);
  });
  return _redisClient;
}

/**
 * Test hook — replace the cached Redis client. Tests inject an in-memory
 * stand-in so the suite doesn't need a real Redis.
 */
export function __setRedisClientForTests(client: unknown): void {
  _redisClient = client;
}
