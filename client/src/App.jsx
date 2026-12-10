import { useCallback, useEffect, useRef, useState } from 'react';
import Peer from 'peerjs';
import { Link2, ShieldCheck, X } from 'lucide-react';
import FileTransferPanel from './components/FileTransferPanel.jsx';
import LiveClipboard from './components/LiveClipboard.jsx';
import PairingScreen from './components/PairingScreen.jsx';
import { generateRoomSecretKey, deriveCodeSecretKey, readPairingFragment } from './lib/crypto.js';
import { createSecureConnection } from './lib/secureConnection.js';

const PAIRING_TTL_MS = 30_000;
const CONNECTION_TIMEOUT_MS = 20_000;

function createPeer(id) {
  return new Peer(id, { secure: true, debug: 0 });
}

function randomPairingCode() {
  const values = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  do {
    globalThis.crypto.getRandomValues(values);
  } while (values[0] >= limit);
  return String(values[0] % 1_000_000).padStart(6, '0');
}

function getLocalDeviceName() {
  const userAgent = navigator.userAgent;
  const platform = /Android/.test(userAgent) ? 'Android'
    : /iPhone|iPad|iPod/.test(userAgent) ? 'iOS'
      : /Windows/.test(userAgent) ? 'Windows'
        : /Mac OS/.test(userAgent) ? 'macOS'
          : /Linux/.test(userAgent) ? 'Linux'
            : 'Device';
  const browser = /Edg\//.test(userAgent) ? 'Edge'
    : /Firefox\//.test(userAgent) ? 'Firefox'
      : /CriOS|Chrome\//.test(userAgent) ? 'Chrome'
        : /Safari\//.test(userAgent) ? 'Safari'
          : 'Browser';
  return `${platform} · ${browser}`;
}

function readInitialPairing() {
  const code = new URLSearchParams(window.location.search).get('code') || '';
  return {
    code: /^\d{6}$/.test(code) ? code : '',
    key: readPairingFragment(),
  };
}

function Workspace({ connection, peerName, onDisconnect }) {
  return (
    <main className="workspace-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Quickdrop home">
          <span className="brand-mark"><Link2 size={19} /></span>
          <span>quick<span className="brand-light">drop</span></span>
        </a>
        <button className="devices-button disconnect-button" type="button" onClick={onDisconnect}>
          <X size={15} /> Disconnect
        </button>
      </header>
      <section className="workspace-content transfer-workspace">
        <div className="workspace-hero">
          <span className="workspace-shield"><ShieldCheck size={23} /></span>
          <span className="eyebrow"><span className="session-indicator is-connected" /> PRIVATE CONNECTION</span>
          <h1>Connected to<br /><span>{peerName || 'your other device'}.</span></h1>
          <p>Messages and files are encrypted on your device and sent directly to your peer.</p>
        </div>
        <LiveClipboard connection={connection} />
        <FileTransferPanel connection={connection} />
        <div className="workspace-footnote"><ShieldCheck size={14} /> Keep both devices online until a transfer completes.</div>
      </section>
    </main>
  );
}

