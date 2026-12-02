import { spawn, type ChildProcess } from 'node:child_process';
import { Redis } from 'ioredis';
import { roomKeys } from '../src/keys.js';
import { startProxy } from './proxy.js';

// Usage:  npm run step6               (with the waiting room)
//         npm run step6 -- --no-gate  (same burst, no waiting room, for comparison)
const GATED = !process.argv.includes('--no-gate');
const CAP = 10;
const VISITORS = 100;
const WORK_MS = 300;
const PORTS = [3001, 3002, 3003];
const PROXY_PORT = 3000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pad = (i: number) => String(i).padStart(4, '0');
const keys = roomKeys('shop');
const redis = new Redis();

// ------------------------------------------------------------ start 3 instances and the proxy
const children: ChildProcess[] = PORTS.map((port) =>
  spawn('tsx', ['examples/instance.ts'], {
    env: { ...process.env, PORT: String(port), CAP: String(CAP), WORK_MS: String(WORK_MS), GATE: GATED ? 'on' : 'off' },
    stdio: ['ignore', 'ignore', 'inherit'],
  }),
);
const stopAll = () => children.forEach((c) => c.kill());
process.on('SIGINT', () => { stopAll(); process.exit(130); });

async function waitUntilUp(port: number) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) return; } catch {}
    await sleep(100);
  }
  throw new Error(`instance ${port} did not start`);
}
await Promise.all(PORTS.map(waitUntilUp));
const proxy = await startProxy(PROXY_PORT, PORTS);

await redis.del(keys.seq, keys.queue, keys.active, keys.seen, 'demo:inflight', 'demo:max');

// ------------------------------------------------------------ a fake visitor (plays the browser's role)
const perInstance: Record<string, number> = {};
let visitorsOnManyInstances = 0;

async function call(jar: Record<string, string>, path: string) {
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const r = await fetch(`http://127.0.0.1:${PROXY_PORT}${path}`, { headers: { accept: 'application/json', cookie } });
  for (const sc of r.headers.getSetCookie()) {
    const [kv] = sc.split(';');
    const i = kv.indexOf('=');
    jar[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const text = await r.text();
  let json: any;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, instance: r.headers.get('x-instance') };
}

async function visitor(i: number, onJoined: () => void) {
  const jar: Record<string, string> = { vwr_visitor: `load-${pad(i)}` }; // we choose ids so we can check the order later
  const servedBy = new Set<string>();
  const note = (r: { instance: string | null }) => {
    if (!r.instance) return;
    servedBy.add(r.instance);
    perInstance[r.instance] = (perInstance[r.instance] ?? 0) + 1;
  };

  if (!GATED) {
    note(await call(jar, '/checkout')); // no waiting room: everyone goes straight in
    onJoined();
    return;
  }

  // Same steps a browser takes: join the line, poll until admitted, use the site, free the seat.
  let s = await call(jar, '/__waiting-room/status'); // asking for status also joins the line
  note(s);
  onJoined();
  for (let tries = 0; s.json?.status !== 'admitted'; tries++) {
    if (tries > 600) throw new Error(`visitor ${i} waited too long`);
    await sleep(s.json?.pollAfterMs ?? 500);
    s = await call(jar, '/__waiting-room/status');
    note(s);
  }
  note(await call(jar, '/checkout'));
  note(await call(jar, '/checkout/done'));
  if (servedBy.size > 1) visitorsOnManyInstances++;
}

// ------------------------------------------------------------ watch Redis while the burst runs
const watcher = new Redis();
const firstSeen = new Map<string, number>(); // visitor id -> which snapshot first showed them inside
let snapshots = 0;
let maxSeats = 0;
let watching = true;
const watchLoop = (async () => {
  while (watching) {
    const inside = await watcher.zrange(keys.active, 0, -1); // one atomic look at who is inside
    snapshots++;
    maxSeats = Math.max(maxSeats, inside.length);
    for (const id of inside) if (!firstSeen.has(id)) firstSeen.set(id, snapshots);
    await sleep(5);
  }
})();

// ------------------------------------------------------------ the burst
console.log(`\nBurst: ${VISITORS} visitors, ${CAP} seats, ${PORTS.length} app instances behind a round-robin proxy`);
console.log(`Waiting room: ${GATED ? 'ON' : 'OFF'}\n`);
const started = performance.now();
const all: Promise<void>[] = [];
for (let i = 0; i < VISITORS; i++) {
  let joined!: () => void;
  const joinedPromise = new Promise<void>((r) => (joined = r));
  all.push(visitor(i, joined));
  // With the waiting room on, wait until each visitor has joined before the next one arrives.
  // That makes "arrival order" exact, so we can check the line was served first come, first served.
  if (GATED) await joinedPromise;
}
await Promise.all(all);
const seconds = (performance.now() - started) / 1000;

watching = false;
await watchLoop;

const maxInside = Number(await redis.get('demo:max'));

// ------------------------------------------------------------ order check
// Group visitors by the snapshot that first showed them inside. For a first come, first served line,
// every visitor admitted later must have arrived after every visitor admitted earlier.
let outOfOrder = 0;
const groups = new Map<number, number[]>();
for (const [id, snap] of firstSeen) groups.set(snap, [...(groups.get(snap) ?? []), Number(id.split('-')[1])]);
let highestSoFar = -1;
for (const snap of [...groups.keys()].sort((a, b) => a - b)) {
  const g = groups.get(snap)!;
  if (Math.min(...g) < highestSoFar) outOfOrder++;
  highestSoFar = Math.max(highestSoFar, ...g);
}

// ------------------------------------------------------------ report
const verdict = (ok: boolean) => (ok ? 'PASS' : 'FAIL');
const row = (label: string, value: string) => console.log(`${label.padEnd(40)} ${value}`);
let failed = false;

row('Finished in', `${seconds.toFixed(1)}s`);
if (GATED) {
  const seatsOk = maxSeats <= CAP, insideOk = maxInside <= CAP, orderOk = outOfOrder === 0;
  failed = !(seatsOk && insideOk && orderOk);
  row('Seats in use at once (sampled)', `${maxSeats} of ${CAP}   ${verdict(seatsOk)}`);
  row('/checkout running at once (exact)', `${maxInside} of ${CAP}   ${verdict(insideOk)}`);
  row('Admitted first come, first served', `${outOfOrder === 0 ? 'yes' : `no (${outOfOrder} batches out of order)`}   ${verdict(orderOk)}`);
  row('Visitors served by 2+ instances', `${visitorsOnManyInstances} of ${VISITORS}`);
} else {
  row('/checkout running at once (exact)', `${maxInside}   <-- the whole spike hit the slow route`);
}
row('Requests handled per instance', PORTS.map((p) => `${p}: ${perInstance[p] ?? 0}`).join('   '));
console.log();

stopAll();
proxy.close();
await redis.quit();
await watcher.quit();
process.exit(failed ? 1 : 0);