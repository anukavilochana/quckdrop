import { env } from '../config/env.js';
import { TokenBucket } from './limiters.js';
import { MAX_PEERS, SignalingError, normalizeMagicCode } from './roomManager.js';

// Wire protocol (see docs/PROTOCOL.md). Request/response events use Socket.io
// acknowledgements and always answer { ok:true, ... } or { ok:false, error:{code,message} }.
// Whoever CALLS a pairing event gets the result via its ack; the peer that was
// already waiting gets a server-pushed 'paired' event.

const MAX_SDP_CHARS = 20_000;
const MAX_CANDIDATE_CHARS = 2_000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (msg) => new SignalingError('BAD_REQUEST', msg);

function errorBody(err) {
  if (err instanceof SignalingError) {
    return { ok: false, error: { code: err.code, message: err.message, ...(err.extra ?? {}) } };
  }
  console.error('[signaling] unexpected error', err);
  return { ok: false, error: { code: 'INTERNAL', message: 'Internal error' } };
}

const limitsFor = (tier) => ({
  maxTransferBytes: env.tiers[tier].maxTransferBytes,
  maxLinkedDevices: env.tiers[tier].maxLinkedDevices,
});

const retryError = (v) => new SignalingError('RATE_LIMITED', 'Too many attempts, slow down', { retryAfterMs: v.retryAfterMs });

// WebRTC payload whitelists: we forward only known, size-capped fields so the
// signaling channel can't be abused as an arbitrary message relay.
function buildSdp(expectedType) {
  return (p) => {
    const d = p.sdp;
    if (!isObj(d) || d.type !== expectedType || typeof d.sdp !== 'string' || d.sdp.length === 0 || d.sdp.length > MAX_SDP_CHARS) {
      throw bad(`Invalid ${expectedType} payload`);
    }
    return { sdp: { type: d.type, sdp: d.sdp } };
  };
}
function buildCandidate(p) {
  const c = p.candidate;
  if (c === null) return { candidate: null }; // end-of-candidates marker
  if (!isObj(c) || typeof c.candidate !== 'string' || c.candidate.length > MAX_CANDIDATE_CHARS) throw bad('Invalid ICE candidate');
  const out = {
    candidate: c.candidate,
    sdpMid: typeof c.sdpMid === 'string' && c.sdpMid.length <= 64 ? c.sdpMid : null,
    sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 64 ? c.sdpMLineIndex : null,
  };
  if (typeof c.usernameFragment === 'string' && c.usernameFragment.length <= 64) out.usernameFragment = c.usernameFragment;
  return { candidate: out };
}

