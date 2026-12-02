import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { roomKeys } from './keys.js';
import { signPass, verifyPass, type VerifyResult } from './token.js';

export interface WaitingRoomOptions {
  redis: Redis;
  room: string;
  maxActive: number; //          seats: how many visitors may be inside at once
  passTtlSeconds: number; //     how long an admitted visitor's pass lasts (fixed window)
  abandonAfterSeconds: number; // drop a queued visitor who has not polled for this long
  secret: string; //             shared by all app instances, used to sign passes
  pollIntervalMs?: number; //    how often waiting pages should poll (default 3000)
}

export type RoomState =
  | { status: 'admitted'; visitorId: string; pass: string; expiresAt: number }
  | {
      status: 'queued';
      visitorId: string;
      position: number; //               1 = next in line
      queueLength: number;
      estimatedWaitSeconds: number; //    rough and pessimistic
      pollAfterMs: number; //             when to ask again (with a little random jitter)
    };

/**
 * The whole admission logic as ONE Lua script, so it runs atomically.
 * Calling it is both "enter" (first time) and "status" (every later poll).
 *
 * KEYS: 1=queue 2=active 3=seen 4=seq
 * ARGV: 1=visitorId 2=maxActive 3=passTtl in ms 4=abandonAfter in ms
 * Returns: {1, expiresAt, 0} if admitted, or {0, position, queueLength} if waiting.
 */
const POLL_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local visitor = ARGV[1]
local cap = tonumber(ARGV[2])
local passMs = tonumber(ARGV[3])
local abandonMs = tonumber(ARGV[4])

-- 1. Free the seats whose time has run out.
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)

-- 2. Remove waiting visitors who stopped polling (closed tab, lost connection).
local stale = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now - abandonMs)
for _, id in ipairs(stale) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[3], id)
end

-- 3. Already inside? Just report the seat's expiry.
local expiry = redis.call('ZSCORE', KEYS[2], visitor)
if expiry then
  return {1, tonumber(expiry), 0}
end

-- 4. Record "I am still here" and join the queue if this is a new (or dropped) visitor.
redis.call('ZADD', KEYS[3], now, visitor)
if not redis.call('ZSCORE', KEYS[1], visitor) then
  local ticket = redis.call('INCR', KEYS[4])
  redis.call('ZADD', KEYS[1], ticket, visitor)
end

-- 5. Give free seats to the people at the front of the line.
local free = cap - redis.call('ZCARD', KEYS[2])
if free > 0 then
  local popped = redis.call('ZPOPMIN', KEYS[1], free)
  for i = 1, #popped, 2 do
    redis.call('ZADD', KEYS[2], now + passMs, popped[i])
    redis.call('ZREM', KEYS[3], popped[i])
  end
end

-- 6. Answer for this visitor.
expiry = redis.call('ZSCORE', KEYS[2], visitor)
if expiry then
  return {1, tonumber(expiry), 0}
end
return {0, redis.call('ZRANK', KEYS[1], visitor) + 1, redis.call('ZCARD', KEYS[1])}
`;

export class WaitingRoom {
  private keys;

  constructor(private o: Required<WaitingRoomOptions>) {
    this.keys = roomKeys(o.room);
  }

  /** A visitor arrives. Pass no id for a new visitor; we make one. Keep the id in a cookie. */
  enter(visitorId: string = randomUUID()): Promise<RoomState> {
    return this.poll(visitorId);
  }

  /** A waiting visitor asks "am I in yet?". Same logic as enter(); it also counts as a heartbeat. */
  status(visitorId: string): Promise<RoomState> {
    return this.poll(visitorId);
  }

  /** Check a pass cookie. Uses no Redis: only the secret and the clock. */
  verifyPass(token: string): VerifyResult {
    return verifyPass(this.o.secret, token, this.o.room);
  }

  /** The visitor finished early (e.g. paid). Free their seat right away. */
  async release(visitorId: string): Promise<void> {
    const { active, queue, seen } = this.keys;
    await this.o.redis.zrem(active, visitorId);
    await this.o.redis.zrem(queue, visitorId);
    await this.o.redis.zrem(seen, visitorId);
  }

  async stats(): Promise<{ queueLength: number; seatsUsed: number }> {
    const { queue, active } = this.keys;
    return { queueLength: await this.o.redis.zcard(queue), seatsUsed: await this.o.redis.zcard(active) };
  }

  private async poll(visitorId: string): Promise<RoomState> {
    const { queue, active, seen, seq } = this.keys;
    const o = this.o;
    // EVAL sends the script text each time. Fine for a POC; production would use EVALSHA.
    const [admitted, a, b] = (await o.redis.eval(
      POLL_SCRIPT, 4, queue, active, seen, seq,
      visitorId, o.maxActive, o.passTtlSeconds * 1000, o.abandonAfterSeconds * 1000,
    )) as [number, number, number];

    if (admitted === 1) {
      const pass = signPass(o.secret, { visitorId, room: o.room, expiresAt: a });
      return { status: 'admitted', visitorId, pass, expiresAt: a };
    }
    const jitter = 0.8 + Math.random() * 0.4; // 80% to 120%, so waiting pages do not all poll together
    return {
      status: 'queued',
      visitorId,
      position: a,
      queueLength: b,
      estimatedWaitSeconds: Math.ceil((a * o.passTtlSeconds) / o.maxActive),
      pollAfterMs: Math.round(o.pollIntervalMs * jitter),
    };
  }
}

export function createWaitingRoom(options: WaitingRoomOptions): WaitingRoom {
  const o = { pollIntervalMs: 3000, ...options };
  if (!Number.isInteger(o.maxActive) || o.maxActive < 1) throw new Error('maxActive must be a whole number >= 1');
  if (o.passTtlSeconds <= 0) throw new Error('passTtlSeconds must be > 0');
  if (o.abandonAfterSeconds <= 0) throw new Error('abandonAfterSeconds must be > 0');
  if (o.secret.length < 16) throw new Error('secret must be at least 16 characters');
  return new WaitingRoom(o);
}