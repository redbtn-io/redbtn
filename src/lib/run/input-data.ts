import { cleanValue } from './state-updates';

/**
 * Copy data crossing a trigger or child-graph boundary. These slots are
 * installed by the engine or by separately supplied configuration. Preserve
 * _modelDrivenArgs, which only restricts privileges.
 */
export function inputData(input: Record<string, unknown> = {}): Record<string, unknown> {
  if (!input || typeof input !== 'object') return {};
  return Object.fromEntries(Object.entries(cleanValue(input)).filter(([key]) =>
    !['use', '__proto__', '_configOverrides', '_secrets', '_state', '_automation', '_trigger', '_invokeGraphDepth'].includes(key),
  ));
}
