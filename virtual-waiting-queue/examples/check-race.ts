import { Redis } from 'ioredis';
import { roomKeys } from '../src/keys.js';
import { admitNaive } from '../src/admit-naive.js';
import { admitLua } from '../src/admit-lua.js';

const ROOM = 'race';
const CAP = 5; //        the site can hold 5 visitors
const VISITORS = 50; //  50 people are waiting
const PASS_SECONDS = 600;

const redis = new Redis();
const { seq, queue, active } = roomKeys(ROOM);

async function fillQueue() {
  await redis.del(seq, queue, active);
  for (let i = 1; i <= VISITORS; i++) await redis.zadd(queue, i, `visitor-${i}`);
}

// ---------------------------------------------------------------------------
console.log(`\nNaive version: ${VISITORS} requests try to admit at the same moment. Cap is ${CAP}.`);
await fillQueue();
// Promise.all starts all 50 calls together, like 50 app servers polling at once.
await Promise.all(Array.from({ length: VISITORS }, () => admitNaive(redis, ROOM, CAP, PASS_SECONDS)));
console.log(`   seats used: ${await redis.zcard(active)} of ${CAP}   <-- the cap was broken`);

// ---------------------------------------------------------------------------
console.log(`\nLua version: the same ${VISITORS} simultaneous requests. Cap is ${CAP}.`);
await fillQueue();
const results = await Promise.all(
  Array.from({ length: VISITORS }, () => admitLua(redis, ROOM, CAP, PASS_SECONDS)),
);
const total = results.reduce((a, b) => a + b, 0);
console.log(`   admitted in total: ${total}`);
console.log(`   seats used: ${await redis.zcard(active)} of ${CAP}   <-- the cap held`);
console.log(`   first in line got in: ${await redis.zrange(active, 0, -1)}\n`);

await redis.quit();