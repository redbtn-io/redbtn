import type { TriggeredRun } from './trigger-types';
import { cleanValue } from './state-updates';

const logged = new Set<string>();

/** Only the producer can distinguish runtime data from saved configuration. */
export function isNewJob(job: Pick<TriggeredRun, 'runtimeInput' | 'trigger' | 'automationId'>): boolean {
  if (job.runtimeInput !== undefined) return true;
  const producer = [job.automationId ? 'automation' : 'graph', job.trigger?.type,
    job.trigger?.source?.platform, job.trigger?.source?.application].filter(Boolean).join('/');
  if (!logged.has(producer)) {
    logged.add(producer);
    console.warn('[run] Legacy merged input from', producer);
  }
  return false;
}

/**
 * Copy data crossing a trigger or child-graph boundary. These slots are
 * installed by the engine or by separately supplied configuration. Preserve
 * _modelDrivenArgs, which only restricts privileges.
 */
export function inputData(input: Record<string, unknown> = {}): Record<string, unknown> {
  if (!input || typeof input !== 'object') return {};
  return Object.fromEntries(Object.entries(cleanValue(input)).filter(([key, value]) =>
    (key !== '_modelDrivenArgs' || value === true) &&
    !['__proto__', '_configOverrides', '_secrets', '_state', '_automation', '_trigger', '_invokeGraphDepth'].includes(key),
  ));
}
