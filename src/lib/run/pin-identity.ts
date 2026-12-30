/**
 * State is written by graph steps, and tools, models and secrets are looked up
 * by the ids in it. So before a node, a step or a tool reads them, they are
 * compared with what the run was started with, and put back when they differ.
 *
 * Put back in place: steps write into `data` directly (a workspace binding, for
 * one) and the next node reads it there, so a corrected copy would lose that.
 * Outside a run (streams, tests, direct calls) this does nothing.
 *
 * `data.runId` stays as written: graphs use it as an ordinary output field. The
 * lookups read the top-level `runId` first, and that one is set.
 */
import { activeCapabilityScope, activeRunContext } from './private-desktops';

type Fields = Record<string, any>;
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

function putBack(fields: Fields, want: Fields) {
  for (const [key, value] of Object.entries(want)) {
    if ((fields[key] ?? undefined) === value) continue;
    if (value === undefined) delete fields[key];
    else fields[key] = value;
  }
}

export function pinRunIdentity<T>(state: T): T {
  const run = activeRunContext();
  if (!run?.identity || !object(state)) return state;
  const { userId, callerUserId, secretsIdentity, accountTier } = run.identity;

  const pinned: Fields = Object.isFrozen(state) ? { ...state } : state;
  putBack(pinned, { runId: run.runId, userId, callerUserId });
  if (pinned.data != null) {
    if (!object(pinned.data) || Object.isFrozen(pinned.data)) pinned.data = object(pinned.data) ? { ...pinned.data } : {};
    putBack(pinned.data, { userId, callerUserId, secretsIdentity, accountTier, _capabilityScope: activeCapabilityScope() });
  }
  return pinned as T;
}

/**
 * The state a tool gets. A server hands its user's sign-in over as `authToken`.
 * A run has none, so there the name is a field of the graph: its templates read
 * it, and no tool signs in with it.
 */
export function stateForTool(state: any): any {
  const pinned = pinRunIdentity(state);
  if (!activeRunContext()?.identity || !(pinned?.authToken || pinned?.data?.authToken)) return pinned;
  return { ...pinned, authToken: undefined, data: { ...pinned.data, authToken: undefined } };
}

/** The conversation an MCP call belongs to: in a run the run's own, whatever `options` in its state names. */
export function conversationOfCall(stated: string | undefined): string | undefined {
  const identity = activeRunContext()?.identity;
  return identity && stated ? identity.conversationId : stated;
}
