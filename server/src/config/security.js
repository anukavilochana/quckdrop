import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { env } from './env.js';

// Strict allow-list. Requests with no Origin header (curl, same-origin GETs,
// server-to-server) pass CORS because CORS only protects *browsers*; they get
// no special privileges since this API uses bearer tokens, never cookies.
const corsMiddleware = cors({
  origin: (origin, cb) => cb(null, !origin || env.clientOrigins.includes(origin)),
  credentials: true,
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600,
});

// Baseline limiter for every HTTP route (DDoS / scraping dampener).
const globalLimiter = rateLimit({
  windowMs: env.rateLimit.windowMs,
  limit: env.rateLimit.max,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

// Tighter limiter for token-issuing HTTP routes (ICE/TURN credentials).
// Socket.io room creation is limited separately in socket/limiters.js because
// WebSocket traffic never passes through Express middleware.
export const sensitiveLimiter = rateLimit({
  windowMs: env.rateLimit.tokenWindowMs,
  limit: env.rateLimit.tokenMax,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

export function applySecurity(app) {
  // Real client IP matters for rate limiting behind Nginx/Cloudflare; trust
  // exactly the configured number of hops and nothing more.
  if (env.trustProxyHops > 0) app.set('trust proxy', env.trustProxyHops);
  app.disable('x-powered-by');
  app.use(helmet({ referrerPolicy: { policy: 'no-referrer' } }));
  app.use(corsMiddleware);
  app.use(globalLimiter);
}

// engine.io `allowRequest` hook. Browsers do NOT enforce CORS on WebSocket
// upgrades, so we validate Origin ourselves to block cross-site WebSocket
// hijacking. Real browsers always send Origin on a WS upgrade, so in
// production a WS upgrade without one is refused.
export function allowSocketRequest(req, cb) {
  const origin = req.headers.origin;
  if (origin && !env.clientOrigins.includes(origin)) return cb('Origin not allowed', false);
  if (!origin && env.isProd) {
    const query = req.url?.split('?')[1] ?? '';
    const transport = new URLSearchParams(query).get('transport');
    if (transport === 'websocket') return cb('Origin required', false);
  }
  return cb(null, true);
}
