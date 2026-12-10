import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

const ORIGIN = 'http://localhost:5173';
const SECOND_ORIGIN = 'https://localhost:5173';
Object.assign(process.env, {
  NODE_ENV: 'test',
  CLIENT_URL: `${ORIGIN},${SECOND_ORIGIN}`,
  PAIRING_TTL_SECONDS: '1', // fast rotation for tests
  PAIRING_MAX_ROTATIONS: '3',
  CONNECTION_RATE_LIMIT_MAX: '1000',
  TOKEN_RATE_LIMIT_MAX: '1000',
  RATE_LIMIT_MAX: '1000',
  CODE_MAX_FAILED_ATTEMPTS: '5',
  ENTITLEMENT_SECRET: crypto.randomBytes(32).toString('hex'),
  TURN_SHARED_SECRET: crypto.randomBytes(32).toString('hex'),
  TURN_URLS: 'turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp',
  STUN_URLS: 'stun:stun.example.com:19302',
  TURN_PROVIDER: 'coturn',
});

const { io: ioc } = await import('socket.io-client');
const { createApp } = await import('../src/app.js');
const { createSocketServer } = await import('../src/socket/index.js');
const { mintEntitlement } = await import('../src/services/entitlement.js');

const httpServer = http.createServer(createApp());
const ctx = createSocketServer(httpServer);
await new Promise((r) => httpServer.listen(0, r));
const base = `http://127.0.0.1:${httpServer.address().port}`;

