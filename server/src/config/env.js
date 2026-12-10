import 'dotenv/config';

// Fail fast: a mis-set secret or CORS origin should stop boot, not silently
// weaken the security posture in production.
const int = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Env ${name} must be an integer, got "${raw}"`);
  return n;
};
const list = (name, fallback = '') =>
  (process.env[name] ?? fallback).split(',').map((s) => s.trim()).filter(Boolean);
const secret = (name) => {
  const v = process.env[name] ?? '';
  if (v && v.length < 32) throw new Error(`${name} must be at least 32 characters`);
  return v;
};

const clientUrlValue = process.env.CLIENT_URL?.trim() || process.env.CLIENT_ORIGIN || '';
const configuredClientOrigins = clientUrlValue.split(',').map((origin) => origin.trim()).filter(Boolean);
if (configuredClientOrigins.length === 0) throw new Error('CLIENT_URL must list at least one origin');
const clientOrigins = configuredClientOrigins.map((value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('CLIENT_URL entries must be valid HTTP(S) origins');
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || url.username
    || url.password
    || url.pathname !== '/'
    || url.search
    || url.hash
    || value === '*') {
    throw new Error('CLIENT_URL entries must be exact HTTP(S) origins without paths or wildcards');
  }
  return url.origin;
});
if (new Set(clientOrigins).size !== clientOrigins.length) {
  throw new Error('CLIENT_URL must not contain duplicate origins');
}
if (process.env.NODE_ENV === 'production' && clientOrigins.some((origin) => {
  const { protocol, hostname } = new URL(origin);
  return protocol !== 'https:' && hostname !== 'localhost' && hostname !== '127.0.0.1';
})) {
  throw new Error('CLIENT_URL origins must use HTTPS in production (except localhost)');
}

const turnProvider = process.env.TURN_PROVIDER ?? 'coturn';
if (!['coturn', 'metered', 'twilio'].includes(turnProvider)) {
  throw new Error('TURN_PROVIDER must be one of: coturn, metered, twilio');
}

export const env = Object.freeze({
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: int('PORT', 3001),
  clientOrigins,
  // Number of reverse-proxy hops in front of this server (0 = none). Used for
  // both Express and the Socket.io IP-based limiters so rate limits can't be
  // dodged by spoofing X-Forwarded-For.
  trustProxyHops: int('TRUST_PROXY_HOPS', 0),

  pairing: {
    ttlSeconds: int('PAIRING_TTL_SECONDS', 30),
    maxRotations: int('PAIRING_MAX_ROTATIONS', 10),
    maxPendingPerIp: int('MAX_PENDING_ROOMS_PER_IP', 5),
    maxPendingGlobal: int('MAX_PENDING_ROOMS_GLOBAL', 10_000),
  },
  rateLimit: {
    windowMs: int('RATE_LIMIT_WINDOW_MS', 60_000),
    max: int('RATE_LIMIT_MAX', 120),
    tokenWindowMs: int('TOKEN_RATE_LIMIT_WINDOW_MS', 60_000),
    tokenMax: int('TOKEN_RATE_LIMIT_MAX', 20),
  },
  socketLimits: {
    connectionWindowMs: int('CONNECTION_RATE_LIMIT_WINDOW_MS', 60_000),
    connectionMax: int('CONNECTION_RATE_LIMIT_MAX', 60),
    codeAttemptWindowMs: int('CODE_ATTEMPT_WINDOW_MS', 300_000),
    codeAttemptMax: int('CODE_MAX_FAILED_ATTEMPTS', 5),
    eventBurst: int('SOCKET_EVENT_BURST', 100),
    eventPerSecond: int('SOCKET_EVENTS_PER_SECOND', 20),
  },
  signaling: {
    maxMessagesPerSession: int('SIGNALING_MAX_MESSAGES', 300),
    maxBytesPerSession: int('SIGNALING_MAX_BYTES', 1_048_576),
  },
  links: { idleTtlDays: int('LINK_IDLE_TTL_DAYS', 30) },

  // HMAC key used to verify Pro entitlement tokens (minted by Phase 5 billing).
  entitlementSecret: secret('ENTITLEMENT_SECRET'),

  ice: {
    stunUrls: list('STUN_URLS'),
    turnUrls: list('TURN_URLS'),
    turnSecret: secret('TURN_SHARED_SECRET'),
    // Hard-capped at 10 minutes by AGENTS.md (never longer-lived credentials).
    turnTtlSeconds: Math.min(Math.max(int('TURN_CREDENTIAL_TTL_SECONDS', 600), 60), 600),
    provider: turnProvider,
    metered: { appName: process.env.METERED_APP_NAME ?? '', secretKey: process.env.METERED_SECRET_KEY ?? '' },
    twilio: { accountSid: process.env.TWILIO_ACCOUNT_SID ?? '', authToken: process.env.TWILIO_AUTH_TOKEN ?? '' },
  },
  tiers: {
    free: { maxTransferBytes: int('FREE_MAX_TRANSFER_BYTES', 1_073_741_824), maxLinkedDevices: int('FREE_MAX_LINKED_DEVICES', 1) },
    pro: { maxTransferBytes: int('PRO_MAX_TRANSFER_BYTES', 10_737_418_240), maxLinkedDevices: int('PRO_MAX_LINKED_DEVICES', 5) },
  },
});
