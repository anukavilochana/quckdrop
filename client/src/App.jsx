import { useCallback, useEffect, useRef, useState } from 'react';
import { Link2, LoaderCircle, ShieldCheck, X } from 'lucide-react';
import LinkedDevicesModal from './components/LinkedDevicesModal.jsx';
import PairingScreen from './components/PairingScreen.jsx';
import useSocket, { createSocketClient } from './hooks/useSocket.js';
import { generateRoomSecretKey, importRoomSecretKey, readPairingFragment } from './utils/crypto.js';
import {
  getDeviceCredential,
  getLinkedDevices,
  getLocalDeviceInfo,
  removeLinkedDevice,
  saveDeviceCredential,
  saveLinkedDevice,
  updateLinkedDevice,
} from './utils/linkedDevices.js';
import { createSecurePeerConnection } from './utils/webrtc.js';

function emitWithAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(10_000).emit(event, payload, (timeoutError, response) => {
      if (timeoutError) reject(new Error(`${event} timed out. Check your connection and try again.`));
      else if (!response?.ok) reject(new Error(response?.error?.message || `Could not ${event.replaceAll('-', ' ')}`));
      else resolve(response);
    });
  });
}

function Workspace({ sessions, onOpenDevices, onDisconnect }) {
  return (
    <main className="workspace-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Quickdrop home">
          <span className="brand-mark"><Link2 size={19} /></span>
          <span>quick<span className="brand-light">drop</span></span>
        </a>
        <button className="devices-button" type="button" onClick={onOpenDevices}>Linked devices</button>
      </header>
      <section className="workspace-content">
        <div className="workspace-hero">
          <span className="workspace-shield"><ShieldCheck size={23} /></span>
          <span className="eyebrow">PRIVATE CONNECTION</span>
          <h1>Your devices are<br /><span>connected.</span></h1>
          <p>They’re talking directly, protected with end-to-end encryption.</p>
        </div>
        <div className="session-list">
          {sessions.map((session) => (
            <article className="session-card" key={session.roomId}>
              <span className={`session-indicator ${session.status === 'connected' ? 'is-connected' : ''}`} />
              <div className="session-info">
                <strong>{session.peerName || 'Your other device'}</strong>
                <span>{session.status === 'connected' ? 'Secure channel active' : session.message || 'Establishing secure channel…'}</span>
              </div>
              <span className="encrypted-pill"><ShieldCheck size={13} /> Encrypted</span>
              <button className="session-close" type="button" onClick={() => onDisconnect(session.roomId)} aria-label="Disconnect device"><X size={17} /></button>
            </article>
          ))}
        </div>
        <div className="workspace-footnote"><span className="connection-dot" /> Files and messages will travel directly between your devices.</div>
      </section>
    </main>
  );
}

