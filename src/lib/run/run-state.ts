import { randomUUID } from 'node:crypto';
import { createRunIdentity, runOwnerKey, type RunOwner } from './identity';
import type { Redis } from 'ioredis';
import { createInitialRunState, RunConfig, RunKeys, type RunState } from './types';

export class RunStateConflictError extends Error {
  readonly code = 'RUN_STATE_CONFLICT';
  constructor() {
    super('Run ID unavailable for this user');
    this.name = 'RunStateConflictError';
  }
}

export type InitializeRunStateResult =
  | { status: 'created' | 'retry'; state: RunState }
  | { status: 'conflict' };

export { runOwnerKey, type RunOwner } from './identity';

// A short revision suffix lets a heartbeat reject stale reads without sending
// a second copy of the state back through Redis.
export function matchesRunOwner(token: string | null, owner: RunOwner): boolean {
  return !!token?.startsWith(runOwnerKey(owner) + ':');
}

// Keep legacy owner-only threads readable for non-delegated runs.
export function checkpointScope(owner: RunOwner): { run_owner?: string } {
  const key = runOwnerKey(owner);
  return key === runOwnerKey({ userId: owner.userId }) ? {} : { run_owner: key };
}

// Normal writes compare the claim without loading the run envelope.
// Heartbeats also match the revision to avoid undoing completion.
const WRITE_STATE = `
  local owner = redis.call('GET', KEYS[2])
  local conflict = owner and string.sub(owner, 1, #ARGV[1]) ~= ARGV[1]
  local exists = redis.call('EXISTS', KEYS[1])
  -- A legacy error publisher resolves the owner from the Redis envelope.
  -- Require that exact envelope to still exist when committing the error.
  local prefix = ARGV[1]
  if ARGV[4] == 'fail-saved' or ARGV[4] == 'fail-exact' then
    conflict = redis.call('GET', KEYS[1]) ~= ARGV[6]
    if owner then
      -- Preserve the existing delegation when only the saved user is known.
      prefix = string.match(owner, '^(.*:)')
      conflict = conflict or not prefix or string.sub(prefix, 1, #ARGV[7]) ~= ARGV[7]
    end
  elseif ARGV[7] == 'legacy' then
    conflict = owner or redis.call('GET', KEYS[1]) ~= ARGV[6]
  elseif not owner and exists == 1 and not ARGV[6] then
    -- Let JS validate opaque legacy JSON (including lone surrogates).
    return redis.call('GET', KEYS[1])
  else
    conflict = conflict or (ARGV[6] and owner ~= ARGV[6])
  end
  if conflict then
    if KEYS[4] then redis.call('UNLINK', KEYS[4]) end
    return 0
  end
  if KEYS[4] then
    redis.call('RENAME', KEYS[4], KEYS[1])
    redis.call('EXPIRE', KEYS[1], ARGV[3])
  else
    redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  end
  redis.call('SET', KEYS[2], prefix .. ARGV[5], 'EX', ARGV[3])
  if ARGV[4] == 'init' then redis.call('DEL', KEYS[3]) end
  return exists + 1
`;

export async function writeRunState(
  redis: Pick<Redis, 'eval' | 'set'>,
  state: RunState,
  ttl: number,
  owner: RunOwner = state,
  mode: 'save' | 'init' | 'fail-saved' | 'fail-exact' | 'heartbeat-legacy' = 'save',
  expected?: string,
): Promise<InitializeRunStateResult['status']> {
  if (typeof state.userId !== 'string' || !state.userId.trim() || state.userId !== owner.userId ||
      typeof state.runId !== 'string' || !state.runId.trim()) return 'conflict';
  const failure = mode === 'fail-saved' || mode === 'fail-exact';
  if (failure || mode === 'heartbeat-legacy') {
    if (!expected || (failure && state.status !== 'error')) return 'conflict';
    const saved = JSON.parse(expected);
    if (saved.runId !== state.runId || saved.userId !== owner.userId) return 'conflict';
  }
  const raw = JSON.stringify(state);
  const revision = randomUUID();
  const keys = [RunKeys.state(state.runId), RunKeys.owner(state.runId), RunKeys.events(state.runId)];
  // Lua copies every argument into its VM, even when the script never reads
  // it. Large saves use a plain SET and move the value by reference at commit.
  // A dropped connection before the claim leaves only a short-lived scratch key.
  const stage = raw.length >= 64 * 1024;
  if (stage) {
    const temporary = 'pending-run-state:' + revision;
    await redis.set(temporary, raw, 'EX', 60);
    keys.push(temporary);
  }
  const commit = (...checks: string[]) => redis.eval(WRITE_STATE, keys.length, ...keys,
    runOwnerKey(owner) + ':', stage ? '' : raw, ttl, mode, revision,
    ...checks);
  const checks = expected === undefined ? [] : [expected];
  if (failure) {
    const userOnly = mode === 'fail-saved' && runOwnerKey(owner) === runOwnerKey({ userId: owner.userId });
    checks.push(userOnly ? '[' + JSON.stringify(owner.userId) + ',' : runOwnerKey(owner) + ':');
  } else if (mode === 'heartbeat-legacy') {
    checks.push('legacy');
  }
  let result = await commit(...checks);
  if (typeof result === 'string') {
    let saved: Partial<RunState> | undefined;
    try { saved = JSON.parse(result); } catch { /* invalid legacy record */ }
    if (saved?.userId !== state.userId || saved?.runId !== state.runId) return 'conflict';
    result = await commit(result, 'legacy');
  }
  if (result === 1) return 'created';
  if (result === 2) return 'retry';
  return 'conflict';
}

/** Reserve before enqueue. Only the same owner can reinitialize the run. */
export async function initializeRunState(
  redis: Pick<Redis, 'eval' | 'set'>,
  params: Parameters<typeof createInitialRunState>[0] & RunOwner,
  ttl: number = RunConfig.STATE_TTL_SECONDS,
  resetReplay = true,
): Promise<InitializeRunStateResult> {
  // Queue producers and workers must derive the same claim.
  const { userId, connectionIdentityUserId } = createRunIdentity(params);
  params = { ...params, userId, connectionIdentityUserId };
  const state = createInitialRunState(params);
  const status = await writeRunState(redis, state, ttl, params, resetReplay ? 'init' : 'save');
  return status === 'conflict' ? { status } : { status, state };
}
