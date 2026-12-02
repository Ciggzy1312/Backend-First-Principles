import express from 'express';
import { Redis } from 'ioredis';
import { createWaitingRoom } from '../src/index.js';
import { gate, statusRoute, visitorIdFrom } from '../src/adapters/express.js';

const app = express();
const redis = new Redis();

const room = createWaitingRoom({
  redis,
  room: 'shop',
  maxActive: 2, //            only 2 people inside /checkout at a time (small, so you can see the queue)
  passTtlSeconds: 60,
  abandonAfterSeconds: 10,
  pollIntervalMs: 2000,
  secret: process.env.WR_SECRET ?? 'dev-only-secret-change-me-please',
});

// Not protected: anyone can open the home page.
app.get('/', (_req, res) => {
  res.send('<h1>Shop</h1><p>The home page is open to everyone.</p><p><a href="/checkout">Go to checkout</a></p>');
});

// The waiting page polls this. It must stay OUTSIDE the gate.
app.get('/__waiting-room/status', statusRoute(room));

// Everything under /checkout needs a pass.
app.use('/checkout', gate(room));

app.get('/checkout', (_req, res) => {
  res.send('<h1>Checkout</h1><p>You are inside. You have 60 seconds.</p><p><a href="/checkout/done">Finish and free my seat</a></p>');
});

app.get('/checkout/done', async (req, res) => {
  const id = visitorIdFrom(req);
  if (id) await room.release(id);
  res.send('<h1>Thanks!</h1><p>Your seat is free for the next person.</p><p><a href="/">Home</a></p>');
});

app.listen(3000, () => console.log('Shop running on http://localhost:3000'));