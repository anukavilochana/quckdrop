import { useEffect, useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowRight, Camera, CircleHelp, Link2, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import { readPairingFragment } from '../utils/crypto.js';

function parseQrValue(value) {
  try {
    const url = new URL(value);
    const { token, key } = readPairingFragment(url.hash);
    if (token) return { token, key };
  } catch {
    const params = new URLSearchParams(value.startsWith('#') ? value.slice(1) : value);
    const token = params.get('token') || params.get('t');
    if (token) return { token, key: params.get('key') || params.get('k') };
  }
  throw new Error('That QR code is not a valid P2P Share pairing code.');
}

export default function PairingScreen({
  isHost,
  pairing,
  socketConnected,
  error,
  onPairCode,
  onPairQr,
  onRefresh,
  onPersistChange,
  persistLink,
  linkedCount,
  onOpenDevices,
}) {
  const [code, setCode] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [remaining, setRemaining] = useState(30);
  const scanContainerId = 'p2p-qr-reader';
  const qrUrl = useMemo(() => {
    if (!pairing?.token || !pairing?.key) return '';
    const fragment = new URLSearchParams({ token: pairing.token, key: pairing.key });
    return `${window.location.origin}${window.location.pathname}#${fragment}`;
  }, [pairing?.token, pairing?.key]);

  useEffect(() => {
    if (!pairing?.expiresAt) return undefined;
    const tick = () => setRemaining(Math.max(0, Math.ceil((pairing.expiresAt - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [pairing?.expiresAt]);

  useEffect(() => {
    if (!scanOpen) return undefined;
    let active = true;
    let scanner;
    import('html5-qrcode').then(({ Html5Qrcode }) => {
      if (!active) return;
      scanner = new Html5Qrcode(scanContainerId);
      return scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        (decodedText) => {
          if (!active) return;
          active = false;
          scanner.stop().catch(() => {});
          setScanOpen(false);
          setScanError('');
          try {
            onPairQr(parseQrValue(decodedText));
          } catch (scanFailure) {
            setScanError(scanFailure.message);
          }
        },
        () => {},
      );
    }).catch((cameraError) => {
      if (!active) return;
      setScanError(cameraError?.message || 'Camera access is unavailable. Enter the six-digit code instead.');
      setScanOpen(false);
    });
    return () => {
      active = false;
      if (scanner?.isScanning) {
        scanner.stop().then(() => scanner.clear()).catch(() => {});
      }
    };
  }, [scanOpen, onPairQr]);

  const submitCode = async (event) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(code.replace(/[\s-]/g, ''))) return;
    setCodeBusy(true);
    try {
      await onPairCode(code);
    } finally {
      setCodeBusy(false);
    }
  };

  return (
    <main className="pairing-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="P2P Share home">
          <span className="brand-mark"><Link2 size={19} /></span>
          <span>quick<span className="brand-light">drop</span></span>
        </a>
        <button className="devices-button" type="button" onClick={onOpenDevices}>
          <span className="connection-dot" />
          Linked devices{linkedCount ? <span className="device-count">{linkedCount}</span> : null}
        </button>
      </header>

      <section className="pairing-layout">
        <div className="pairing-intro">
          <div className="eyebrow"><ShieldCheck size={14} /> PRIVATE BY DESIGN</div>
          <h1>Everything you need,<br /><span>between your devices.</span></h1>
          <p>Share directly. Your files stay between you and the device you choose.</p>
        </div>

        <div className={`pairing-card ${isHost ? 'host-card' : 'guest-card'}`}>
          {isHost ? (
            <>
              <div className="card-heading">
                <div>
                  <span className="card-kicker">LINK A DEVICE</span>
                  <h2>Open Quickdrop on your phone</h2>
                </div>
                <span className={`socket-state ${socketConnected ? 'online' : ''}`} title={socketConnected ? 'Connected' : 'Connecting'}>
                  <span /> {socketConnected ? 'Ready' : 'Connecting'}
                </span>
              </div>
              {qrUrl ? (
                <div className="qr-frame">
                  <div className="qr-code"><QRCodeSVG value={qrUrl} size={220} level="M" includeMargin /></div>
                  <svg className="countdown-ring" viewBox="0 0 42 42" aria-label={`${remaining} seconds until code refresh`}>
                    <circle className="ring-track" cx="21" cy="21" r="18" />
                    <circle className="ring-progress" cx="21" cy="21" r="18" style={{ strokeDashoffset: `${113.1 * (1 - remaining / 30)}` }} />
                  </svg>
                </div>
              ) : (
                <div className="qr-loading"><LoaderCircle className="spin" size={28} /> Preparing secure link…</div>
              )}
              <div className="host-code">
                <span className="code-label">OR ENTER THIS CODE ON YOUR PHONE</span>
                <strong>{pairing?.code || '--- ---'}</strong>
                <span className="code-timer"><span className="timer-dot" /> Refreshes in {remaining}s</span>
              </div>
              <div className="card-footer">
                <label className="persist-option">
                  <input type="checkbox" checked={persistLink} onChange={(event) => onPersistChange(event.target.checked)} />
                  <span className="custom-check" />
                  <span>Keep this device linked</span>
                </label>
                <button className="icon-button" type="button" onClick={onRefresh} aria-label="Refresh pairing code" title="Refresh code">
                  <RefreshCw size={17} />
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="guest-heading">
                <span className="card-kicker">PAIR A DEVICE</span>
                <h2>Connect to your computer</h2>
                <p>Scan the QR code shown on the other device, or enter its code.</p>
              </div>
              {scanOpen ? (
                <div className="scanner-panel">
                  <div id={scanContainerId} />
                  <button className="text-button" type="button" onClick={() => setScanOpen(false)}>Cancel scanning</button>
                </div>
              ) : (
                <button className="scan-button" type="button" onClick={() => { setScanError(''); setScanOpen(true); }}>
                  <Camera size={19} /> Scan QR code <ArrowRight size={17} />
                </button>
              )}
              {scanError && <p className="inline-error">{scanError}</p>}
              <div className="divider"><span>OR ENTER A CODE</span></div>
              <form className="code-form" onSubmit={submitCode}>
                <label className="sr-only" htmlFor="pair-code">Six-digit pairing code</label>
                <input
                  id="pair-code"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  maxLength={7}
                  placeholder="000 000"
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/[^\d -]/g, '').slice(0, 7))}
                />
                <button type="submit" disabled={code.replace(/\D/g, '').length !== 6 || codeBusy || !socketConnected} aria-label="Submit code">
                  {codeBusy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={18} />}
                </button>
              </form>
              <label className="persist-option guest-persist">
                <input type="checkbox" checked={persistLink} onChange={(event) => onPersistChange(event.target.checked)} />
                <span className="custom-check" />
                <span>Keep this device linked</span>
              </label>
              <div className="guest-help"><CircleHelp size={15} /> Pairing codes refresh every 30 seconds.</div>
            </>
          )}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      </section>

      <footer className="privacy-note"><ShieldCheck size={15} /> End-to-end encrypted. Your keys never leave your devices.</footer>
    </main>
  );
}
