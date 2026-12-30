import type { Redis } from 'ioredis';
import type { RunOptions } from '../../functions/run';
import { checkLoanRequest, withoutUse } from './loan-request';
import { createRunIdentity } from './identity';
import { initializeRunState, RunStateConflictError, type RunOwner } from './run-state';
import { publishRunError } from './run-publisher';
import { enrichInput } from './enrich-input';
import type { TriggeredRun } from './trigger-types';

export type RunJob = TriggeredRun & RunOwner & Pick<RunOptions,
  'use' | 'secretsIdentity' | 'messageId' | 'threadId' | 'automationRunId' | 'resumeFromRunId'> & {
    runId: string;
    graphId: string;
    graphName?: string;
  };

/** Web app or scheduler. Reserve before enqueueing the returned payload. */
export async function prepareRunJob(redis: Redis, job: Omit<RunJob, 'input'> & {
  runtimeInput: Record<string, unknown>;
}): Promise<RunJob> {
  const { userId, connectionIdentityUserId } = createRunIdentity(job);
  checkLoanRequest(job, job.runtimeInput);
  job = { ...job, runtimeInput: withoutUse(job.runtimeInput),
    ...(job.storedInput && { storedInput: withoutUse(job.storedInput) }),
    ...(job.use && { use: [...job.use] }) };
  const input = { ...job.storedInput, ...job.runtimeInput };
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
    if (!runId || !userId || !graphId || !job.trigger?.type) {
      throw new Error('This job is missing its run, owner, graph or trigger. Please recreate the job and try again.');
    }
    checkLoanRequest(job, job.runtimeInput ?? job.input ?? {});
    const options: RunOptions = { ...(job.use && { use: [...job.use] }), runId, graphId, userId, connectionIdentityUserId, connectionOrgId, secretsIdentity,
      secretsOrgId, orgStamp, runsAsIdentityId, conversationId, threadId, messageId, automationRunId,
      resumeFromRunId, authorizedAttachmentIds, stream };
    createRunIdentity(options);
    const enriched = await enrichInput({ ...job, secretsIdentityUserId: connectionIdentityUserId });
    return { input: enriched.input, options, timeoutMs: job.timeoutMs ?? enriched.timeoutMs };
  } catch (err) {
    if (job.runId) await publishRunError(redis, job.runId,
      err instanceof Error ? err.message : 'The job could not be prepared. Please check its settings.',
      { ...job, requireFullOwner: true });
    throw err;
  }
}
