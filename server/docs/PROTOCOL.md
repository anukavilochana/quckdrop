# Signaling protocol (Phase 1)

All request events use Socket.io acks: `{ ok:true, ... }` or `{ ok:false, error:{ code, message } }`.
The caller gets the result via its ack; the peer already waiting gets a server-pushed `paired` event.
Fire-and-forget events (no ack) report failures via `signaling-error`.

Connect with `io(url, { auth: { entitlementToken? } })`. Bad/expired token => treated as Free (`entitlementStatus:'invalid'`).

## Client -> server
| Event | Payload | Result |
|---|---|---|
| `create-pairing-session` | `{ persistLink?, deviceCredential? }` | `{ roomId, token, code:"482-910", expiresAt, expiresInMs, ttlSeconds, tier, limits }` |
| `refresh-qr-token` | `{}` | fresh `{ token, code, ... }`, old pair dead |
| `pair-via-qr` | `{ token, persistLink?, deviceCredential? }` | `paired` payload |
| `pair-via-code` | `{ code, persistLink?, deviceCredential? }` | `paired` payload |
| `reconnect-linked-device` | `{ linkId, deviceId, deviceSecret }` | `{ status:'waiting' }` or `{ status:'paired', ... }` |
| `unlink-device` | `{ linkId, deviceId, deviceSecret }` | `{ unlinked:true }` |
| `leave-session` | `{}` | `{}` |
| `offer` / `answer` | `{ sdp:{type,sdp} }` | relayed to the peer only |
| `ice-candidate` | `{ candidate:{candidate,sdpMid,sdpMLineIndex} \| null }` | relayed to the peer only |

`paired` payload: `{ roomId, role:'host'|'guest', initiator, via:'qr'|'code'|'link', tier, limits, link, linkLimitReached }`.
`link` = `{ linkId, deviceId, deviceSecret? }`; `deviceSecret` appears ONCE, only when newly minted. Store it client-side.
The host (`initiator:true`) creates the WebRTC offer. A persistent link requires `persistLink:true` from BOTH devices.

## Server -> client pushes
`pairing-token-refreshed` (every 30s while unpaired) · `pairing-expired` · `paired` · `session-closed {reason}`
(`peer-disconnected` | `peer-left` | `unlinked`) · `device-unlinked {linkId}` · `presence-replaced {linkId}` · `signaling-error`.

## Error codes
`BAD_REQUEST` `RATE_LIMITED{retryAfterMs}` `INVALID_OR_EXPIRED_PAIRING` `ALREADY_IN_SESSION` `ROOM_FULL`
`NO_PENDING_SESSION` `PAIRING_EXPIRED` `TOO_MANY_PENDING_SESSIONS` `LINK_NOT_FOUND` `LINK_AUTH_FAILED`
`NOT_IN_ACTIVE_SESSION` `SIGNALING_BUDGET_EXCEEDED` `SESSION_CLOSED` `SERVER_BUSY` `INTERNAL`

## Zero-knowledge reminder
The server never sees the AES-GCM key. The client generates it, puts it in the URL fragment of the QR
(`#token=<token>&key=<key>`), and stores it locally for linked devices. Server state is tokens, ids and hashes only.
