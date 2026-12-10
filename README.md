# Quickdrop

Browser-based file and clipboard sharing over WebRTC. The Vercel client does not need this repository's `server/` folder or a `VITE_SERVER_URL`.

## Quick start
```bash
npm install --prefix client
npm run dev --prefix client
```

## Vercel deployment

- Import this repository into Vercel and set the project root to `client/`.
- Use `npm run build` as the build command and `dist` as the output directory.
- No Vercel environment variables or separately hosted backend are required.
- Pairing uses PeerJS's public cloud signaling service. File and clipboard payloads use an encrypted WebRTC data channel; PeerJS does not provide a TURN relay, so some restrictive networks may prevent direct connections.
- QR pairing has a random 256-bit secret in the URL fragment. Manual six-digit pairing derives its key with PBKDF2, but the code has only one million possibilities; prefer QR pairing for sensitive transfers.
- PeerJS exposes the short-lived peer ID to its signaling service. The signaling provider and STUN servers may learn connection metadata such as IP addresses, but application payloads are encrypted end-to-end.
- Linked-device persistence and remote logout are not provided by this backend-free client.
- For local mobile camera testing over Wi-Fi, set `VITE_HTTPS=true` in `client/.env` and trust the local development certificate on both devices.

## Development

The client requires Node.js 20.19 or newer:

```bash
npm install --prefix client
npm run dev --prefix client
```

For production deployment, connect the repository directly to Vercel with `client/` as the project root.
