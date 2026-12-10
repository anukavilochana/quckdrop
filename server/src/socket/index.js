import { Server } from 'socket.io';
import { env } from '../config/env.js';
import { allowSocketRequest } from '../config/security.js';
import { resolveTier } from '../services/entitlement.js';
import { InMemoryLinkStore } from '../services/linkStore.js';
import { createLimiters, clientIpFrom } from './limiters.js';
import { RoomManager } from './roomManager.js';
import { registerSignalingHandlers } from './signalingHandler.js';

export function createSocketServer(httpServer) {
  const io = new Server(httpServer, {
    // Signaling only (SDP/ICE/pairing). Files never touch this server, so a
    // 100 KB cap stops anyone abusing it as a relay or memory-exhausting it.
    maxHttpBufferSize: 1e5,
    allowRequest: allowSocketRequest, // Origin check: browsers don't apply CORS to WebSockets
    cors: { origin: env.clientOrigins, credentials: true, methods: ['GET', 'POST'] },
    serveClient: false,
    connectTimeout: 10_000,
    perMessageDeflate: false, // avoids compression-bomb CPU/memory abuse on tiny messages
  });

  const limiters = createLimiters();
  const roomManager = new RoomManager();
  const linkStore = new InMemoryLinkStore();

  io.use((socket, next) => {
    const ip = clientIpFrom({ address: socket.handshake.address, forwardedFor: socket.handshake.headers['x-forwarded-for'] });
    if (!limiters.connections.consume(ip).allowed) return next(new Error('RATE_LIMITED'));
    const token = socket.handshake.auth?.entitlementToken;
    const { tier, status } = resolveTier(typeof token === 'string' ? token : null);
    socket.data.ip = ip;
    socket.data.tier = tier;
    socket.data.entitlementStatus = status; // 'invalid' => client should refresh its Pro token
    return next();
  });

  registerSignalingHandlers(io, { roomManager, linkStore, limiters });

  // Garbage-collect links nobody has used for a long time.
  const sweep = setInterval(() => linkStore.sweepIdle(env.links.idleTtlDays * 86_400_000), 3_600_000);
  sweep.unref();

  return { io, roomManager, linkStore, limiters };
}
