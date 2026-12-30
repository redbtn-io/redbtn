import { indirectStart } from './identity';

type Bag = Record<string, any>;
const refused = 'Only a direct Run an agent request by the owner can lend Environments.';

/** Check origin before leaving the caller context or persisting a queue job.
 * Payload fields can only disqualify a request. Only the verified sibling
 * can ever select machines. */
export function checkLoanRequest(options: Bag, input: Bag) {
  const trigger = options.trigger ?? input._trigger;
  const indirect = indirectStart() || options.parentRunId || options.toolCallId || options.untrustedCaller ||
    options.automationId || options.automationRunId || options.resumeFromRunId ||
    options.connectionIdentityUserId || options.connectionOrgId ||
    options.runsAsIdentityId || options.capabilityProfileOverride || input.parentRunId || input._automation ||
    input._invokeGraphDepth || input._modelDrivenArgs || trigger?.metadata?.parentRunId ||
    trigger?.metadata?.toolCallId || trigger?.metadata?.modelDriven ||
    (trigger?.type && !['chat', 'api', 'manual'].includes(trigger.type));
  if (indirect && (options.use !== undefined || input.use !== undefined)) throw new Error(refused);
  if (options.use !== undefined && (options.graphId !== 'run-agent' || !Array.isArray(options.use))) {
    throw new Error(refused + ' Pass use as a list of names or IDs.');
  }
  return !indirect;
}

export function withoutUse(input: Bag) {
  if (!Object.prototype.hasOwnProperty.call(input, 'use')) return input;
  const copy = { ...input };
  delete copy.use;
  return copy;
}