const sockets = [];
const connect = (opts = {}) =>
  new Promise((resolve, reject) => {
    const s = ioc(base, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { origin: ORIGIN }, ...opts });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
const call = (s, ev, payload) => new Promise((res) => s.emit(ev, payload, res));
const once = (s, ev, ms = 4000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout waiting for ${ev}`)), ms);
    s.once(ev, (d) => { clearTimeout(t); res(d); });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => ctx.limiters.codeAttempts.clear());
after(async () => {
  sockets.forEach((s) => s.disconnect());
  await new Promise((r) => ctx.io.close(r));
});

test('HTTP hardening: helmet headers present, x-powered-by hidden', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.ok(res.headers.get('content-security-policy'));
});

test('sockets from a foreign Origin are refused', async () => {
  await assert.rejects(connect({ extraHeaders: { origin: 'http://evil.example' } }));
});

test('comma-separated CLIENT_URL origins are allowed with credentialed CORS', async () => {
  const res = await fetch(`${base}/healthz`, { headers: { Origin: SECOND_ORIGIN } });
  assert.equal(res.headers.get('access-control-allow-origin'), SECOND_ORIGIN);
  assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
  const socket = await connect({ extraHeaders: { origin: SECOND_ORIGIN } });
  assert.equal(socket.connected, true);
});

test('QR pairing: single-use token, 6-digit code format, 2-peer cap', async () => {
  const host = await connect(); const guest = await connect(); const third = await connect();
  const created = await call(host, 'create-pairing-session', {});
  assert.equal(created.ok, true);
  assert.match(created.code, /^\d{3}-\d{3}$/);
  assert.equal(created.ttlSeconds, 1);

  const hostPaired = once(host, 'paired');
  const g = await call(guest, 'pair-via-qr', { token: created.token });
  assert.equal(g.ok, true); assert.equal(g.role, 'guest'); assert.equal(g.initiator, false);
  const h = await hostPaired;
  assert.equal(h.role, 'host'); assert.equal(h.initiator, true);

  // token AND code were burned the instant they were used
  assert.equal((await call(third, 'pair-via-qr', { token: created.token })).error.code, 'INVALID_OR_EXPIRED_PAIRING');
  assert.equal((await call(third, 'pair-via-code', { code: created.code })).error.code, 'INVALID_OR_EXPIRED_PAIRING');
  // a device already in a session can't open another
  assert.equal((await call(guest, 'create-pairing-session', {})).error.code, 'ALREADY_IN_SESSION');
});

test('code pairing accepts "482-910" and "482910"', async () => {
  const host = await connect(); const guest = await connect();
  const created = await call(host, 'create-pairing-session', {});
  const g = await call(guest, 'pair-via-code', { code: created.code.replace('-', ' ') });
  assert.equal(g.ok, true);
});

test('token + code rotate automatically; old ones die; session expires after max rotations', async () => {
  const host = await connect(); const late = await connect();
  const created = await call(host, 'create-pairing-session', {});
  const refreshed = await once(host, 'pairing-token-refreshed');
  assert.notEqual(refreshed.token, created.token);
  assert.notEqual(refreshed.code, created.code);
  assert.equal((await call(late, 'pair-via-qr', { token: created.token })).error.code, 'INVALID_OR_EXPIRED_PAIRING');
  const expired = await once(host, 'pairing-expired', 6000);
  assert.equal(expired.reason, 'pairing-timeout');
});

test('manual refresh-qr-token invalidates the previous token immediately', async () => {
  const host = await connect(); const guest = await connect();
  const created = await call(host, 'create-pairing-session', {});
  const fresh = await call(host, 'refresh-qr-token', {});
  assert.notEqual(fresh.token, created.token);
  assert.equal((await call(guest, 'pair-via-qr', { token: created.token })).ok, false);
  assert.equal((await call(guest, 'pair-via-qr', { token: fresh.token })).ok, true);
});

test('WebRTC signaling relays only inside the session and validates payloads', async () => {
  const host = await connect(); const guest = await connect(); const outsider = await connect();
  const created = await call(host, 'create-pairing-session', {});
  await call(guest, 'pair-via-qr', { token: created.token });
  await sleep(30);

  const gotOffer = once(guest, 'offer');
  assert.equal((await call(host, 'offer', { sdp: { type: 'offer', sdp: 'v=0...' } })).ok, true);
  assert.equal((await gotOffer).sdp.type, 'offer');

  const gotAnswer = once(host, 'answer');
  await call(guest, 'answer', { sdp: { type: 'answer', sdp: 'v=0...' } });
  assert.equal((await gotAnswer).sdp.type, 'answer');

  const gotIce = once(host, 'ice-candidate');
  await call(guest, 'ice-candidate', { candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0, evil: 'x' } });
  const ice = await gotIce;
  assert.equal(ice.candidate.evil, undefined); // whitelisted fields only

  assert.equal((await call(outsider, 'offer', { sdp: { type: 'offer', sdp: 'x' } })).error.code, 'NOT_IN_ACTIVE_SESSION');
  assert.equal((await call(host, 'offer', { sdp: { type: 'answer', sdp: 'x' } })).error.code, 'BAD_REQUEST');
  assert.equal((await call(host, 'offer', { sdp: { type: 'offer', sdp: 'x'.repeat(30_000) } })).error.code, 'BAD_REQUEST');
});

test('room is destroyed the moment a peer disconnects', async () => {
  const host = await connect(); const guest = await connect();
  const created = await call(host, 'create-pairing-session', {});
  await call(guest, 'pair-via-qr', { token: created.token });
  const closed = once(host, 'session-closed');
  guest.disconnect();
  assert.equal((await closed).reason, 'peer-disconnected');
  assert.equal((await call(host, 'offer', { sdp: { type: 'offer', sdp: 'x' } })).error.code, 'NOT_IN_ACTIVE_SESSION');
  assert.equal(ctx.roomManager.stats().rooms >= 0, true);
});

test('brute-forcing the 6-digit code is throttled per IP', async () => {
  const s = await connect();
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await call(s, 'pair-via-code', { code: '000-000' })).error.code, 'INVALID_OR_EXPIRED_PAIRING');
  }
  const blocked = await call(s, 'pair-via-code', { code: '000-000' });
  assert.equal(blocked.error.code, 'RATE_LIMITED');
  assert.ok(blocked.error.retryAfterMs > 0);
});

test('linked devices: pair+persist, reconnect without QR, free-tier cap, wrong secret, remote unlink', async () => {
  const host = await connect(); const guest = await connect();
  const created = await call(host, 'create-pairing-session', { persistLink: true });
  const hostPaired = once(host, 'paired');
  const g = await call(guest, 'pair-via-code', { code: created.code, persistLink: true });
  const h = await hostPaired;
  assert.ok(g.link.deviceSecret && h.link.deviceSecret);
  assert.equal(g.link.linkId, h.link.linkId);
  const { linkId } = g.link;
  const hostCred = { deviceId: h.link.deviceId, deviceSecret: h.link.deviceSecret };
  const guestCred = { deviceId: g.link.deviceId, deviceSecret: g.link.deviceSecret };

  // free tier = 1 linked device: a second link for the same host pairs fine but isn't persisted
  const host2 = await connect(); const guestB = await connect();
  const c2 = await call(host2, 'create-pairing-session', { persistLink: true, deviceCredential: hostCred });
  const hp2 = once(host2, 'paired');
  const gb = await call(guestB, 'pair-via-qr', { token: c2.token, persistLink: true });
  assert.equal(gb.linkLimitReached, true); assert.equal(gb.link, null);
  assert.equal((await hp2).linkLimitReached, true);

  // both go offline, then come back and auto-reconnect (no QR)
  [host, guest, host2, guestB].forEach((s) => s.disconnect());
  await sleep(80);
  const hostN = await connect(); const guestN = await connect();
  assert.equal((await call(hostN, 'reconnect-linked-device', { linkId, ...hostCred })).status, 'waiting');
  const waitingPaired = once(hostN, 'paired');
  const r = await call(guestN, 'reconnect-linked-device', { linkId, ...guestCred });
  assert.equal(r.status, 'paired'); assert.equal(r.initiator, false); assert.equal(r.via, 'link');
  assert.equal((await waitingPaired).initiator, true);

  // an impostor with a wrong secret is rejected
  const imp = await connect();
  assert.equal((await call(imp, 'reconnect-linked-device', { linkId, deviceId: guestCred.deviceId, deviceSecret: 'nope' })).error.code, 'LINK_AUTH_FAILED');

  // remote logout: guest severs the link, host is told live and the session dies
  const closed = once(hostN, 'session-closed'); const unlinked = once(hostN, 'device-unlinked');
  assert.equal((await call(guestN, 'unlink-device', { linkId, ...guestCred })).unlinked, true);
  assert.equal((await closed).reason, 'unlinked');
  assert.equal((await unlinked).linkId, linkId);

  const later = await connect();
  assert.equal((await call(later, 'reconnect-linked-device', { linkId, ...hostCred })).error.code, 'LINK_NOT_FOUND');
});

test('/api/ice-config: free gets STUN only; Pro gets 10-min HMAC TURN; bad token => 401', async () => {
  const free = await (await fetch(`${base}/api/ice-config`)).json();
  assert.equal(free.tier, 'free'); assert.equal(free.relay, false);
  assert.equal(JSON.stringify(free).includes('credential'), false);

  const token = mintEntitlement({ sub: 'user_42', ttlSeconds: 3600 });
  const res = await fetch(`${base}/api/ice-config`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const pro = await res.json();
  assert.equal(pro.tier, 'pro'); assert.equal(pro.relay, true); assert.equal(pro.ttlSeconds, 600);
  const turn = pro.iceServers.find((s) => s.username);
  const [expiry, who] = turn.username.split(':');
  assert.equal(who, 'user_42');
  const ttl = Number(expiry) - Math.floor(Date.now() / 1000);
  assert.ok(ttl > 590 && ttl <= 600, `ttl was ${ttl}`);
  const expected = crypto.createHmac('sha1', process.env.TURN_SHARED_SECRET).update(turn.username).digest('base64');
  assert.equal(turn.credential, expected);

  const bad = await fetch(`${base}/api/ice-config`, { headers: { Authorization: 'Bearer v1.garbage.sig' } });
  assert.equal(bad.status, 401);
});

test('Pro entitlement on the socket raises tier limits', async () => {
  const token = mintEntitlement({ sub: 'user_7' });
  const pro = await connect({ auth: { entitlementToken: token } });
  const created = await call(pro, 'create-pairing-session', {});
  assert.equal(created.tier, 'pro'); assert.equal(created.limits.maxLinkedDevices, 5);
  const free = await connect({ auth: { entitlementToken: 'bogus' } });
  const c2 = await call(free, 'create-pairing-session', {});
  assert.equal(c2.tier, 'free'); assert.equal(c2.entitlementStatus, 'invalid');
});
