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
  const userId = resolveRunUserId(context) || context?.state?.options?.userId;
  const mongoose = await import('mongoose');
  const db = mongoose.connection?.db;
  if (!db || !userId) throw new Error('Cannot verify the selected connector.');
  const rows = db.collection('environments');
  const matches = await rows.find({
    userId, mergedInto: { $exists: false }, archivedAt: { $exists: false },
    $or: [{ installId }, { 'connectors.installId': installId }],
  }, { projection: { environmentId: 1 } }).limit(2).toArray();
  const environmentId = matches[0]?.environmentId;
  if (matches.length !== 1 || typeof environmentId !== 'string' || !environmentId) {
    throw new Error('Cannot uniquely identify the environment for this connector.');
  }
  // Explicit names are accepted only if the selected install belongs to that
  // machine (or a verified merge of it). Never audit an unrelated environment.
  if (explicit && environmentId !== explicit) {
    let alias = explicit;
    for (let i = 0; i < 8 && alias !== environmentId; i++) {
      const old = await rows.findOne({ userId, environmentId: alias }, { projection: { mergedInto: 1 } });
      if (typeof old?.mergedInto !== 'string') break;
      alias = old.mergedInto;
    }
    if (alias !== environmentId) throw new Error('The selected connector belongs to a different environment.');
  }
  return { args: { ...args, [PIN]: installId }, environmentId };
}
