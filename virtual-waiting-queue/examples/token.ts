import { signPass, verifyPass } from '../src/token.js';

const SECRET = 'a-long-random-secret-shared-by-all-app-instances';
const show = (label: string, result: unknown) => console.log(`${label.padEnd(34)} ${JSON.stringify(result)}`);

const now = Date.now();
const pass = signPass(SECRET, { visitorId: 'alice', room: 'flash-sale', expiresAt: now + 600_000 });
console.log('\nThe pass (payload.signature):\n' + pass + '\n');

show('1) valid pass', verifyPass(SECRET, pass, 'flash-sale'));

// 2) Someone edits the payload to give themselves a longer pass.
const [payload, signature] = pass.split('.');
const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
data.expiresAt += 3_600_000; // +1 hour
const forgedPayload = Buffer.from(JSON.stringify(data)).toString('base64url');
show('2) edited payload, old signature', verifyPass(SECRET, `${forgedPayload}.${signature}`, 'flash-sale'));

// 3) A pass made with a different secret.
const fake = signPass('some-other-secret', { visitorId: 'mallory', room: 'flash-sale', expiresAt: now + 600_000 });
show('3) signed with the wrong secret', verifyPass(SECRET, fake, 'flash-sale'));

// 4) A real pass, used for a different room.
show('4) pass used in another room', verifyPass(SECRET, pass, 'concert-tickets'));

// 5) A real pass, checked 11 minutes later (we pass "now" in to simulate time passing).
show('5) pass checked 11 minutes later', verifyPass(SECRET, pass, 'flash-sale', now + 11 * 60_000));

// 6) Garbage.
show('6) not a pass at all', verifyPass(SECRET, 'hello', 'flash-sale'));
console.log();