export default function App() {
  const [wideLayout, setWideLayout] = useState(() => window.matchMedia('(min-width: 760px)').matches);
  const [pairing, setPairing] = useState(null);
  const [workspace, setWorkspace] = useState(null);
  const [error, setError] = useState('');
  const [peerReady, setPeerReady] = useState(false);
  const initialPairingRef = useRef(readInitialPairing());
  const hostPeerRef = useRef(null);
  const guestPeerRef = useRef(null);
  const hostGenerationRef = useRef(0);
  const hostRotationTimerRef = useRef(null);
  const pendingConnectionRef = useRef(null);
  const activeTransportRef = useRef(null);
  const startHostPeerRef = useRef(null);
  const joiningRef = useRef(false);

  const isHost = wideLayout && !initialPairingRef.current.code;

  useEffect(() => {
    const query = window.matchMedia('(min-width: 760px)');
    const update = () => setWideLayout(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const attachConnection = useCallback((dataConnection, key, role, owningPeer) => {
    if (pendingConnectionRef.current || activeTransportRef.current) {
      dataConnection.close();
      return;
    }

    pendingConnectionRef.current = dataConnection;
    let controller;
    let authenticated = false;
    let connectionTimer;
    const closeTimer = () => window.clearTimeout(connectionTimer);

    controller = createSecureConnection({
      connection: dataConnection,
      key,
      localDeviceName: getLocalDeviceName(),
      onReady: () => {
        authenticated = true;
        closeTimer();
        pendingConnectionRef.current = null;
        activeTransportRef.current = controller;
        setPairing(null);
        setError('');
        setWorkspace({ connection: controller, peerName: 'your other device', role });
        if (role === 'host') {
          window.clearTimeout(hostRotationTimerRef.current);
        }
      },
      onError: (connectionError) => {
        setError(connectionError.message || 'The secure peer connection failed.');
      },
      onClose: () => {
        closeTimer();
        if (pendingConnectionRef.current === dataConnection) pendingConnectionRef.current = null;
        if (activeTransportRef.current !== controller) {
          if (role === 'guest' && guestPeerRef.current === owningPeer) {
            guestPeerRef.current = null;
            if (!owningPeer.destroyed) owningPeer.destroy();
            joiningRef.current = false;
          }
          return;
        }

        activeTransportRef.current = null;
        setWorkspace(null);
        if (role === 'host') {
          startHostPeerRef.current?.();
        } else {
          if (guestPeerRef.current === owningPeer) guestPeerRef.current = null;
          if (!owningPeer.destroyed) owningPeer.destroy();
          joiningRef.current = false;
        }
      },
    });

    dataConnection.on('error', (connectionError) => {
      setError(connectionError.type === 'peer-unavailable'
        ? 'That pairing code is no longer available. Ask the host for a new code.'
        : connectionError.message || 'Could not open the peer data channel.');
    });
    connectionTimer = window.setTimeout(() => {
      if (!authenticated) {
        setError('The secure connection timed out. Generate a new code and try again.');
        controller.close();
      }
    }, CONNECTION_TIMEOUT_MS);
  }, []);

  const startHostPeer = useCallback(async (attempt = 0) => {
    const generation = ++hostGenerationRef.current;
    window.clearTimeout(hostRotationTimerRef.current);
    const previousPeer = hostPeerRef.current;
    hostPeerRef.current = null;
    if (previousPeer && !previousPeer.destroyed) previousPeer.destroy();
    setPairing(null);
    setError('');

    if (attempt === 0) {
      setPeerReady(false);
    }
    if (attempt > 8) {
      setError('Could not reserve a pairing code. Please try again.');
      return;
    }

    try {
      const key = await generateRoomSecretKey();
      if (generation !== hostGenerationRef.current) return;
      const code = randomPairingCode();
      const manualKey = await deriveCodeSecretKey(code);
      if (generation !== hostGenerationRef.current) return;
      const peer = createPeer(`quickdrop-${code}`);
      hostPeerRef.current = peer;

      peer.on('open', () => {
        if (generation !== hostGenerationRef.current) return;
        setPeerReady(true);
        setPairing({ code, key, expiresAt: Date.now() + PAIRING_TTL_MS });
        hostRotationTimerRef.current = window.setTimeout(() => {
          if (generation === hostGenerationRef.current && !activeTransportRef.current) {
            startHostPeerRef.current?.();
          }
        }, PAIRING_TTL_MS);
      });

      peer.on('connection', (dataConnection) => {
        if (generation !== hostGenerationRef.current || activeTransportRef.current || pendingConnectionRef.current) {
          dataConnection.close();
          return;
        }
        const connectionKey = dataConnection.metadata?.mode === 'code' ? manualKey : key;
        attachConnection(dataConnection, connectionKey, 'host', peer);
      });

      peer.on('error', (peerError) => {
        if (generation !== hostGenerationRef.current) return;
        if (peerError.type === 'unavailable-id') {
          if (hostPeerRef.current === peer) hostPeerRef.current = null;
          if (!peer.destroyed) peer.destroy();
          startHostPeerRef.current?.(attempt + 1);
          return;
        }
        setError(`PeerJS signaling error: ${peerError.message}`);
      });
    } catch (hostError) {
      if (generation === hostGenerationRef.current) {
        setError(`Could not start PeerJS: ${hostError.message}`);
      }
    }
  }, [attachConnection]);

  startHostPeerRef.current = startHostPeer;

  useEffect(() => {
    if (!isHost) return undefined;
    startHostPeer();
    return () => {
      hostGenerationRef.current += 1;
      window.clearTimeout(hostRotationTimerRef.current);
      const peer = hostPeerRef.current;
      hostPeerRef.current = null;
      if (peer && !peer.destroyed) peer.destroy();
    };
  }, [isHost, startHostPeer]);

  const joinPeer = useCallback(async ({ code, key: qrKey = null }) => {
    if (!/^\d{6}$/.test(code || '')) throw new Error('Enter a valid six-digit pairing code.');
    if (joiningRef.current) return;
    joiningRef.current = true;
    setError('');
    let peer;

    try {
      const key = qrKey ? qrKey : await deriveCodeSecretKey(code);
      peer = createPeer();
      guestPeerRef.current = peer;
      peer.on('open', () => {
        if (guestPeerRef.current !== peer) return;
        const dataConnection = peer.connect(`quickdrop-${code}`, {
          reliable: true,
          metadata: { mode: qrKey ? 'qr' : 'code' },
        });
        attachConnection(dataConnection, key, 'guest', peer);
      });
      peer.on('error', (peerError) => {
        if (guestPeerRef.current !== peer) return;
        if (peerError.type === 'peer-unavailable') {
          setError('That pairing code is unavailable or expired. Ask the host for a new code.');
        } else {
          setError(`PeerJS signaling error: ${peerError.message}`);
        }
        if (!peer.destroyed) peer.destroy();
        guestPeerRef.current = null;
        joiningRef.current = false;
      });
    } catch (joinError) {
      if (peer && !peer.destroyed) peer.destroy();
      guestPeerRef.current = null;
      joiningRef.current = false;
      throw joinError;
    }
  }, [attachConnection]);

  useEffect(() => {
    const initialPairing = initialPairingRef.current;
    if (!initialPairing.code || joiningRef.current) return;
    window.history.replaceState(null, '', window.location.pathname);
    joinPeer(initialPairing).catch((joinError) => setError(joinError.message));
  }, [joinPeer]);

  useEffect(() => {
    if (!workspace?.connection) return undefined;
    return workspace.connection.subscribe((message) => {
      if (message.type === 'device-info' && typeof message.name === 'string') {
        setWorkspace((current) => current?.connection === workspace.connection
          ? { ...current, peerName: message.name }
          : current);
      }
    });
  }, [workspace?.connection]);

  const disconnect = () => activeTransportRef.current?.close();

  if (!globalThis.crypto?.subtle || !globalThis.isSecureContext) {
    return (
      <main className="startup-error">
        <ShieldCheck size={25} />
        <h1>Secure browser context required</h1>
        <p>Quickdrop needs HTTPS and the Web Crypto API. Open the Vercel HTTPS URL or use localhost for development.</p>
      </main>
    );
  }

  if (workspace) {
    return (
      <Workspace
        connection={workspace.connection}
        peerName={workspace.peerName}
        onDisconnect={disconnect}
      />
    );
  }

  return (
    <>
      <PairingScreen
        isHost={isHost}
        pairing={pairing}
        error={error}
        onPairCode={(code) => joinPeer({ code })}
        onPairQr={joinPeer}
        onRefresh={() => startHostPeer()}
      />
      {isHost && !peerReady && !error && (
        <div className="connection-toast"><span className="session-indicator" /> Connecting to PeerJS signaling…</div>
      )}
    </>
  );
}
