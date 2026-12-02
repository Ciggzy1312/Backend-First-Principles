import { createHmac, timingSafeEqual } from 'node:crypto';

export interface PassData {
  visitorId: string;
  room: string;
  expiresAt: number;
}

export type VerifyResult =
  | { ok: true; visitorId: string; expiresAt: number }
  | { ok: false; reason: 'malformed' | 'bad-signature' | 'wrong-room' | 'expired' };

const sign = (secret: string, payload: string) =>
  createHmac('sha256', secret).update(payload).digest('base64url');

export function signPass(secret: string, data: PassData): string {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
}

export function verifyPass(
  secret: string,
  token: string,
  room: string,
  now: number = Date.now(),
): VerifyResult {
  const [payload, signature, ...extra] = token.split('.');
  if (!payload || !signature || extra.length > 0) return { ok: false, reason: 'malformed' };

  // Recompute the signature and compare. timingSafeEqual avoids leaking how many
  // characters matched through response time.
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'bad-signature' };
  }

  let data: PassData;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  if (data.room !== room) return { ok: false, reason: 'wrong-room' };
  if (data.expiresAt <= now) return { ok: false, reason: 'expired' };
  return { ok: true, visitorId: data.visitorId, expiresAt: data.expiresAt };
}