import http from 'node:http';
import { env } from './config/env.js';
import { createApp } from './app.js';
import { createSocketServer } from './socket/index.js';

const server = http.createServer(createApp());
createSocketServer(server);

server.listen(env.port, () => {
  console.log(`[server] listening on :${env.port} (${env.nodeEnv})`);
});

// Graceful shutdown so in-flight signaling sockets close cleanly on deploys.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