export function registerSignalingHandlers(io, { roomManager: rm, linkStore, limiters }) {
  const emitTo = (socketId, event, payload) => io.to(socketId).emit(event, payload);
  const hostSocketId = (room) => [...room.peers].find(([, v]) => v.role === 'host')?.[0] ?? null;

  // ---- push notifications driven by RoomManager ----
  rm.on('pairing-rotated', (room) => {
    const host = hostSocketId(room);
    if (host) emitTo(host, 'pairing-token-refreshed', rm.pairingPayload(room));
  });
  rm.on('room-destroyed', ({ roomId, reason, state, peerSocketIds, linkId }) => {
    for (const id of peerSocketIds) {
      if (state === 'pending') emitTo(id, 'pairing-expired', { roomId, reason });
      else emitTo(id, 'session-closed', { roomId, reason, linkId });
    }
  });

  io.on('connection', (socket) => {
    const { ip } = socket.data;

    // Per-socket flood control. Excess packets are dropped; chronic abusers are disconnected.
    const bucket = new TokenBucket({ capacity: env.socketLimits.eventBurst, refillPerSec: env.socketLimits.eventPerSecond });
    let violations = 0;
    socket.use((packet, next) => {
      if (bucket.take()) return next();
      violations += 1;
      const ack = packet.at(-1);
      if (typeof ack === 'function') ack(errorBody(new SignalingError('RATE_LIMITED', 'Too many requests', { retryAfterMs: 1000 })));
      if (violations >= 50) socket.disconnect(true);
      return undefined;
    });

    // Wrap every handler: validation, uniform ack/error shape, no leaked stack traces.
    const on = (event, handler) => {
      socket.on(event, async (payload, ack) => {
        if (typeof payload === 'function') { ack = payload; payload = undefined; }
        try {
          if (payload !== undefined && !isObj(payload)) throw bad('Payload must be an object');
          const result = await handler(payload ?? {});
          if (typeof ack === 'function') ack({ ok: true, ...(result ?? {}) });
        } catch (err) {
          const body = errorBody(err);
          if (typeof ack === 'function') ack(body);
          else socket.emit('signaling-error', body.error); // fire-and-forget events still surface failures
        }
      });
    };

    const assertConnected = () => {
      if (!socket.connected) throw new SignalingError('DISCONNECTED', 'Socket disconnected');
    };
    const enforce = (limiter) => {
      const v = limiter.consume(ip);
      if (!v.allowed) throw retryError(v);
    };
    const guardAttempts = () => {
      const v = limiters.codeAttempts.peek(ip);
      if (!v.allowed) throw retryError(v);
    };

    async function resolveDeviceId(credential) {
      if (credential === undefined || credential === null) return { deviceId: null, rejected: false };
      const ok = isObj(credential) && (await linkStore.verifyDevice(credential.deviceId, credential.deviceSecret));
      // A stale/forged credential is never trusted; the device just gets a fresh identity.
      return ok ? { deviceId: credential.deviceId, rejected: false } : { deviceId: null, rejected: true };
    }

    async function authenticateMember(p) {
      if (typeof p.linkId !== 'string' || typeof p.deviceId !== 'string' || typeof p.deviceSecret !== 'string') throw bad('linkId, deviceId and deviceSecret are required');
      guardAttempts();
      const link = await linkStore.getLink(p.linkId);
      if (!link) throw new SignalingError('LINK_NOT_FOUND', 'This device link no longer exists');
      const isMember = p.deviceId === link.ownerDeviceId || p.deviceId === link.guestDeviceId;
      if (!isMember || !(await linkStore.verifyDevice(p.deviceId, p.deviceSecret))) {
        limiters.codeAttempts.record(ip);
        throw new SignalingError('LINK_AUTH_FAILED', 'Device could not be verified');
      }
      await linkStore.touch(link.linkId);
      assertConnected();
      return link;
    }

    function pairedPayload(room, myRole, via, linkInfo = null, linkLimitReached = false) {
      const isHost = myRole === 'host';
      const link = linkInfo?.link ?? null;
      const minted = linkInfo?.credentials?.[isHost ? 'host' : 'guest'] ?? null;
      return {
        roomId: room.id,
        role: myRole,
        initiator: isHost, // the host creates the WebRTC offer
        via,
        tier: room.tier, // the host's tier governs the session (they own the links)
        limits: limitsFor(room.tier),
        link: link
          ? {
              linkId: link.linkId,
              deviceId: isHost ? link.ownerDeviceId : link.guestDeviceId,
              ...(minted ? { deviceSecret: minted.deviceSecret } : {}), // shown exactly once
            }
          : null,
        linkLimitReached,
      };
    }

    // ---- pairing: host side ----
    on('create-pairing-session', async (p) => {
      enforce(limiters.roomCreation);
      const { deviceId, rejected } = await resolveDeviceId(p.deviceCredential);
      assertConnected();
      const room = rm.createPairingRoom({
        socketId: socket.id, ip, deviceId, persistLink: p.persistLink === true, tier: socket.data.tier,
      });
      return {
        role: 'host', tier: socket.data.tier, entitlementStatus: socket.data.entitlementStatus,
        limits: limitsFor(socket.data.tier), deviceCredentialRejected: rejected, ...rm.pairingPayload(room),
      };
    });

    on('refresh-qr-token', async () => {
      enforce(limiters.roomCreation);
      return rm.pairingPayload(rm.refreshPairing(socket.id));
    });

    // ---- pairing: guest side ----
    async function pairAsGuest(p, lookup) {
      guardAttempts();
      const { deviceId } = await resolveDeviceId(p.deviceCredential);
      assertConnected();
      let room;
      try {
        room = lookup({ socketId: socket.id, deviceId, persistLink: p.persistLink === true });
      } catch (err) {
        // Failed guesses are what brute-forcing looks like: count them per IP.
        if (err.code === 'INVALID_OR_EXPIRED_PAIRING') limiters.codeAttempts.record(ip);
        throw err;
      }
      const [hostSid, host] = [...room.peers].find(([, v]) => v.role === 'host');
      const guest = room.peers.get(socket.id);
      try {
        let linkInfo = null;
        let linkLimitReached = false;
        // A persistent link needs consent from BOTH devices (think: public computer).
        if (host.persistLink && guest.persistLink) {
          const res = await linkStore.createLink({
            ownerDeviceId: host.deviceId, guestDeviceId: deviceId, maxLinksPerOwner: env.tiers[room.tier].maxLinkedDevices,
          });
          if (res.limitReached) linkLimitReached = true;
          else if (!res.selfLink) linkInfo = res;
        }
        if (rm.getRoom(room.id) !== room) { // a peer vanished while we were awaiting the store
          if (linkInfo?.isNew) await linkStore.deleteLink(linkInfo.link.linkId);
          throw new SignalingError('SESSION_CLOSED', 'The other device disconnected');
        }
        if (linkInfo) rm.attachLink(room, linkInfo.link.linkId);
        emitTo(hostSid, 'paired', pairedPayload(room, 'host', p.via, linkInfo, linkLimitReached));
        return pairedPayload(room, 'guest', p.via, linkInfo, linkLimitReached);
      } catch (err) {
        if (!(err instanceof SignalingError && err.code === 'SESSION_CLOSED')) rm.destroyRoom(room.id, 'internal-error');
        throw err;
      }
    }

    on('pair-via-qr', (p) => pairAsGuest({ ...p, via: 'qr' }, (guest) => rm.pairWithToken(p.token, guest)));
    on('pair-via-code', (p) => pairAsGuest({ ...p, via: 'code' }, (guest) => rm.pairWithCode(normalizeMagicCode(p.code) ?? '', guest)));

    // ---- linked devices (no re-scan) ----
    on('reconnect-linked-device', async (p) => {
      const link = await authenticateMember(p);
      const { peer, replacedSocketId } = rm.registerLinkPresence({ linkId: link.linkId, deviceId: p.deviceId, socketId: socket.id });
      if (replacedSocketId) emitTo(replacedSocketId, 'presence-replaced', { linkId: link.linkId });
      if (!peer) return { status: 'waiting', linkId: link.linkId };

      const ownerSocket = p.deviceId === link.ownerDeviceId ? socket : io.sockets.sockets.get(peer.socketId);
      const room = rm.createLinkedRoom({
        linkId: link.linkId,
        ownerDeviceId: link.ownerDeviceId,
        tier: ownerSocket?.data.tier ?? 'free',
        members: [{ socketId: socket.id, deviceId: p.deviceId }, { socketId: peer.socketId, deviceId: peer.deviceId }],
      });
      emitTo(peer.socketId, 'paired', pairedPayload(room, room.peers.get(peer.socketId).role, 'link', { link }));
      return { status: 'paired', ...pairedPayload(room, room.peers.get(socket.id).role, 'link', { link }) };
    });

    // Remote logout: either member can sever the link; the other device is told live if online,
    // otherwise it learns via LINK_NOT_FOUND the next time it reconnects.
    on('unlink-device', async (p) => {
      const link = await authenticateMember(p);
      await linkStore.deleteLink(link.linkId);
      const notify = new Set(rm.dropLinkPresence(link.linkId));
      for (const room of rm.findRoomsByLink(link.linkId)) {
        for (const id of room.peers.keys()) notify.add(id);
        rm.destroyRoom(room.id, 'unlinked');
      }
      notify.delete(socket.id);
      for (const id of notify) emitTo(id, 'device-unlinked', { linkId: link.linkId });
      return { linkId: link.linkId, unlinked: true };
    });

    on('leave-session', () => {
      rm.leaveSession(socket.id);
      return {};
    });

    // ---- WebRTC signaling relay: peer is derived server-side, never client-chosen ----
    const relay = (event, build) => on(event, (p) => {
      const room = rm.getRoomOf(socket.id);
      if (!room || room.state !== 'active' || room.peers.size !== MAX_PEERS) {
        throw new SignalingError('NOT_IN_ACTIVE_SESSION', 'No active session with a peer');
      }
      const data = build(p);
      rm.chargeRelay(room, JSON.stringify(data).length);
      emitTo(rm.getPeerSocketId(socket.id), event, data);
      return {};
    });
    relay('offer', buildSdp('offer'));
    relay('answer', buildSdp('answer'));
    relay('ice-candidate', buildCandidate);

    socket.on('disconnect', () => rm.handleDisconnect(socket.id));
  });
}
