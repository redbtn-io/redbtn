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

// Compare and write in one Redis operation. Write the original JSON verbatim
// so cjson never changes empty arrays, large numbers or Unicode in the input.
// A heartbeat already read the state. Compare that exact version instead of
// decoding the entire document on Redis for every streamed chunk.
const WRITE_STATE = `
  local old = redis.call('GET', KEYS[1])
  if ARGV[4] then
    if old ~= ARGV[4] then return 0 end
  elseif old then
    local ok, state = pcall(cjson.decode, old)
    if not ok or type(state) ~= 'table' or state.userId ~= ARGV[1] then return 0 end
  end
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  if old then return 2 else return 1 end
`;

export async function writeRunState(
  redis: Pick<Redis, 'eval'>,
  state: RunState,
  ttl: number,
  expected?: string,
): Promise<InitializeRunStateResult['status']> {
  if (typeof state.userId !== 'string' || !state.userId.trim() ||
      typeof state.runId !== 'string' || !state.runId.trim()) return 'conflict';
  if (expected !== undefined && JSON.parse(expected)?.userId !== state.userId) return 'conflict';
  const result = await redis.eval(WRITE_STATE, 1, RunKeys.state(state.runId),
    state.userId, JSON.stringify(state), ttl, ...(expected === undefined ? [] : [expected]));
  if (result === 1) return 'created';
  if (result === 2) return 'retry';
  return 'conflict';
}

/** Reserve before enqueue. Only the same owner can reinitialize the run. */
export async function initializeRunState(
  redis: Pick<Redis, 'eval'>,
  params: Parameters<typeof createInitialRunState>[0],
  ttl: number = RunConfig.STATE_TTL_SECONDS,
): Promise<InitializeRunStateResult> {
  const state = createInitialRunState(params);
  const status = await writeRunState(redis, state, ttl);
  return status === 'conflict' ? { status } : { status, state };
}
