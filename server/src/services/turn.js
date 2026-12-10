import crypto from 'node:crypto';
import { env } from '../config/env.js';

const safeId = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
const nowSec = () => Math.floor(Date.now() / 1000);
const timeout = () => AbortSignal.timeout(5000);

export function isTurnConfigured() {
  const { provider, turnUrls, turnSecret, metered, twilio } = env.ice;
  if (provider === 'coturn') return turnUrls.length > 0 && !!turnSecret;
  if (provider === 'metered') return turnUrls.length > 0 && !!metered.appName && !!metered.secretKey;
  return !!twilio.accountSid && !!twilio.authToken;
}

// coturn "TURN REST API" scheme (`use-auth-secret` + `static-auth-secret`):
// username = "<unix-expiry>:<id>", credential = base64(HMAC-SHA1(secret, username)).
// coturn mandates SHA-1 here; it is an HMAC, so SHA-1's collision weakness is
// irrelevant. The secret never leaves the server and the credential dies on its own.
function coturn(sub) {
  const expiresAt = nowSec() + env.ice.turnTtlSeconds;
  const username = `${expiresAt}:${safeId(sub)}`;
  const credential = crypto.createHmac('sha1', env.ice.turnSecret).update(username).digest('base64');
  return { servers: [{ urls: env.ice.turnUrls, username, credential }], expiresAt };
}

// Metered.ca: creates an expiring credential through their REST API.
async function metered(sub) {
  const { appName, secretKey } = env.ice.metered;
  const url = `https://${encodeURIComponent(appName)}.metered.live/api/v1/turn/credential?secretKey=${encodeURIComponent(secretKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiryInSeconds: env.ice.turnTtlSeconds, label: safeId(sub) }),
    signal: timeout(),
  });
  if (!res.ok) throw new Error(`Metered responded ${res.status}`);
  const d = await res.json();
  return { servers: [{ urls: env.ice.turnUrls, username: d.username, credential: d.password }], expiresAt: nowSec() + env.ice.turnTtlSeconds };
}

// Twilio Network Traversal Service: ephemeral token with explicit TTL.
async function twilio() {
  const { accountSid, authToken } = env.ice.twilio;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Tokens.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: `Ttl=${env.ice.turnTtlSeconds}`,
    signal: timeout(),
  });
  if (!res.ok) throw new Error(`Twilio responded ${res.status}`);
  const d = await res.json();
  const servers = (d.ice_servers ?? []).filter((s) => s.credential).map((s) => ({ urls: s.urls ?? s.url, username: s.username, credential: s.credential }));
  if (servers.length === 0) throw new Error('Twilio returned no TURN servers');
  return { servers, expiresAt: nowSec() + env.ice.turnTtlSeconds };
}

export async function issueTurnCredentials({ sub }) {
  switch (env.ice.provider) {
    case 'metered': return metered(sub);
    case 'twilio': return twilio();
    default: return coturn(sub);
  }
}
