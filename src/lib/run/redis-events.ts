import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { waitForDatabase } from './database-wait';

// A connection may die after the append but before its reply. Keep the
// receipt and the append in the same script, including ioredis reconnects.
// One random receipt per emission, even for two byte-identical chunks.
const APPEND_ONCE = `
  if redis.call('exists', KEYS[2]) == 1 then return 0 end
  if ARGV[1] == 'stream' then
    redis.call('xadd', KEYS[1], unpack(ARGV, 2))
  else
    redis.call('publish', ARGV[4], ARGV[2])
    redis.call('rpush', KEYS[1], ARGV[2])
    redis.call('expire', KEYS[1], ARGV[3])
  end
  redis.call('set', KEYS[2], '1', 'EX', 300)
  return 1
`;

// The sequence only orders archive jobs. A lost INCR reply must not
// allocate another sequence number for the same event.
const NEXT_SEQUENCE = `
  local seq = redis.call('get', KEYS[2])
  if seq then return tonumber(seq) end
  seq = redis.call('incr', KEYS[1])
  redis.call('expire', KEYS[1], ARGV[1])
  redis.call('set', KEYS[2], seq, 'EX', 300)
  return seq
`;

export function nextSequence(redis: Redis, key: string, ttl: number) {
  // A bare INCR has no receipt and must never be retried after a lost reply.
  if (!redis.options) return redis.incr(key);
  const receipt = key + ':delivery:' + randomUUID();
  return waitForDatabase('Redis', () =>
    redis.eval(NEXT_SEQUENCE, 2, key, receipt, ttl) as Promise<number>, true);
}

export function appendEvent(redis: Redis, key: string, channel: string, json: string, ttl: number) {
  const receipt = key + ':delivery:' + randomUUID();
  return waitForDatabase('Redis', () =>
    redis.eval(APPEND_ONCE, 2, key, receipt, 'event', json, ttl, channel));
}

// UsageEventPublisher only uses XADD. Its drain() tracks this whole promise,
// including recovery after the run that emitted the usage has ended.
export function usageStream(redis: Redis) {
  if (!redis.eval) return redis;
  return {
    xadd(key: string, ...args: string[]) {
      const receipt = key + ':delivery:' + randomUUID();
      return waitForDatabase('Redis', () =>
        redis.eval(APPEND_ONCE, 2, key, receipt, 'stream', ...args), true);
    },
  };
}
