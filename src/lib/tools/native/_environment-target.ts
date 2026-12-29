/**
 * Private, per-invocation bindings. A connector alias may resolve differently
 * between two lookups. Resolve once before the guard and dispatch to that same
 * install. Unlike JSON arguments, symbols cannot be supplied by the model.
 */
import type { NativeToolContext } from '../native-registry';
import { DeviceError } from './device-core';
import { resolveRunUserId } from './_run-identity';

const PIN = Symbol('guarded connector');
const VISIBLE = Symbol('visible environments');
type Args = Record<string, unknown> & { [PIN]?: string; [VISIBLE]?: ReadonlySet<string> };

/**
 * The requested target is the problem: ambiguous, unknown, or contradictory.
 * Any other error thrown while binding means the check itself could not be made.
 */
export class TargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TargetError';
  }
}

export function isTargetError(err: unknown): boolean {
  return err instanceof TargetError || (err instanceof DeviceError && err.code !== 'device_failed');
}

/**
 * Describe a failed environment lookup. The loader's own refusals (not found,
 * no access, no credentials) carry an ENV_* code and concern the target;
 * anything else, such as a database error, means the lookup never finished.
 */
export function lookupError(what: string, err: unknown): Error {
  const message = `Failed to resolve ${what}: ${err instanceof Error ? err.message : String(err)}`;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('ENV_') ? new TargetError(message) : new Error(message);
}

/**
 * The live mongoose connection. `await import('mongoose')` has no `connection`
 * of its own in the compiled CommonJS build (it is an inherited getter, which
 * the import wrapper does not copy), only `default.connection`.
 */
export async function mongooseConnection() {
  const mod = await import('mongoose');
  return mod.default?.connection ?? mod.connection;
}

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
  // Before resolving: without these, a resolver would blame the target instead.
  const userId = resolveRunUserId(context) || context?.state?.options?.userId;
  if (!userId) throw new Error('Cannot verify the selected connector: no userId in the run context.');
  const db = (await mongooseConnection())?.db;
  if (!db) throw new Error('Cannot verify the selected connector: no database connection.');
  const installId = await resolve();
  if (!installId) throw new TargetError('No active connector for the requested environment.');
  const explicit = typeof args.environmentId === 'string' ? args.environmentId.trim() : '';
  const rows = db.collection('environments');
  const matches = await rows.find({
    userId, mergedInto: { $exists: false }, archivedAt: { $exists: false },
    $or: [{ installId }, { 'connectors.installId': installId }],
  }, { projection: { environmentId: 1 } }).limit(2).toArray();
  const environmentId = matches[0]?.environmentId;
  if (matches.length !== 1 || typeof environmentId !== 'string' || !environmentId) {
    throw new TargetError('Cannot uniquely identify the environment for this connector.');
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
    if (alias !== environmentId) throw new TargetError('The selected connector belongs to a different environment.');
  }
  return { args: { ...args, [PIN]: installId }, environmentId };
}
