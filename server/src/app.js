import express from 'express';
import { applySecurity } from './config/security.js';
import { iceConfigRouter } from './routes/iceConfig.js';

export function createApp() {
  const app = express();
  applySecurity(app);

  // Small body cap: this server only exchanges tiny JSON.
  app.use(express.json({ limit: '10kb' }));

  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'p2p-share-server' }));

  // Credentials and tier-dependent data must never be cached by browsers/CDNs.
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', iceConfigRouter);

  app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND' } }));
  // Never leak stack traces or internals to clients.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status === 500) console.error('[http] unexpected error', err);
    res.status(status).json({ error: { code: status === 500 ? 'INTERNAL' : 'BAD_REQUEST' } });
  });
  return app;
}
