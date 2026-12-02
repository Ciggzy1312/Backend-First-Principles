import express from 'express';
import { Redis } from 'ioredis';
import { createWaitingRoom } from '../src/index.js';
import { gate, statusRoute, visitorIdFrom } from '../src/adapters/express.js';

// One copy of the shop. The runner starts three of these on different ports.
const PORT = Number(process.env.PORT ?? 3001);
const GATED = process.env.GATE !== 'off'; // GATE=off lets us run the same shop with no waiting room
const CAP = Number(process.env.CAP ?? 10);
const WORK_MS = Number(process.env.WORK_MS ?? 300); // pretend checkout takes this long
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const redis = new Redis();
const room = createWaitingRoom({
  redis,
  room: 'shop',
  maxActive: CAP,
  passTtlSeconds: 30,
  abandonAfterSeconds: 10,
  pollIntervalMs: 300,
  secret: 'dev-only-secret-change-me-please', // every instance must use the same secret
});

// Measuring tool: count how many /checkout requests are running at the same moment,
// across ALL instances, and remember the highest number. One Lua call keeps it exact.
const COUNT_ENTRY = `
local n = redis.call('INCR', KEYS[1])
if n > tonumber(redis.call('GET', KEYS[2]) or '0') then redis.call('SET', KEYS[2], n) end
return n`;

const app = express();

app.use((_req, res, next) => {
  res.setHeader('X-Instance', String(PORT)); // so the runner can see which instance answered
  next();
});

app.get('/', (_req, res) => res.send('ok'));
app.get('/__waiting-room/status', statusRoute(room));
if (GATED) app.use('/checkout', gate(room));

app.get('/checkout', async (_req, res) => {
  await redis.eval(COUNT_ENTRY, 2, 'demo:inflight', 'demo:max');
  await sleep(WORK_MS); // the slow, expensive work we are protecting
  await redis.decr('demo:inflight');
  res.send(`Checkout served by instance ${PORT}`);
});

app.get('/checkout/done', async (req, res) => {
  const id = visitorIdFrom(req);
  if (id) await room.release(id);
  res.send('done');
});

app.listen(PORT, () => console.log(`instance ${PORT} ready (gate ${GATED ? 'on' : 'off'})`));