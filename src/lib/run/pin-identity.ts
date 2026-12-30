/**
 * State is written by graph steps, and tools, models and secrets are looked up
 * by the ids in it. So before a node, a step or a tool reads them, they are
 * compared with what the run was started with, and put back when they differ.
 *
 * A run whose state is in order gets the same object back: nothing is copied and
 * nothing changes. Outside a run (streams, tests, direct calls) this does nothing.
 *
 * `data.runId` stays as written: graphs use it as an ordinary output field. The
 * lookups read the top-level `runId` first, and that one is set.
 */
import { activeRunContext } from './private-desktops';

type Fields = Record<string, any>;
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (fields: Fields, want: Fields) => Object.keys(want).every((k) => (fields[k] ?? undefined) === want[k]);
const absentOrSame = (fields: Fields, want: Fields) =>
  Object.keys(want).every((k) => fields[k] == null || fields[k] === want[k]);

export function pinRunIdentity<T>(state: T): T {
  const run = activeRunContext();
  const identity = run?.identity;
  if (!run || !identity || !object(state)) return state;

  const { userId, callerUserId, secretsIdentity, accountTier } = identity;
  const root = { runId: run.runId, userId, callerUserId };
  const who = { userId, callerUserId };
  const limits = { secretsIdentity, accountTier };
  const options = { userId, connectionIdentityUserId: callerUserId };

  const inner = state.data;
  const runIdOk = state.runId === run.runId || (state.runId == null && (!object(inner) || inner.runId == null || inner.runId === run.runId));
  if (runIdOk && absentOrSame(state, root) &&
      (inner == null || (object(inner) && same(inner, who) && absentOrSame(inner, limits) && (inner.options == null ||
        (object(inner.options) && absentOrSame(inner.options, options)))))) return state;

  const pinned: Fields = { ...state, ...root };
  if (inner != null) {
    pinned.data = { ...(object(inner) ? inner : {}), ...who, ...limits };
    if (pinned.data.options != null) {
      pinned.data.options = { ...(object(pinned.data.options) ? pinned.data.options : {}), ...options };
    }
  }
  return pinned as T;
}
