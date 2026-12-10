# AGENTS.md — Production System Architecture & Security Mandates

## 1. Product Vision & Architecture
We are building a production-grade, ultra-clean, browser-based Peer-to-Peer (P2P) real-time file and clipboard sharing SaaS (combining Apple AirDrop's simplicity with WhatsApp Web's seamless device linking).
- **Cross-Platform Web Only:** Must work seamlessly across Windows, Linux, macOS, Android, and iOS Safari/Chrome via responsive PWA design.
- **Zero-Knowledge P2P Core:** Files and clipboard payloads travel directly between devices via WebRTC `RTCDataChannel`. The backend NEVER stores or sees user files or encryption keys.
- **Monetization Ready (Freemium):** Free tier uses direct P2P/STUN (up to 1GB per transfer, 1 linked device). Pro tier unlocks TURN relay bandwidth (bypassing Campus/Public Wi-Fi AP isolation & cross-network limits), 10GB+ transfers, and up to 5 linked devices.

## 2. Tech Stack
- **Frontend (`client/`):** React (Vite), Tailwind CSS, Lucide Icons, `qrcode.react`, `html5-qrcode`, `fflate` (fast client-side folder zipping), WebRTC (`RTCPeerConnection`, `RTCDataChannel`), Web Crypto API (AES-GCM), Screen Wake Lock API, `vite-plugin-pwa`.
- **Backend (`server/`):** Node.js, Express, Socket.io, `helmet`, `cors`, `express-rate-limit`, Node `crypto`.

## 3. Non-Negotiable Security Mandates
1. **Zero-Knowledge URL Fragment Key (`#`):** Encryption keys (`#secretKey=...`) must ONLY exist in the URL hash fragment so browsers never transmit them to the Node.js server. All clipboard messages and file metadata are encrypted client-side using Web Crypto API (AES-GCM).
2. **WhatsApp Web Style Dynamic QR & 6-Digit Code:** Pairing QR tokens and 6-digit magic codes must auto-refresh every **30 seconds** and invalidate immediately upon use or expiration.
3. **Executable File Risk Warnings:** If an incoming file has an executable extension (`.exe`, `.apk`, `.bat`, `.sh`, `.msi`, `.dmg`, `.scr`), the receiver UI MUST display a prominent red security warning before allowing download.
4. **Explicit Consent & Safe Download:** Never auto-download incoming files. Require explicit "Accept / Decline" confirmation. Save incoming streams via `Blob` / File System Access API—never render untrusted HTML/SVG inline.
5. **Backend Hardening:** Enforce `helmet`, strict CORS, IP rate limiting on room/token generation, and Socket.io buffer caps (`maxHttpBufferSize: 1e5`).
6. **Dynamic TURN Credentials:** Never hardcode TURN server credentials in the frontend. Serve short-lived (10-minute TTL) HMAC-generated TURN credentials from the backend only for Pro/verified sessions.

## 4. Browser Edge-Case & Performance Engineering
1. **64KB Chunking + Backpressure:** Slice files into 64KB (`65536` bytes) chunks and throttle sending using `dataChannel.bufferedAmount` and `bufferedAmountLowThreshold` so mobile browsers never crash from RAM exhaustion.
2. **Screen Wake Lock:** Acquire `navigator.wakeLock.request('screen')` during active transfers so iOS/Android devices do not sleep and kill the WebRTC connection mid-transfer.
3. **Folder Auto-Zip Streaming:** When a user drops a folder or multiple files at once, compress them on-the-fly in the browser using `fflate` into a single `.zip` stream for reliable mobile downloads.

## 5. Coding & Collaboration Standards
- Write clean, modular ES6+ JavaScript with clear comments explaining *why* WebRTC, crypto, and buffer controls are implemented.
- Never leave `// TODO` placeholders in core security, chunking, or pairing flows.
- Keep the UI ultra-minimalist, distraction-free, and responsive (mobile-first + desktop drag-and-drop).