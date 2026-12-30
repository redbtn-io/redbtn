import type { ToolAnnotations } from '../tool-annotations';

export type ToolEffect = 'read' | 'change' | 'destroy';

/** Use the same conservative interpretation for local and remote catalogs. */
export function toolEffect(hints?: Partial<ToolAnnotations> | null): ToolEffect {
  if (!hints || typeof hints.readOnlyHint !== 'boolean' || typeof hints.destructiveHint !== 'boolean' ||
      typeof hints.idempotentHint !== 'boolean' || typeof hints.openWorldHint !== 'boolean') return 'destroy';
  if (hints.destructiveHint) return 'destroy';
  if (hints.readOnlyHint) return hints.idempotentHint ? 'read' : 'destroy';
  return 'change';
}
