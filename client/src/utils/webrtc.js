import { decryptData, encryptData, importRoomSecretKey } from './crypto.js';
import { getLocalDeviceInfo } from './linkedDevices.js';
import { getServerUrl } from './serverUrl.js';

function emitSignal(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(10_000).emit(event, payload, (timeoutError, response) => {
      if (timeoutError) {
        reject(new Error(`Signaling timed out while sending ${event}`));
      } else if (!response?.ok) {
        reject(new Error(response?.error?.message || `Signaling rejected ${event}`));
      } else {
        resolve(response);
      }
    });
  });
}

async function getIceServers() {
  const response = await fetch(`${getServerUrl()}/api/ice-config`);
  if (!response.ok) throw new Error(`ICE configuration request failed (${response.status})`);
  const config = await response.json();
  if (!Array.isArray(config.iceServers)) throw new Error('Server returned invalid ICE configuration');
  return config.iceServers;
}

export async function createSecurePeerConnection({ socket, paired, initialKey, onStatus, onPeerInfo, onKeyReady }) {
  const peer = new RTCPeerConnection();
  let keyText = initialKey || null;
  let cryptoKey = null;
  let channel = null;
  let closed = false;
  let hasRemoteDescription = false;
  const pendingCandidates = [];
  const localDevice = getLocalDeviceInfo();
  const iceReady = getIceServers().then((iceServers) => {
    peer.setConfiguration({ iceServers });
  });

  const status = (value, message = '') => onStatus?.(value, message);
  const sendDeviceInfo = async () => {
    if (!channel || channel.readyState !== 'open' || !cryptoKey) return;
    const encrypted = await encryptData({ type: 'device-info', ...localDevice }, cryptoKey);
    channel.send(JSON.stringify({ type: 'encrypted', payload: encrypted }));
  };
  const setRoomKey = async (value) => {
    if (typeof value !== 'string') throw new Error('Peer sent an invalid room secret');
    cryptoKey = await importRoomSecretKey(value);
    keyText = value;
    onKeyReady?.(value);
    await sendDeviceInfo();
  };
  const importKey = async (value) => {
    cryptoKey = await importRoomSecretKey(value);
  };
  const handleData = async (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'room-key') {
        await setRoomKey(message.key);
      } else if (message.type === 'encrypted') {
        if (!cryptoKey) throw new Error('Received encrypted data before a room secret was available');
        const data = await decryptData(message.payload, cryptoKey);
        if (data.type === 'device-info') onPeerInfo?.(data);
      }
    } catch (error) {
      status('error', `Secure channel error: ${error.message}`);
    }
  };
  const attachChannel = (nextChannel) => {
    channel = nextChannel;
    channel.onopen = async () => {
      status('connected');
      try {
        if (paired.initiator && paired.via === 'code') {
          channel.send(JSON.stringify({ type: 'room-key', key: keyText }));
        }
        await sendDeviceInfo();
      } catch (error) {
        status('error', error.message);
      }
    };
    channel.onmessage = handleData;
    channel.onerror = () => status('error', 'The secure data channel encountered an error.');
    channel.onclose = () => status('disconnected');
  };
  const applyOffer = async ({ sdp }) => {
    await iceReady;
    await peer.setRemoteDescription(sdp);
    hasRemoteDescription = true;
    while (pendingCandidates.length) await peer.addIceCandidate(pendingCandidates.shift());
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    await emitSignal(socket, 'answer', { sdp: peer.localDescription });
  };
  const onOffer = (payload) => {
    applyOffer(payload).catch((error) => status('error', `Could not accept connection offer: ${error.message}`));
  };
  const onAnswer = ({ sdp }) => {
    peer.setRemoteDescription(sdp)
      .then(async () => {
        hasRemoteDescription = true;
        while (pendingCandidates.length) await peer.addIceCandidate(pendingCandidates.shift());
      })
      .catch((error) => status('error', `Could not accept connection answer: ${error.message}`));
  };
  const onCandidate = ({ candidate }) => {
    if (!candidate) return;
    const iceCandidate = new RTCIceCandidate(candidate);
    if (hasRemoteDescription) {
      peer.addIceCandidate(iceCandidate).catch((error) => status('error', `ICE candidate failed: ${error.message}`));
    } else {
      pendingCandidates.push(iceCandidate);
    }
  };

  socket.on('offer', onOffer);
  socket.on('answer', onAnswer);
  socket.on('ice-candidate', onCandidate);
  peer.ondatachannel = (event) => attachChannel(event.channel);
  if (paired.initiator) {
    attachChannel(peer.createDataChannel('secure-share', { ordered: true }));
  }
  peer.onicecandidate = (event) => {
    emitSignal(socket, 'ice-candidate', { candidate: event.candidate?.toJSON() ?? null })
      .catch((error) => status('error', error.message));
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'failed') status('error', 'Could not establish a direct connection. Try another network.');
    else if (peer.connectionState === 'disconnected') status('reconnecting');
    else if (peer.connectionState === 'closed') status('disconnected');
  };

  try {
    await iceReady;
    if (keyText) {
      await importKey(keyText);
      onKeyReady?.(keyText);
    }
    if (paired.initiator) {
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await emitSignal(socket, 'offer', { sdp: peer.localDescription });
    }
    status('connecting');
  } catch (error) {
    status('error', error.message);
  }

  return {
    peer,
    close() {
      if (closed) return;
      closed = true;
      socket.off('offer', onOffer);
      socket.off('answer', onAnswer);
      socket.off('ice-candidate', onCandidate);
      channel?.close();
      peer.close();
    },
  };
}
