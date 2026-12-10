import crypto from 'node:crypto';
import { env } from '../config/env.js';

// Pro entitlements are compact HMAC-signed tokens: v1.<base64url(json)>.<sig>
// Phase 5 billing (Stripe/Paddle webhook) mints them; this phase only verifies.
// The server stays stateless: no session store is needed to know who is Pro.

const sign = (data) => crypto.createHmac('sha256', env.entitlementSecret).update(data).digest('base64url');

export function mintEntitlement({ sub, ttlSeconds = 30 * 86_400 }) {
  if (!env.entitlementSecret) throw new Error('ENTITLEMENT_SECRET is not set');
  const payload = Buffer.from(JSON.stringify({ sub, tier: 'pro', exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url');
  const body = `v1.${payload}`;
  return `${body}.${sign(body)}`;
}

export function verifyEntitlement(token) {
  if (!env.entitlementSecret || typeof token !== 'string' || token.length > 2048) return { valid: false };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return { valid: false };
  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return { valid: false };
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const okSub = typeof p.sub === 'string' && p.sub.length > 0 && p.sub.length <= 128;
    if (p.tier !== 'pro' || !okSub || !Number.isFinite(p.exp) || p.exp * 1000 <= Date.now()) return { valid: false };
    return { valid: true, sub: p.sub, tier: 'pro' };
  } catch {
    return { valid: false };
  }
}

// status: 'anonymous' (no token) | 'ok' | 'invalid' (bad/expired token => treated as free).
export function resolveTier(token) {
  if (!token) return { tier: 'free', sub: null, status: 'anonymous' };
  const r = verifyEntitlement(token);
  return r.valid ? { tier: r.tier, sub: r.sub, status: 'ok' } : { tier: 'free', sub: null, status: 'invalid' };
}
