# P2P Share

Zero-knowledge, browser-based P2P file & clipboard sharing (WebRTC `RTCDataChannel`).
Put your `AGENTS.md` at the repo root next to this file.

## Quick start
```bash
npm run install:all
cp server/.env.example server/.env
cp client/.env.example client/.env
npm run dev          # server :3001 + client :5173
```

## Vercel + Render environment

- **Vercel**: set the project root to `client/`, build command to `npm run build`, and output directory to `dist`. Set `VITE_SERVER_URL` to the Render backend's HTTPS origin (for example, `https://quick-drop-api.onrender.com`). `VITE_*` values are public browser configuration; never put secrets in them.
- **Render**: set the service root to `server/`, start command to `npm start`, and `NODE_ENV=production`. Set `CLIENT_URL` to a comma-separated list of exact frontend origins, such as `https://your-app.vercel.app`. Add `ENTITLEMENT_SECRET` and `TURN_SHARED_SECRET` only in Render's environment settings when those features are configured; each must be a random value of at least 32 characters.
- Render supplies `PORT`. Set `TRUST_PROXY_HOPS=1` for the Render proxy. Configure `TURN_URLS` and a matching TURN provider secret on the backend if testing networks that block direct P2P. The server issues only short-lived TURN credentials.

## Phase plan
1. **Signaling & pairing**: Socket.io rooms, 30s rotating QR token + 6-digit code, single-use invalidation, token rate limiting, `#secretKey` fragment generation.
2. **Crypto + WebRTC link**: AES-GCM (Web Crypto) layer, `RTCPeerConnection` negotiation, encrypted control channel.
3. **File transfer engine**: 64KB chunking, `bufferedAmount` backpressure, Wake Lock, Accept/Decline consent, Blob / File System Access API saving, `fflate` folder zipping.
4. **Live clipboard + safety UI**: encrypted clipboard sync, executable-file red warnings, minimalist responsive UI, QR scanner.
5. **SaaS layer**: tier limits (Free/Pro), HMAC short-lived TURN credentials, device-link caps, PWA hardening, deployment.

## Status
- **Phase 1 (done):** hardened signaling backend. Tests: `cd server && npm test`. Protocol: `server/docs/PROTOCOL.md`.
  Dev Pro token: `cd server && npm run mint:pro -- <userId> <days>` (needs `ENTITLEMENT_SECRET`).
