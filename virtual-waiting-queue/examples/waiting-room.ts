import { Redis } from 'ioredis';
import { createWaitingRoom } from '../src/index.js';
import { roomKeys } from '../src/keys.js';

const redis = new Redis();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SECRET = 'a-long-random-secret-shared-by-all-app-instances';
const line = (label: string, s: unknown) => console.log(`   ${label.padEnd(26)} ${JSON.stringify(s)}`);
const brief = (s: any) =>
  s.status === 'admitted' ? { status: s.status, expiresInMs: s.expiresAt - Date.now() }
                          : { status: s.status, position: s.position, queueLength: s.queueLength, estWaitSec: s.estimatedWaitSeconds };

async function clean(room: string) {
  const k = roomKeys(room);
  await redis.del(k.seq, k.queue, k.active, k.seen);
}

// ---------------------------------------------------------------------------
console.log('\nScenario 1: 2 seats, 4 visitors, passes last 3 seconds');
await clean('shop');
const shop = createWaitingRoom({ redis, room: 'shop', maxActive: 2, passTtlSeconds: 3, abandonAfterSeconds: 10, secret: SECRET });

const alice = await shop.enter('alice');
const bob = await shop.enter('bob');
const carol = await shop.enter('carol');
const dave = await shop.enter('dave');
line('alice enters', brief(alice));
line('bob enters', brief(bob));
line('carol enters', brief(carol));
line('dave enters', brief(dave));

if (alice.status === 'admitted') line('alice pass is valid?', shop.verifyPass(alice.pass).ok);

console.log('\n   alice finishes early and releases her seat...');
await shop.release('alice');
line('carol polls', brief(await shop.status('carol')));
line('dave polls', brief(await shop.status('dave')));

console.log('\n   waiting 3.2 seconds so the remaining passes expire...');
await sleep(3200);
if (bob.status === 'admitted') line('bob pass is valid?', shop.verifyPass(bob.pass));
line('stats before next poll', await shop.stats());
line('dave polls', brief(await shop.status('dave')));
line('stats after', await shop.stats());

// ---------------------------------------------------------------------------
console.log('\nScenario 2: 1 seat. y closes the tab; z keeps polling. Abandon after 2 seconds.');
await clean('cinema');
const cinema = createWaitingRoom({ redis, room: 'cinema', maxActive: 1, passTtlSeconds: 60, abandonAfterSeconds: 2, secret: SECRET });
line('x enters', brief(await cinema.enter('x')));
line('y enters', brief(await cinema.enter('y')));
line('z enters', brief(await cinema.enter('z')));

console.log('\n   y stops polling. z polls every 0.5s for 2.6s...');
for (let i = 0; i < 5; i++) {
  await sleep(550);
  await cinema.status('z');
}
line('z polls', brief(await cinema.status('z')));
line('y comes back', brief(await cinema.status('y')));
line('stats', await cinema.stats());
console.log();

await redis.quit();