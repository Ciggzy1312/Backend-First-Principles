import { Redis } from 'ioredis';
import { roomKeys } from '../src/keys.js';

const redis = new Redis(); // connects to localhost:6379
const { seq, queue, active } = roomKeys('demo');
const say = (msg: string) => console.log(msg);

await redis.del(seq, queue, active); // start clean so every run looks the same

say('\n1) Three visitors arrive. Each takes a ticket number and joins the queue.');
// INCR is atomic: even 1000 simultaneous calls never return the same number.
// ZADD puts the visitor in a sorted set, ordered by score (the ticket number).
for (const visitor of ['alice', 'bob', 'carol']) {
  const ticket = await redis.incr(seq);
  await redis.zadd(queue, ticket, visitor);
  say(`   ${visitor} got ticket #${ticket}`);
}

say('\n2) "What is my position?"  ZRANK gives the 0-based place in the sorted set.');
for (const visitor of ['alice', 'bob', 'carol']) {
  const rank = await redis.zrank(queue, visitor);
  say(`   ${visitor}: position ${rank! + 1}`);
}

say('\n3) The site has room for 2 visitors at a time (the "cap"). Let the front of the queue in.');
const CAP = 2;
const PASS_SECONDS = 600;
for (let i = 0; i < CAP; i++) {
  // ZPOPMIN removes the lowest score = the person who has waited longest (first in, first out).
  const [visitor] = await redis.zpopmin(queue); // returns [member, score]
  const expiresAt = Date.now() + PASS_SECONDS * 1000;
  // "active" holds the people inside. Score = the time their seat runs out.
  await redis.zadd(active, expiresAt, visitor);
  say(`   admitted ${visitor}, seat held for ${PASS_SECONDS}s`);
}

say('\n4) Look at the state now.');
say(`   waiting : ${await redis.zrange(queue, 0, -1)}`);
say(`   inside  : ${await redis.zrange(active, 0, -1)}`);
say(`   seats used: ${await redis.zcard(active)} of ${CAP}`);
const carolRank = await redis.zrank(queue, 'carol');
say(`   carol moved up to position ${carolRank! + 1}`);

say('\n5) A seat frees up when its time runs out. Remove everyone whose expiry has passed.');
const later = Date.now() + 11 * 60 * 1000; // pretend 11 minutes pass
const removed = await redis.zremrangebyscore(active, '-inf', later);
say(`   cleared ${removed} expired seats; seats used: ${await redis.zcard(active)}`);

say('\nThe next poll would now admit carol. No background job needed.\n');
await redis.quit();