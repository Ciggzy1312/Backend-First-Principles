import type { Redis } from 'ioredis';
import { roomKeys } from './keys.js';

/**
 * Try to let ONE waiting visitor in, using separate commands.
 * Returns true if someone was admitted.
 */
export async function admitNaive(redis: Redis, room: string, cap: number, passSeconds: number) {
  const { queue, active } = roomKeys(room);

  const used = await redis.zcard(active); // 1. how many seats are taken?
  if (used >= cap) return false; //          2. full? then stop.

  const [visitor] = await redis.zpopmin(queue); // 3. take the next person in line
  if (!visitor) return false;

  await redis.zadd(active, Date.now() + passSeconds * 1000, visitor); // 4. give them a seat
  return true;
}