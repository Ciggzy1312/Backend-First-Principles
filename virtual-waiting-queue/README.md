# Virtual Waiting Room

A lightweight, self-hosted virtual waiting room for Node.js, backed by Redis. Embed it in your existing app to cap how many visitors reach an expensive route at once, and queue everyone else first come, first served.

> **Status: learning proof of concept.** It demonstrates the idea end to end. It is not a production system. See [Limitations](#limitations).

## Why

During a flash sale, ticket drop or product launch, thousands of people arrive in the same minute. If they all hit checkout, the database and payment service fall over. A waiting room lets a fixed number of visitors in and holds the rest in an orderly line, so the protected part of your app never sees more load than it can handle.

Hosted options (Cloudflare Waiting Room, Virtual Waiting Room on AWS) are tied to a vendor or a cloud. This project shows the same idea as a small library that uses **your own Redis** and runs **inside your own app**, with no extra service to deploy.

## Use cases

- **Flash sales:** protect checkout and inventory when a sale opens.
- **Ticket booking:** admit buyers a few at a time, in the order they arrived.
- **Product launches:** keep sign-up and payment routes responsive.
- **Limited slots:** appointment or vaccine-style releases where fairness matters.

## How it works

The library has two parts. A framework-free **core** holds the queue logic and the pass signing. A thin **Express adapter** (the gate and a status route) connects it to HTTP. All state is in Redis, so any number of app instances can share one room.

```mermaid
flowchart LR
  B[Browsers] --> LB[Load balancer]
  LB --> A1[App instance 1<br/>gate + core]
  LB --> A2[App instance 2<br/>gate + core]
  LB --> A3[App instance N<br/>gate + core]
  A1 & A2 & A3 -->|one Lua call per poll| R[(Your Redis)]
  A1 & A2 & A3 --> P[Protected routes<br/>checkout, booking]
```

### Visitor flow

```mermaid
sequenceDiagram
  participant B as Browser
  participant G as Gate (any instance)
  participant R as Redis
  B->>G: GET /checkout (no pass)
  G->>R: enter(visitor) [one Lua script]
  alt seat free
    R-->>G: admitted
    G-->>B: pass cookie, request continues
  else room full
    R-->>G: queued, position
    G-->>B: 503 + static waiting page
    loop until admitted
      B->>G: GET /__waiting-room/status
      G->>R: status(visitor) [one Lua script]
      R-->>G: queued or admitted
      G-->>B: JSON (pass cookie once admitted)
    end
    B->>G: reload /checkout with pass cookie
  end
  G-->>B: protected page (pass checked in memory, no Redis)
```

Key ideas:

- **Atomic admission.** The whole "clean up, join, admit, report" step is one Lua script. Redis runs it without interleaving other commands, so two instances can never both take the last seat.
- **Signed pass.** An admitted visitor gets an HMAC-signed cookie holding visitor, room and expiry. Any instance with the shared secret checks it in memory, so visitors with a valid pass cost no Redis call.
- **Fixed time window.** A pass lasts `passTtlSeconds` from admission. When it expires, the seat is freed and the visitor must enter again. The app can free a seat early with `release()`.
- **Polling, not push.** The waiting page polls the status route with a jittered interval, which keeps the app stateless.
- **Lazy cleanup.** Expired seats and abandoned visitors are removed by whichever poll runs next. There is no background job or leader.
- **Redis time.** The script uses Redis's own clock for expiry, so app servers with different clocks agree.

### Redis data model

All keys are named `vwr:{room}:<name>`. The braces are a hash tag, which keeps a room's keys together in Redis Cluster.

| Key | Type | Holds | Cleanup |
| --- | --- | --- | --- |
| `seq` | string | Ticket counter, incremented on each join | None |
| `queue` | sorted set | Waiting visitors, scored by ticket number (rank = position) | Popped on admit, removed on abandon |
| `active` | sorted set | Visitors inside, scored by pass expiry time (size = seats used) | Expired entries removed on each poll |
| `seen` | sorted set | Waiting visitors, scored by last poll time | Entries past the abandon timeout removed |

### Comparison with Cloudflare Waiting Room

| Cloudflare setting | This project |
| --- | --- |
| Total active users | `maxActive` |
| Session duration | `passTtlSeconds` (fixed, not extended by activity) |
| First-in-first-out queue with a cookie | Queue sorted set plus signed pass cookie |
| Page refreshes to show wait time | Page polls the status route |
| New users per minute | Not implemented |
| Decisions at the edge, per data center | One shared Redis, strongly consistent |

## Tech stack

| Layer | Choice | Why |
| --- | --- | --- |
| Runtime | Node.js 20+ | Built-in `crypto` and `fetch`, no extra dependencies for tokens |
| Language | TypeScript (strict) | Typed options and results |
| State | Redis 7 (Redis 6+ should work) | Sorted sets for queues, Lua scripts for atomic admission |
| Redis client | ioredis | Mature client with Lua `EVAL` support |
| Pass signing | HMAC-SHA256 (`node:crypto`) | Verify a pass in memory without Redis |
| HTTP adapter | Express (works with any `(req, res, next)` handler) | Most common Node framework |
| Dev tooling | tsx, Docker Compose, Make | Run TypeScript directly, one-command Redis |

## Project structure

```text
.
├── docker-compose.yml              Redis for local development
├── Makefile                        Shortcuts: make up, make step1 ... make step6
├── src/
│   ├── index.ts                    Public exports
│   ├── keys.ts                     Redis key names for a room
│   ├── token.ts                    Sign and verify the pass (HMAC)
│   ├── waiting-room.ts             Core: enter, status, verifyPass, release, stats
│   ├── admit-naive.ts              Step 2 reference: the version with the race
│   ├── admit-lua.ts                Step 2 reference: the atomic version
│   └── adapters/
│       └── express.ts              Gate middleware, status route, waiting page
└── examples/
    ├── step1-queue-in-redis.ts     The queue by hand with raw Redis commands
    ├── step2-race.ts               50 simultaneous admits: naive vs Lua
    ├── step3-token.ts              Signing and verifying passes
    ├── step4-waiting-room.ts       The core class end to end
    ├── step5-express-app.ts        A small shop with the gate in front of /checkout
    ├── step6-instance.ts           One app instance for the multi-instance test
    ├── step6-proxy.ts              Round-robin proxy
    └── step6-run.ts                Starts 3 instances, fires a burst, checks results
```

## Getting started

Requirements: Node 20+, Docker, and Make (macOS or Linux).

```bash
npm install
make up          # starts Redis on localhost:6379
make step1       # run any step: step1 ... step6
make down        # stops Redis
```

Other targets: `make ping`, `make cli` (opens `redis-cli`), `make typecheck`, `make step6-ungated`.

## Usage

```ts
import express from 'express';
import { Redis } from 'ioredis';
import { createWaitingRoom } from './src/index.js';
import { gate, statusRoute, visitorIdFrom } from './src/adapters/express.js';

const app = express();

const room = createWaitingRoom({
  redis: new Redis(process.env.REDIS_URL),
  room: 'flash-sale',
  maxActive: 200,          // visitors allowed inside at once
  passTtlSeconds: 600,     // how long an admitted visitor's pass lasts
  abandonAfterSeconds: 30, // drop queued visitors who stop polling
  secret: process.env.WR_SECRET!, // same value on every instance, 16+ characters
});

// The waiting page polls this. Keep it OUTSIDE the gate.
app.get('/__waiting-room/status', statusRoute(room));

// Everything under /checkout needs a pass.
app.use('/checkout', gate(room, { onRedisError: 'fail-open' }));

app.get('/checkout', (_req, res) => res.send('You are inside'));

// Free the seat as soon as the visitor is done.
app.post('/checkout/complete', async (req, res) => {
  const id = visitorIdFrom(req);
  if (id) await room.release(id);
  res.send('Thanks');
});
```

### Core API

| Method | Returns |
| --- | --- |
| `enter(visitorId?)` | `admitted` with a signed pass and expiry, or `queued` with position, queue length, estimated wait and `pollAfterMs` |
| `status(visitorId)` | Same shape. This is what the waiting page polls, and it counts as a heartbeat |
| `verifyPass(token)` | `{ ok: true, visitorId, expiresAt }` or `{ ok: false, reason }`. No Redis call |
| `release(visitorId)` | Frees the seat immediately |
| `stats()` | Queue length and seats used (may be briefly stale, since cleanup is lazy) |

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `redis` | required | An ioredis client |
| `room` | required | Room name; each room has its own queue and seats |
| `maxActive` | required | Seats: visitors allowed inside at once |
| `passTtlSeconds` | required | Pass and seat lifetime (fixed window) |
| `abandonAfterSeconds` | required | Remove a queued visitor who has not polled for this long |
| `secret` | required | Signing secret shared by all instances (16+ characters) |
| `pollIntervalMs` | `3000` | How often waiting pages should poll (random jitter of 80% to 120% applied) |

Gate options: `statusPath` (default `/__waiting-room/status`), `cookieSecure` (set `true` on HTTPS), `onRedisError` (`'fail-open'` default, or `'fail-closed'`), `page` (your own waiting page HTML).

## Learning path

The project was built in six small steps, and each example runs on its own:

1. **Queue in Redis:** a waiting room is a counter and two sorted sets.
2. **Safe admission:** why separate commands race, and how one Lua script fixes it.
3. **Pass token:** signing and verifying a pass without Redis.
4. **WaitingRoom core:** one class that ties it together.
5. **Express gate and waiting page:** connecting it to HTTP.
6. **Three instances and a load test:** proof the cap holds across instances.

## Load test

`make step6` starts three app instances behind a round-robin proxy and sends 100 visitors at 10 seats, where each checkout takes 300 ms. `make step6-ungated` runs the same burst with no waiting room. Example output (numbers vary by machine):

```text
Waiting room ON                          Waiting room OFF
Seats in use at once       10 of 10      /checkout running at once   100
/checkout running at once  10 of 10
Admitted in arrival order  yes
```

With the room on, the protected route never ran more than 10 requests at once, even though three instances were serving visitors with no sticky sessions. With it off, all 100 hit the route together. The price is time: visitors wait their turn.

## Limitations

This is a POC. Known gaps:

- **Protects what is behind the app, not the app itself.** Queued visitors still reach the app to poll. The waiting page is static and each poll costs one Redis call, but a raw network flood needs an edge service in front.
- **No bot protection.** Anyone can create visitor ids, so the queue can be flooded. CAPTCHA and per-IP limits are not included.
- **A released visitor's pass stays valid until it expires.** The seat is freed in Redis, but the old cookie still verifies, so the cap can be briefly exceeded.
- **Fixed pass window.** A slow visitor can be cut off mid-checkout. Extending the pass while they are active is not implemented.
- **No admit-rate limit.** Seats are the only limit, so when many passes expire together a burst up to `maxActive` is admitted at once.
- **Estimated wait is pessimistic.** It is position × pass lifetime ÷ `maxActive`, which assumes everyone uses their full window.
- **Lazy cleanup.** Expired seats clear only when someone polls, so `stats()` can be slightly stale.
- **Single Redis.** One Redis runs every room script. With `fail-open` a Redis outage lets all traffic through. Redis Cluster and Sentinel are not tested.
- **Small cost per poll.** Each poll sends the script text with `EVAL`. A production version would use `EVALSHA`.
- **Clock skew.** Seats use Redis's clock, but passes are checked with each app server's clock, so a few seconds of skew can matter.

## Possible next steps

Sliding pass expiry, an admit-rate limit, `EVALSHA`, server-sent events as an alternative to polling, adapters for Fetch, Hono and Next.js, publishing to npm, and a small admin view.

## License

Add a license of your choice.