export default function App() {
  const [wideLayout, setWideLayout] = useState(() => window.matchMedia('(min-width: 760px)').matches);
  const [pairing, setPairing] = useState(null);
  const [persistLink, setPersistLink] = useState(false);
  const [linkedDevices, setLinkedDevices] = useState(() => {
    try {
      return getLinkedDevices();
    } catch {
      return [];
    }
  });
  const [workspaceSessions, setWorkspaceSessions] = useState([]);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [error, setError] = useState('');
  const [startupError, setStartupError] = useState('');
  const [initialPairing] = useState(() => readPairingFragment());
  const socketRef = useRef(null);
  const pairingRef = useRef(null);
  const keyRef = useRef(null);
  const persistRef = useRef(false);
  const startedBackgroundLinks = useRef(new Set());
  const startedSessions = useRef(new Set());
  const backgroundSockets = useRef(new Set());
  const suppressedPairingRooms = useRef(new Set());
  const hostSessionRequested = useRef(false);
  const rtcSessions = useRef(new Map());
  const actionsRef = useRef({});
  persistRef.current = persistLink;
  pairingRef.current = pairing;
  const { socket, connected: socketConnected, error: socketError } = useSocket({
    onConnect: (connectedSocket) => actionsRef.current.onConnect(connectedSocket),
    onDisconnect: (disconnectedSocket) => actionsRef.current.onDisconnect(disconnectedSocket),
  });
  socketRef.current = socket;

  useEffect(() => {
    const query = window.matchMedia('(min-width: 760px)');
    const update = () => setWideLayout(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const saveLinkForSession = useCallback((paired, key, peerInfo = null) => {
    if (!paired.link) return;
    try {
      let credential = getDeviceCredential();
      if (paired.link.deviceSecret) {
        credential = { deviceId: paired.link.deviceId, deviceSecret: paired.link.deviceSecret };
        saveDeviceCredential(credential);
      }
      const localInfo = getLocalDeviceInfo();
      const deviceSecret = credential?.deviceId === paired.link.deviceId ? credential.deviceSecret : null;
      if (!deviceSecret) {
        setError('The linked-device credential is unavailable. Pair again to enable automatic reconnect.');
        return;
      }
      const next = saveLinkedDevice({
        linkId: paired.link.linkId,
        deviceLinkId: paired.link.linkId,
        deviceId: paired.link.deviceId,
        deviceSecret,
        sharedSecret: key,
        deviceName: peerInfo?.name || 'Linked device',
        platform: peerInfo?.platform || 'Device',
        browser: peerInfo?.browser || 'Browser',
        localDeviceName: localInfo.name,
        createdAt: Date.now(),
        remoteDeviceId: null,
      });
      setLinkedDevices(next);
    } catch (storageError) {
      setError(`Could not save this linked device: ${storageError.message}`);
    }
  }, []);

  const updateLinkInfo = useCallback((paired, peerInfo) => {
    if (!paired.link || !peerInfo) return;
    try {
      const next = updateLinkedDevice(paired.link.linkId, {
        deviceName: peerInfo.name,
        platform: peerInfo.platform,
        browser: peerInfo.browser,
        remoteDeviceId: peerInfo.deviceId || null,
      });
      setLinkedDevices(next);
    } catch (storageError) {
      setError(`Could not update linked-device details: ${storageError.message}`);
    }
  }, []);

  const closeSession = useCallback((roomId) => {
    const entry = rtcSessions.current.get(roomId);
    entry?.connection?.close();
    entry?.socket?.emit('leave-session', {});
    if (entry?.socket && entry.socket !== socketRef.current) {
      entry.socket.disconnect();
      backgroundSockets.current.delete(entry.socket);
    }
    else if (entry?.socket === socketRef.current) hostSessionRequested.current = false;
    rtcSessions.current.delete(roomId);
    startedSessions.current.delete(roomId);
    setWorkspaceSessions((current) => current.filter((session) => session.roomId !== roomId));
  }, []);

  const closeSessionForLink = useCallback((linkId) => {
    for (const [roomId, entry] of rtcSessions.current) {
      if (entry.paired.link?.linkId === linkId) {
        closeSession(roomId);
      }
    }
  }, [closeSession]);

  const beginSession = useCallback((socket, paired, keyFromPair = null) => {
    if (!paired?.roomId || startedSessions.current.has(paired.roomId)) return;
    startedSessions.current.add(paired.roomId);
    if (socket !== socketRef.current && pairingRef.current) {
      suppressedPairingRooms.current.add(pairingRef.current.roomId);
      socketRef.current?.emit('leave-session', {});
      setPairing(null);
      hostSessionRequested.current = false;
    }
    const roomKey = keyFromPair || keyRef.current || null;
    const session = {
      roomId: paired.roomId,
      paired,
      peerName: 'Your other device',
      status: 'connecting',
      message: 'Establishing secure channel…',
    };
    setError('');
    setPairing(null);
    setWorkspaceSessions((current) => [...current.filter((item) => item.roomId !== paired.roomId), session]);
    rtcSessions.current.set(paired.roomId, { connection: null, socket, paired });
    saveLinkForSession(paired, roomKey);

    createSecurePeerConnection({
      socket,
      paired,
      initialKey: roomKey,
      onStatus: (status, message = '') => {
        setWorkspaceSessions((current) => current.map((item) => (
          item.roomId === paired.roomId ? { ...item, status, message } : item
        )));
        if (status === 'error' && message) setError(message);
      },
      onKeyReady: (key) => saveLinkForSession(paired, key),
      onPeerInfo: (info) => {
        updateLinkInfo(paired, info);
        setWorkspaceSessions((current) => current.map((item) => (
          item.roomId === paired.roomId
            ? { ...item, peerName: info.name || item.peerName, platform: info.platform, browser: info.browser }
            : item
        )));
      },
    }).then((connection) => {
      const current = rtcSessions.current.get(paired.roomId);
      if (current) current.connection = connection;
      else connection.close();
    }).catch((connectionError) => {
      setError(`Could not start the secure connection: ${connectionError.message}`);
    });
  }, [saveLinkForSession, updateLinkInfo]);

  const createHostSession = useCallback(async (socket, keepLinked = persistRef.current) => {
    if (!socket?.connected || hostSessionRequested.current) return;
    hostSessionRequested.current = true;
    try {
      setError('');
      if (!keyRef.current) keyRef.current = await generateRoomSecretKey();
      const deviceCredential = getDeviceCredential();
      const response = await emitWithAck(socket, 'create-pairing-session', {
        persistLink: keepLinked,
        ...(deviceCredential ? { deviceCredential } : {}),
      });
      setPairing({ ...response, key: keyRef.current });
    } catch (createError) {
      hostSessionRequested.current = false;
      setError(createError.message);
    }
  }, []);

  const pairByCode = useCallback(async (code) => {
    const socket = socketRef.current;
    if (!socket?.connected) throw new Error('Not connected to the pairing service.');
    try {
      const deviceCredential = getDeviceCredential();
      const response = await emitWithAck(socket, 'pair-via-code', {
        code,
        persistLink: persistRef.current,
        ...(deviceCredential ? { deviceCredential } : {}),
      });
      beginSession(socket, response, null);
    } catch (pairError) {
      setError(pairError.message);
      throw pairError;
    }
  }, [beginSession]);

  const pairByQr = useCallback(async ({ token, key }) => {
    const socket = socketRef.current;
    if (!token || !key) {
      setError('This QR code is missing its secure pairing key. Scan the current code again.');
      return;
    }
    if (!socket?.connected) {
      setError('Not connected to the pairing service. Please try again.');
      return;
    }
    try {
      await importRoomSecretKey(key);
      const deviceCredential = getDeviceCredential();
      const response = await emitWithAck(socket, 'pair-via-qr', {
        token,
        persistLink: persistRef.current,
        ...(deviceCredential ? { deviceCredential } : {}),
      });
      beginSession(socket, response, key);
    } catch (pairError) {
      setError(pairError.message);
    }
  }, [beginSession]);

  const reconnectSavedDevices = useCallback((savedDevices) => {
    for (const device of savedDevices) {
      if (!device.deviceSecret || startedBackgroundLinks.current.has(device.linkId)) continue;
      startedBackgroundLinks.current.add(device.linkId);
      const socket = createSocketClient();
      backgroundSockets.current.add(socket);
      socket.on('connect', async () => {
        try {
          const response = await emitWithAck(socket, 'reconnect-linked-device', {
            linkId: device.linkId,
            deviceId: device.deviceId,
            deviceSecret: device.deviceSecret,
          });
          if (response.status === 'paired') beginSession(socket, response, device.sharedSecret);
        } catch (reconnectError) {
          if (reconnectError.message.includes('no longer exists')) {
            try {
              const next = removeLinkedDevice(device.linkId);
              setLinkedDevices(next);
            } catch (storageError) {
              setError(storageError.message);
            }
          } else {
            setError(`Could not reconnect ${device.deviceName || 'a linked device'}: ${reconnectError.message}`);
          }
          socket.disconnect();
          backgroundSockets.current.delete(socket);
        }
      });
      socket.on('paired', (paired) => beginSession(socket, paired, device.sharedSecret));
      socket.on('device-unlinked', ({ linkId }) => {
        if (linkId !== device.linkId) return;
        try {
          setLinkedDevices(removeLinkedDevice(linkId));
        } catch (storageError) {
          setError(storageError.message);
        }
        closeSessionForLink(linkId);
        socket.disconnect();
        backgroundSockets.current.delete(socket);
      });
      socket.on('session-closed', ({ roomId }) => {
        if (roomId) closeSession(roomId);
      });
      socket.on('presence-replaced', () => socket.disconnect());
      socket.on('signaling-error', (signalingError) => setError(signalingError.message));
      socket.connect();
    }
  }, [beginSession, closeSession, closeSessionForLink]);

  actionsRef.current = {
    async onConnect(socket) {
      if (initialPairing.token) {
        if (!keyRef.current) keyRef.current = initialPairing.key;
        await pairByQr(initialPairing);
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      } else if (wideLayout && !workspaceSessions.length) {
        await createHostSession(socket);
      }
      let savedDevices = [];
      try {
        savedDevices = getLinkedDevices();
        setLinkedDevices(savedDevices);
      } catch (storageError) {
        setStartupError(`Linked-device storage could not be read: ${storageError.message}`);
      }
      reconnectSavedDevices(savedDevices);
    },
    onDisconnect(disconnectedSocket) {
      setPairing(null);
      hostSessionRequested.current = false;
      const disconnectedRooms = [];
      for (const [roomId, entry] of rtcSessions.current) {
        if (entry.socket !== disconnectedSocket) continue;
        entry.connection?.close();
        rtcSessions.current.delete(roomId);
        startedSessions.current.delete(roomId);
        disconnectedRooms.push(roomId);
      }
      setWorkspaceSessions((current) => current.filter((session) => !disconnectedRooms.includes(session.roomId)));
    },
  };

  useEffect(() => {
    let devices = [];
    try {
      devices = getLinkedDevices();
    } catch (storageError) {
      setStartupError(`Linked-device storage could not be read: ${storageError.message}`);
    }
    setLinkedDevices(devices);
  }, []);

  useEffect(() => {
    if (!socket) return undefined;
    const onPaired = (paired) => beginSession(socket, paired, keyRef.current);
    const onTokenRefreshed = (next) => setPairing((current) => ({
      ...next,
      key: current?.key || keyRef.current,
    }));
    const onPairingExpired = ({ roomId }) => {
      if (suppressedPairingRooms.current.delete(roomId)) return;
      setPairing(null);
      hostSessionRequested.current = false;
      setError('This pairing session expired. Refresh the page to create a new link.');
    };
    const onSessionClosed = ({ roomId, reason }) => {
      if (roomId) closeSession(roomId);
      if (reason === 'unlinked') {
        setError('This device link was removed.');
      }
    };
    const onDeviceUnlinked = ({ linkId }) => {
      try {
        setLinkedDevices(removeLinkedDevice(linkId));
      } catch (storageError) {
        setError(storageError.message);
      }
      closeSessionForLink(linkId);
    };
    socket.on('paired', onPaired);
    socket.on('pairing-token-refreshed', onTokenRefreshed);
    socket.on('pairing-expired', onPairingExpired);
    socket.on('session-closed', onSessionClosed);
    socket.on('device-unlinked', onDeviceUnlinked);
    socket.on('presence-replaced', () => setError('This device link connected in another tab.'));
    socket.on('signaling-error', (signalingError) => setError(signalingError.message));
    socket.connect();
    return () => {
      socket.off('paired', onPaired);
      socket.off('pairing-token-refreshed', onTokenRefreshed);
      socket.off('pairing-expired', onPairingExpired);
      socket.off('session-closed', onSessionClosed);
      socket.off('device-unlinked', onDeviceUnlinked);
    };
  }, [socket, beginSession, closeSession, closeSessionForLink]);

  useEffect(() => () => {
    for (const backgroundSocket of backgroundSockets.current) backgroundSocket.disconnect();
    backgroundSockets.current.clear();
    for (const { connection } of rtcSessions.current.values()) connection?.close();
    rtcSessions.current.clear();
  }, []);

  useEffect(() => {
    if (wideLayout && socketConnected && !initialPairing.token && !pairing && !workspaceSessions.length) {
      createHostSession(socketRef.current);
    }
  }, [wideLayout, socketConnected, initialPairing.token, pairing, workspaceSessions.length, createHostSession]);

  const updatePersistLink = async (value) => {
    persistRef.current = value;
    setPersistLink(value);
    if (!wideLayout || !pairing || !socketRef.current?.connected) return;
    try {
      suppressedPairingRooms.current.add(pairing.roomId);
      await emitWithAck(socketRef.current, 'leave-session', {});
      setPairing(null);
      hostSessionRequested.current = false;
      await createHostSession(socketRef.current, value);
    } catch (refreshError) {
      setError(refreshError.message);
    }
  };

  const refreshHostSession = async () => {
    const socket = socketRef.current;
    if (!socket?.connected) return;
    if (!pairing) {
      await createHostSession(socket);
      return;
    }
    try {
      const response = await emitWithAck(socket, 'refresh-qr-token', {});
      setPairing({ ...response, key: keyRef.current });
    } catch (refreshError) {
      setError(refreshError.message);
    }
  };

  const unlinkDevice = async (device) => {
    const socket = socketRef.current;
    if (!socket?.connected) throw new Error('Connect to the pairing service before unlinking this device.');
    const response = await emitWithAck(socket, 'unlink-device', {
      linkId: device.linkId,
      deviceId: device.deviceId,
      deviceSecret: device.deviceSecret,
    });
    if (response.unlinked) {
      setLinkedDevices(removeLinkedDevice(device.linkId));
      closeSessionForLink(device.linkId);
    }
  };
  const displayedError = error || socketError;

  if (startupError) {
    return (
      <main className="startup-error">
        <ShieldCheck size={25} />
        <h1>Quickdrop couldn’t load your linked devices</h1>
        <p>{startupError}</p>
        <button type="button" onClick={() => window.location.reload()}>Reload</button>
      </main>
    );
  }

  if (workspaceSessions.length) {
    return (
      <>
        <Workspace
          sessions={workspaceSessions}
          onOpenDevices={() => setDevicesOpen(true)}
          onDisconnect={(roomId) => closeSession(roomId)}
        />
        <LinkedDevicesModal open={devicesOpen} devices={linkedDevices} onClose={() => setDevicesOpen(false)} onUnlink={unlinkDevice} />
      </>
    );
  }

  return (
    <>
      <PairingScreen
        isHost={wideLayout && !initialPairing.token}
        pairing={pairing}
        socketConnected={socketConnected}
        error={displayedError}
        onPairCode={pairByCode}
        onPairQr={pairByQr}
        onRefresh={refreshHostSession}
        onPersistChange={updatePersistLink}
        persistLink={persistLink}
        linkedCount={linkedDevices.length}
        onOpenDevices={() => setDevicesOpen(true)}
      />
      <LinkedDevicesModal open={devicesOpen} devices={linkedDevices} onClose={() => setDevicesOpen(false)} onUnlink={unlinkDevice} />
      {workspaceSessions.length === 0 && !socketConnected && !displayedError && (
        <div className="connection-toast"><LoaderCircle className="spin" size={15} /> Connecting securely…</div>
      )}
    </>
  );
}
