import type { Redis } from 'ioredis';
import { roomKeys } from './keys.js';

/**
 * The same job as admitNaive, but as ONE Lua script.
 * Redis runs a script from start to finish without running any other command
 * in between, so nobody can sneak in between "check seats" and "take a seat".
 */
const ADMIT_SCRIPT = `
-- KEYS[1] = queue, KEYS[2] = active
-- ARGV[1] = cap (max seats), ARGV[2] = pass lifetime in seconds

-- Use Redis's own clock, so app servers with different clocks cannot disagree.
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local free = tonumber(ARGV[1]) - redis.call('ZCARD', KEYS[2])
if free <= 0 then
  return 0
end

-- Take up to "free" people from the front of the line. Reply is [member, score, member, score, ...]
local popped = redis.call('ZPOPMIN', KEYS[1], free)
local expiresAt = now + tonumber(ARGV[2]) * 1000
for i = 1, #popped, 2 do
  redis.call('ZADD', KEYS[2], expiresAt, popped[i])
end
return #popped / 2
`;

/** Returns how many visitors were admitted by this call. */
export async function admitLua(redis: Redis, room: string, cap: number, passSeconds: number) {
  const { queue, active } = roomKeys(room);
  return (await redis.eval(ADMIT_SCRIPT, 2, queue, active, cap, passSeconds)) as number;
}