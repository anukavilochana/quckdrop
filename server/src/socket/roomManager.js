import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { env } from '../config/env.js';

// Pure in-memory session state. It owns every invariant that matters for
// security so the socket layer can stay thin:
//   * pairing secrets come from crypto.randomBytes / crypto.randomInt (never Math.random)
//   * tokens and codes are SINGLE-USE and burned the instant they are consumed
//   * a session never holds more than MAX_PEERS sockets
//   * a room dies as soon as any peer disconnects
// Events emitted: 'pairing-rotated' (room), 'room-destroyed' ({roomId, reason, state, peerSocketIds, linkId}).

export const MAX_PEERS = 2;
const MAX_WAITING_LINKS_PER_SOCKET = 5;

export class SignalingError extends Error {
  constructor(code, message = code, extra = undefined) {
    super(message);
    this.name = 'SignalingError';
    this.code = code;
    this.extra = extra;
  }
}

export const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');

// crypto.randomInt is uniform (no modulo bias), unlike Math.random() or `% 1e6` on raw bytes.
export const generateMagicCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
export const formatMagicCode = (raw) => `${raw.slice(0, 3)}-${raw.slice(3)}`; // "482-910"

export function normalizeMagicCode(input) {
  if (typeof input !== 'string' || input.length > 16) return null;
  const digits = input.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

export class RoomManager extends EventEmitter {
  #rooms = new Map(); // roomId -> room
  #tokenIndex = new Map(); // pairing token -> roomId
  #codeIndex = new Map(); // raw 6-digit code -> roomId
  #socketRoom = new Map(); // socketId -> roomId (a socket is in at most ONE session)
  #pendingByIp = new Map();
  #pendingCount = 0;
  #presence = new Map(); // linkId -> Map(deviceId -> socketId)  (linked devices waiting for their peer)
  #socketLinks = new Map(); // socketId -> Set(linkId)
  #cfg;

  constructor(overrides = {}) {
    super();
    this.#cfg = {
      ttlMs: (overrides.pairingTtlSeconds ?? env.pairing.ttlSeconds) * 1000,
      maxRotations: overrides.maxRotations ?? env.pairing.maxRotations,
      maxPendingPerIp: overrides.maxPendingPerIp ?? env.pairing.maxPendingPerIp,
      maxPendingGlobal: overrides.maxPendingGlobal ?? env.pairing.maxPendingGlobal,
      relayMaxMessages: env.signaling.maxMessagesPerSession,
      relayMaxBytes: env.signaling.maxBytesPerSession,
    };
  }

  // ---------- lookups ----------
  getRoom(roomId) { return this.#rooms.get(roomId) ?? null; }
  getRoomOf(socketId) { return this.#rooms.get(this.#socketRoom.get(socketId)) ?? null; }
  getPeerSocketId(socketId) {
    const room = this.getRoomOf(socketId);
    if (!room) return null;
    for (const id of room.peers.keys()) if (id !== socketId) return id;
    return null;
  }
  findRoomsByLink(linkId) {
    return [...this.#rooms.values()].filter((r) => r.linkId === linkId);
  }
  stats() {
    return { rooms: this.#rooms.size, pending: this.#pendingCount, tokens: this.#tokenIndex.size, codes: this.#codeIndex.size };
  }

  // ---------- pairing sessions (QR / 6-digit code) ----------
  createPairingRoom({ socketId, ip, deviceId = null, persistLink = false, tier = 'free' }) {
    if (this.#socketRoom.has(socketId)) throw new SignalingError('ALREADY_IN_SESSION', 'Leave your current session first');
    if ((this.#pendingByIp.get(ip) ?? 0) >= this.#cfg.maxPendingPerIp) {
      throw new SignalingError('TOO_MANY_PENDING_SESSIONS', 'Too many open pairing sessions from this network');
    }
    if (this.#pendingCount >= this.#cfg.maxPendingGlobal) throw new SignalingError('SERVER_BUSY', 'Server is busy, try again shortly');

    this.clearPresence(socketId); // a device creating a QR is not "waiting" on links anymore
    const room = {
      id: `room_${randomId()}`, // 128-bit unguessable
      state: 'pending',
      kind: 'pairing',
      tier,
      persistLink,
      hostIp: ip,
      peers: new Map([[socketId, { role: 'host', deviceId, persistLink }]]),
      token: null, code: null, expiresAt: null, timer: null, rotations: 0,
      counted: true, linkId: null, createdAt: Date.now(), relayCount: 0, relayBytes: 0,
    };
    this.#rooms.set(room.id, room);
    this.#socketRoom.set(socketId, room.id);
    this.#pendingCount += 1;
    this.#pendingByIp.set(ip, (this.#pendingByIp.get(ip) ?? 0) + 1);
    try {
      this.#issuePairing(room);
    } catch (err) {
      this.destroyRoom(room.id, 'internal-error');
      throw err;
    }
    return room;
  }

  pairingPayload(room) {
    return {
      roomId: room.id,
      token: room.token,
      code: formatMagicCode(room.code),
      expiresAt: room.expiresAt,
      expiresInMs: Math.max(0, room.expiresAt - Date.now()), // lets clients draw a countdown without clock sync
      ttlSeconds: this.#cfg.ttlMs / 1000,
      rotation: room.rotations,
      maxRotations: this.#cfg.maxRotations,
    };
  }

  /** Host asks for a fresh QR/code now (e.g. tab was backgrounded). */
  refreshPairing(socketId) {
    const room = this.getRoomOf(socketId);
    if (!room || room.state !== 'pending' || room.peers.get(socketId)?.role !== 'host') {
      throw new SignalingError('NO_PENDING_SESSION', 'No pending pairing session to refresh');
    }
    if (room.rotations >= this.#cfg.maxRotations) throw new SignalingError('PAIRING_EXPIRED', 'Pairing session expired, create a new one');
    this.#issuePairing(room);
    return room;
  }

  pairWithToken(token, guest) {
    return this.#pairVia(this.#tokenIndex, typeof token === 'string' ? token : '', guest);
  }
  pairWithCode(rawCode, guest) {
    return this.#pairVia(this.#codeIndex, typeof rawCode === 'string' ? rawCode : '', guest);
  }

  #pairVia(index, key, guest) {
    if (this.#socketRoom.has(guest.socketId)) throw new SignalingError('ALREADY_IN_SESSION', 'Leave your current session first');
    const room = this.#rooms.get(index.get(key));
    // One generic error for unknown / expired / already-used: no oracle for attackers.
    if (!room || room.state !== 'pending' || room.expiresAt <= Date.now()) {
      throw new SignalingError('INVALID_OR_EXPIRED_PAIRING', 'Code or QR is invalid or has expired');
    }
    if (room.peers.size >= MAX_PEERS) throw new SignalingError('ROOM_FULL', 'This session already has two devices');

    // SINGLE USE: burn token + code + timer before anything else can happen.
    this.#clearPairing(room);
    room.token = null; room.code = null; room.expiresAt = null;
    this.#dropPending(room);
    room.state = 'active';
    room.activatedAt = Date.now();
    room.peers.set(guest.socketId, { role: 'guest', deviceId: guest.deviceId ?? null, persistLink: guest.persistLink === true });
    this.#socketRoom.set(guest.socketId, room.id);
    this.clearPresence(guest.socketId);
    return room;
  }

  attachLink(room, linkId) { room.linkId = linkId; }

  #issuePairing(room) {
    this.#clearPairing(room);
    let raw = null;
    for (let i = 0; i < 50 && !raw; i += 1) {
      const candidate = generateMagicCode();
      if (!this.#codeIndex.has(candidate)) raw = candidate; // codes are unique across live sessions
    }
    if (!raw) throw new SignalingError('SERVER_BUSY', 'Server is busy, try again shortly');
    room.token = randomId(16);
    room.code = raw;
    room.expiresAt = Date.now() + this.#cfg.ttlMs;
    room.rotations += 1;
    this.#tokenIndex.set(room.token, room.id);
    this.#codeIndex.set(room.code, room.id);
    room.timer = setTimeout(() => this.#onPairingTimeout(room.id), this.#cfg.ttlMs);
    room.timer.unref();
  }

  #clearPairing(room) {
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    if (room.token) this.#tokenIndex.delete(room.token);
    if (room.code) this.#codeIndex.delete(room.code);
  }

  // Every 30s an unpaired session gets a brand-new token+code (the old pair is dead).
  // After maxRotations the session itself dies so abandoned tabs don't live forever.
  #onPairingTimeout(roomId) {
    const room = this.#rooms.get(roomId);
    if (!room || room.state !== 'pending') return;
    if (room.rotations >= this.#cfg.maxRotations) {
      this.destroyRoom(roomId, 'pairing-timeout');
      return;
    }
    this.#issuePairing(room);
    this.emit('pairing-rotated', room);
  }

  #dropPending(room) {
    if (!room.counted) return;
    room.counted = false;
    this.#pendingCount -= 1;
    const n = (this.#pendingByIp.get(room.hostIp) ?? 1) - 1;
    if (n <= 0) this.#pendingByIp.delete(room.hostIp);
    else this.#pendingByIp.set(room.hostIp, n);
  }

  // ---------- linked-device reconnection ----------
  /** Mark an authenticated linked device as online. Returns the waiting peer, if any. */
  registerLinkPresence({ linkId, deviceId, socketId }) {
    if (this.#socketRoom.has(socketId)) throw new SignalingError('ALREADY_IN_SESSION', 'Leave your current session first');
    const links = this.#socketLinks.get(socketId) ?? new Set();
    if (!links.has(linkId) && links.size >= MAX_WAITING_LINKS_PER_SOCKET) {
      throw new SignalingError('TOO_MANY_LINKS_WAITING', 'Too many linked devices registered on this connection');
    }
    const map = this.#presence.get(linkId) ?? new Map();
    const previous = map.get(deviceId);
    let replacedSocketId = null;
    if (previous && previous !== socketId) {
      replacedSocketId = previous; // same device reconnected from a new tab/socket: newest wins
      this.#socketLinks.get(previous)?.delete(linkId);
    }
    map.set(deviceId, socketId);
    this.#presence.set(linkId, map);
    links.add(linkId);
    this.#socketLinks.set(socketId, links);

    let peer = null;
    for (const [d, s] of map) if (d !== deviceId && !this.#socketRoom.has(s)) peer = { deviceId: d, socketId: s };
    return { peer, replacedSocketId };
  }

  /** Both linked devices are online: open a fresh 2-peer session for them. */
  createLinkedRoom({ linkId, ownerDeviceId, members, tier = 'free' }) {
    if (members.length !== MAX_PEERS) throw new SignalingError('BAD_REQUEST', 'A session needs exactly two devices');
    for (const m of members) {
      if (this.#socketRoom.has(m.socketId)) throw new SignalingError('ALREADY_IN_SESSION', 'A device is already in a session');
    }
    const room = {
      id: `room_${randomId()}`, state: 'active', kind: 'linked', tier, persistLink: true, hostIp: null,
      peers: new Map(), token: null, code: null, expiresAt: null, timer: null, rotations: 0,
      counted: false, linkId, createdAt: Date.now(), activatedAt: Date.now(), relayCount: 0, relayBytes: 0,
    };
    for (const m of members) {
      room.peers.set(m.socketId, { role: m.deviceId === ownerDeviceId ? 'host' : 'guest', deviceId: m.deviceId, persistLink: true });
      this.#socketRoom.set(m.socketId, room.id);
      this.clearPresence(m.socketId); // a device in a session is no longer "waiting"
    }
    this.#rooms.set(room.id, room);
    return room;
  }

  clearPresence(socketId) {
    const links = this.#socketLinks.get(socketId);
    if (!links) return;
    for (const linkId of links) {
      const map = this.#presence.get(linkId);
      if (!map) continue;
      for (const [d, s] of map) if (s === socketId) map.delete(d);
      if (map.size === 0) this.#presence.delete(linkId);
    }
    this.#socketLinks.delete(socketId);
  }

  /** Remove every waiting registration for a link (used on unlink). Returns affected socket ids. */
  dropLinkPresence(linkId) {
    const map = this.#presence.get(linkId);
    if (!map) return [];
    const ids = [...map.values()];
    this.#presence.delete(linkId);
    for (const id of ids) this.#socketLinks.get(id)?.delete(linkId);
    return ids;
  }

  // ---------- teardown ----------
  destroyRoom(roomId, reason) {
    const room = this.#rooms.get(roomId);
    if (!room) return null;
    const wasState = room.state;
    this.#clearPairing(room);
    this.#dropPending(room);
    const peerSocketIds = [...room.peers.keys()];
    for (const id of peerSocketIds) this.#socketRoom.delete(id);
    this.#rooms.delete(roomId);
    room.state = 'closed';
    this.emit('room-destroyed', { roomId, reason, state: wasState, peerSocketIds, linkId: room.linkId });
    return room;
  }

  /** Auto-destroy on disconnect: the other peer is told and the room disappears. */
  handleDisconnect(socketId) {
    this.clearPresence(socketId);
    const roomId = this.#socketRoom.get(socketId);
    if (roomId) this.destroyRoom(roomId, 'peer-disconnected');
  }

  leaveSession(socketId) {
    const roomId = this.#socketRoom.get(socketId);
    return roomId ? this.destroyRoom(roomId, 'peer-left') : null;
  }

  /** Signaling is a tiny control channel, NOT a data relay: cap what one session may push through us. */
  chargeRelay(room, bytes) {
    room.relayCount += 1;
    room.relayBytes += bytes;
    if (room.relayCount > this.#cfg.relayMaxMessages || room.relayBytes > this.#cfg.relayMaxBytes) {
      throw new SignalingError('SIGNALING_BUDGET_EXCEEDED', 'Signaling limit reached for this session');
    }
  }
}
