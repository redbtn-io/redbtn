/**
 * Private, per-invocation bindings. A connector alias may resolve differently
 * between two lookups. Resolve once before the guard and dispatch to that same
 * install. Unlike JSON arguments, symbols cannot be supplied by the model.
 */
import type { NativeToolContext } from '../native-registry';
import { resolveRunUserId } from './_run-identity';

const PIN = Symbol('guarded connector');
const VISIBLE = Symbol('visible environments');
type Args = Record<string, unknown> & { [PIN]?: string; [VISIBLE]?: ReadonlySet<string> };

export function pinnedInstall(args: Args): string | undefined {
  return args?.[PIN];
}

export function withVisibility(args: Args, visible: ReadonlySet<string>): Args {
  return { ...args, [VISIBLE]: visible };
}

export function visibleToAgent(args: Args, id: string): boolean {
  return !args?.[VISIBLE] || args[VISIBLE].has(id);
}

export async function bindConnector(
  args: Args,
  context: NativeToolContext,
  resolve: () => Promise<string | undefined>,
) {
  const installId = await resolve();
  if (!installId) throw new Error('No active connector for the requested environment.');
  const explicit = typeof args.environmentId === 'string' ? args.environmentId.trim() : '';
  let environmentId = explicit;
  if (!explicit) {
    const userId = resolveRunUserId(context) || context?.state?.options?.userId;
    const mongoose = await import('mongoose');
    const db = mongoose.connection?.db;
    const env = db && userId && await db.collection('environments').findOne(
      { userId, mergedInto: { $exists: false }, $or: [{ installId }, { 'connectors.installId': installId }] },
      { projection: { environmentId: 1 } },
    );
    // Legacy, unregistered installs still take the conservative wildcard gate.
    if (env && typeof env.environmentId === 'string') environmentId = env.environmentId;
  }
  return { args: { ...args, [PIN]: installId }, environmentId };
}
