import type { Redis } from 'ioredis';
import type { RunOptions } from '../../functions/run';
import { createRunIdentity } from './identity';
import { initializeRunState, RunStateConflictError, type RunOwner } from './run-state';
import { publishRunError } from './run-publisher';
import { isNewJob } from './input-data';
import { enrichInput } from './enrich-input';
import type { TriggeredRun } from './trigger-types';

export type RunJob = TriggeredRun & RunOwner & Pick<RunOptions,
  'secretsIdentity' | 'messageId' | 'threadId' | 'automationRunId' | 'resumeFromRunId'> & {
    runId: string;
    graphId: string;
    graphName?: string;
  };

/** Web app or scheduler. Reserve before enqueueing the returned payload. */
export async function prepareRunJob(redis: Redis, job: Omit<RunJob, 'input'> & {
  runtimeInput: Record<string, unknown>;
}): Promise<RunJob> {
  const { userId, connectionIdentityUserId } = createRunIdentity(job);
  const input = { ...job.storedInput, ...job.runtimeInput };
  if (job.storedInput?._modelDrivenArgs === true) input._modelDrivenArgs = true;
  const payload = { ...job, userId, connectionIdentityUserId, input };
  const result = await initializeRunState(redis, { ...payload, graphName: job.graphName ?? job.graphId });
  if (result.status === 'conflict') throw new RunStateConflictError();
  return payload;
}

/** Worker. Return only the engine options and enriched input, never pass a job as RunOptions. */
export async function prepareWorkerRun(redis: Redis, job: RunJob) {
  try {
    const { runId, graphId, userId, connectionIdentityUserId, connectionOrgId, secretsIdentity,
      secretsOrgId, orgStamp, runsAsIdentityId, conversationId, threadId, messageId, automationRunId,
      resumeFromRunId, authorizedAttachmentIds, stream } = job;
    const strict = isNewJob(job);
    if (!runId || !userId || (strict && (!graphId || !job.trigger?.type))) {
      throw new Error('This job is missing its run, owner, graph or trigger. Please recreate the job and try again.');
    }
    const options: RunOptions = { runId, graphId, userId, connectionIdentityUserId, connectionOrgId, secretsIdentity,
      secretsOrgId, orgStamp, runsAsIdentityId, conversationId, threadId, messageId, automationRunId,
      resumeFromRunId, authorizedAttachmentIds: strict ? authorizedAttachmentIds ?? [] : undefined, stream };
    createRunIdentity(options);
    const enriched = await enrichInput({ ...job, secretsIdentityUserId: connectionIdentityUserId });
    options.graphId = enriched.graphId || graphId;
    return { input: enriched.input, options, timeoutMs: job.timeoutMs ?? enriched.timeoutMs };
  } catch (err) {
    if (job.runId) await publishRunError(redis, job.runId,
      err instanceof Error ? err.message : 'The job could not be prepared. Please check its settings.',
      { ...job, requireFullOwner: true });
    throw err;
  }
}
