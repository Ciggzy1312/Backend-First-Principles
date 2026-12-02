import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RoomState, WaitingRoom } from '../waiting-room.js';

/**
 * Express adapter. It only uses Node's own request/response objects, so it also
 * works with plain node:http, Connect and anything shaped like (req, res, next).
 */
type Next = (err?: unknown) => void;

export interface GateOptions {
  statusPath?: string; //         where the waiting page polls (default /__waiting-room/status)
  cookieSecure?: boolean; //      set true when your site runs on https
  onRedisError?: 'fail-open' | 'fail-closed'; // what to do if Redis is unreachable (default fail-open)
  page?: (statusUrl: string) => string; //     your own waiting page HTML
}

const VISITOR_COOKIE = 'vwr_visitor';
const PASS_COOKIE = 'vwr_pass';
const DEFAULT_STATUS_PATH = '/__waiting-room/status';

// ---------------------------------------------------------------- helpers

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Visitor ids come from a cookie, so only accept a safe shape. Anything else = treat as new visitor. */
function readVisitorId(req: IncomingMessage): string | undefined {
  const id = parseCookies(req.headers.cookie)[VISITOR_COOKIE];
  return id && /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : undefined;
}

/** Handy for your own routes, e.g. to call room.release(visitorId) after payment. */
export const visitorIdFrom = readVisitorId;

function setCookie(res: ServerResponse, name: string, value: string, maxAgeSeconds: number, secure: boolean) {
  const cookie = `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
  const prev = res.getHeader('Set-Cookie');
  const list = Array.isArray(prev) ? prev : prev ? [String(prev)] : [];
  res.setHeader('Set-Cookie', [...list, cookie]); // keep cookies other middleware already set
}

function sendHtml(res: ServerResponse, status: number, html: string) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(html);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/** Pass cookie lives exactly as long as the seat. We never put the pass in JSON bodies. */
function givePass(res: ServerResponse, state: Extract<RoomState, { status: 'admitted' }>, secure: boolean) {
  const seconds = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 1000));
  setCookie(res, PASS_COOKIE, state.pass, seconds, secure);
}

/** The public part of a queued state (no pass, no internals). */
function publicQueued(state: Extract<RoomState, { status: 'queued' }>) {
  const { status, position, queueLength, estimatedWaitSeconds, pollAfterMs } = state;
  return { status, position, queueLength, estimatedWaitSeconds, pollAfterMs };
}

// ---------------------------------------------------------------- waiting page

/** One static page, the same for everybody: it asks the status route and reloads when admitted. */
export function defaultWaitingPage(statusUrl: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>You're in line</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center;color:#222}
#msg{font-size:1.25rem}small{color:#666}</style></head>
<body>
<h1>You're in line</h1>
<p id="msg">Checking your place...</p>
<p><small>Keep this tab open. You will be let in automatically.</small></p>
<script>
var statusUrl = ${JSON.stringify(statusUrl)};
async function poll() {
  var wait = 3000;
  try {
    var r = await fetch(statusUrl, { credentials: 'same-origin', cache: 'no-store' });
    var s = await r.json();
    if (s.status === 'admitted') { location.reload(); return; }
    if (s.status === 'queued') {
      document.getElementById('msg').textContent =
        'Your position: ' + s.position + ' of ' + s.queueLength + '. Estimated wait: about ' + s.estimatedWaitSeconds + ' seconds.';
      wait = s.pollAfterMs;
    }
  } catch (e) {
    document.getElementById('msg').textContent = 'Connection problem, retrying...';
  }
  setTimeout(poll, wait);
}
poll();
</script>
</body></html>`;
}

// ---------------------------------------------------------------- the gate

/** Put this in front of the routes you want to protect: app.use('/checkout', gate(room)) */
export function gate(room: WaitingRoom, options: GateOptions = {}) {
  const statusUrl = options.statusPath ?? DEFAULT_STATUS_PATH;
  const secure = options.cookieSecure ?? false;
  const failOpen = (options.onRedisError ?? 'fail-open') === 'fail-open';
  const page = options.page ?? defaultWaitingPage;

  return async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    try {
      // 1. A valid pass? Let them through. No Redis involved.
      const pass = parseCookies(req.headers.cookie)[PASS_COOKIE];
      if (pass && room.verifyPass(pass).ok) return next();

      // 2. No pass. Enter the room (this is also where an empty room lets them straight in).
      const visitorId = readVisitorId(req) ?? randomUUID();
      let state: RoomState;
      try {
        state = await room.enter(visitorId);
      } catch (err) {
        if (failOpen) return next(); // Redis is down: keep the site up, skip the queue
        return sendJson(res, 503, { error: 'waiting-room-unavailable' });
      }
      setCookie(res, VISITOR_COOKIE, visitorId, 86400, secure);

      if (state.status === 'admitted') {
        givePass(res, state, secure);
        return next();
      }

      // 3. Queued: show the waiting page (browsers) or a small JSON note (everything else).
      res.setHeader('Retry-After', String(Math.ceil(state.pollAfterMs / 1000)));
      if ((req.headers.accept ?? '').includes('text/html')) return sendHtml(res, 503, page(statusUrl));
      return sendJson(res, 503, publicQueued(state));
    } catch (err) {
      next(err);
    }
  };
}

// ---------------------------------------------------------------- the status route

/** The waiting page polls this. Mount it OUTSIDE the gate: app.get('/__waiting-room/status', statusRoute(room)) */
export function statusRoute(room: WaitingRoom, options: Pick<GateOptions, 'cookieSecure'> = {}) {
  const secure = options.cookieSecure ?? false;

  return async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    try {
      const visitorId = readVisitorId(req);
      if (!visitorId) return sendJson(res, 400, { error: 'no-visitor-cookie' });

      const state = await room.status(visitorId);
      if (state.status === 'admitted') {
        givePass(res, state, secure); // the pass travels in a cookie, not in the JSON
        return sendJson(res, 200, { status: 'admitted' });
      }
      return sendJson(res, 200, publicQueued(state));
    } catch (err) {
      sendJson(res, 503, { error: 'waiting-room-unavailable' });
    }
  };
}