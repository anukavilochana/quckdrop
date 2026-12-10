import { Router } from 'express';
import { env } from '../config/env.js';
import { sensitiveLimiter } from '../config/security.js';
import { resolveTier } from '../services/entitlement.js';
import { isTurnConfigured, issueTurnCredentials } from '../services/turn.js';

export const iceConfigRouter = Router();

const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;

// GET /api/ice-config
//   Free / anonymous -> public STUN only (direct P2P). No secrets involved.
//   Pro (Bearer entitlement token) -> STUN + short-lived TURN credentials.
// TURN credentials are minted per request and expire in <=10 minutes, so a
// leaked one is nearly useless and nothing long-lived ships in the frontend.
iceConfigRouter.get('/ice-config', sensitiveLimiter, async (req, res) => {
  const token = bearer(req);
  const { tier, sub, status } = resolveTier(token);

  // A token was presented but is bad/expired: tell the client (so it can
  // refresh its entitlement) instead of silently downgrading a paying user.
  if (token && status === 'invalid') {
    return res.status(401).json({ error: { code: 'INVALID_ENTITLEMENT', message: 'Entitlement token is invalid or expired' } });
  }

  const stun = { urls: env.ice.stunUrls };
  const base = { tier, relay: false, ttlSeconds: null, expiresAt: null, iceServers: env.ice.stunUrls.length ? [stun] : [] };
  if (tier !== 'pro') return res.json(base);

  if (!isTurnConfigured()) {
    return res.json({ ...base, relayUnavailable: true });
  }
  try {
    const { servers, expiresAt } = await issueTurnCredentials({ sub });
    return res.json({
      tier,
      relay: true,
      ttlSeconds: env.ice.turnTtlSeconds,
      expiresAt: expiresAt * 1000,
      iceServers: [...(env.ice.stunUrls.length ? [stun] : []), ...servers],
    });
  } catch (err) {
    // Provider outage must not break Pro users completely: fall back to STUN.
    console.error('[ice-config] TURN credential issuance failed:', err.message);
    return res.json({ ...base, relayUnavailable: true });
  }
});
