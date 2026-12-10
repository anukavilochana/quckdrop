import { decryptBytes, decryptData, encryptBytes, encryptData, generateNonce } from './crypto.js';

const BUFFER_LOW_THRESHOLD = 256 * 1024;
const BUFFER_WAIT_TIMEOUT_MS = 30_000;

function waitForBufferedAmount(connection) {
  const channel = connection.dataChannel;
  if (!channel || channel.readyState !== 'open') {
    return Promise.reject(new Error('The peer data channel is not open.'));
  }
  channel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;
  if (channel.bufferedAmount <= BUFFER_LOW_THRESHOLD) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      channel.removeEventListener('bufferedamountlow', check);
      channel.removeEventListener('close', onClose);
      window.clearTimeout(timeout);
    };
    const check = () => {
      if (channel.bufferedAmount <= BUFFER_LOW_THRESHOLD) {
        cleanup();
        resolve();
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error('The peer data channel closed while waiting to send.'));
    };
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('The peer data channel remained congested for too long.'));
    }, BUFFER_WAIT_TIMEOUT_MS);
    channel.addEventListener('bufferedamountlow', check);
    channel.addEventListener('close', onClose);
    check();
  });
}

export function createSecureConnection({
  connection,
  key,
  localDeviceName,
  onReady,
  onClose,
  onError,
}) {
  const ownNonce = generateNonce();
  const listeners = new Set();
  let remoteNonce = null;
  let authenticated = false;
  let closed = false;
  let processing = Promise.resolve();

  const controller = {
    connection,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(message) {
      if (!authenticated || closed) throw new Error('The secure connection is not ready.');
      await waitForBufferedAmount(connection);
      connection.send({ secureType: 'message', payload: await encryptData(message, key) });
    },
    async sendBytes(metadata, bytes) {
      if (!authenticated || closed) throw new Error('The secure connection is not ready.');
      await waitForBufferedAmount(connection);
      connection.send({
        secureType: 'bytes',
        metadata: await encryptData(metadata, key),
        payload: await encryptBytes(bytes, key),
      });
    },
    close() {
      if (closed) return;
      connection.close();
      finishClose();
    },
  };

  function finishClose() {
    if (closed) return;
    closed = true;
    listeners.clear();
    onClose?.();
  }

  function reportError(error) {
    if (closed) return;
    onError?.(error instanceof Error ? error : new Error(String(error)));
    connection.close();
    finishClose();
  }

  async function sendHandshake(message) {
    connection.send({ secureType: 'message', payload: await encryptData(message, key) });
  }

  async function handleMessage(packet) {
    if (!packet || typeof packet !== 'object') throw new Error('Received an invalid peer message.');

    if (packet.secureType === 'message') {
      const message = await decryptData(packet.payload, key);
      if (!authenticated) {
        if (message.type === 'hello') {
          if (typeof message.nonce !== 'string') throw new Error('Peer authentication failed.');
          if (remoteNonce && remoteNonce !== message.nonce) throw new Error('Peer authentication failed.');
          remoteNonce = message.nonce;
          await sendHandshake({ type: 'hello-ack', challenge: remoteNonce, nonce: ownNonce });
          return;
        }
        if (message.type === 'hello-ack') {
          if (message.challenge !== ownNonce || typeof message.nonce !== 'string') {
            throw new Error('Peer authentication failed.');
          }
          if (remoteNonce && remoteNonce !== message.nonce) throw new Error('Peer authentication failed.');
          remoteNonce = message.nonce;
          authenticated = true;
          onReady?.(controller);
          await controller.send({ type: 'device-info', name: localDeviceName });
          return;
        }
        throw new Error('Peer did not complete secure-channel authentication.');
      }

      for (const listener of listeners) listener(message);
      return;
    }

    if (packet.secureType === 'bytes' && authenticated) {
      const [metadata, bytes] = await Promise.all([
        decryptData(packet.metadata, key),
        decryptBytes(packet.payload, key),
      ]);
      for (const listener of listeners) listener({ ...metadata, bytes });
      return;
    }

    throw new Error('Received an unsupported or unauthenticated peer message.');
  }

  connection.on('open', () => {
    sendHandshake({ type: 'hello', nonce: ownNonce }).catch(reportError);
  });
  connection.on('data', (packet) => {
    processing = processing.then(() => handleMessage(packet)).catch(reportError);
  });
  connection.on('close', finishClose);
  connection.on('error', reportError);

  return controller;
}
