import { useEffect, useMemo, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { ArrowRight, Camera, CircleHelp, Link2, LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';

function parseQrValue(value) {
  const url = new URL(value);
  const code = url.searchParams.get('code');
  const key = new URLSearchParams(url.hash.slice(1)).get('key');
  if (!/^\d{6}$/.test(code || '') || !key) {
    throw new Error('That QR code is not a valid Quickdrop pairing link.');
  }
  return { code, key };
}

export default function PairingScreen({
  isHost,
  pairing,
  error,
  onPairCode,
  onPairQr,
  onRefresh,
}) {
  const [code, setCode] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [remaining, setRemaining] = useState(30);
  const scanContainerId = 'quickdrop-qr-reader';
  const qrUrl = useMemo(() => (
    pairing?.code && pairing?.key
      ? `${window.location.origin}/?code=${pairing.code}#key=${encodeURIComponent(pairing.key)}`
      : ''
  ), [pairing?.code, pairing?.key]);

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
    import('html5-qrcode').then(async ({ Html5Qrcode }) => {
      if (!active) return;
      scanner = new Html5Qrcode(scanContainerId);
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        async (decodedText) => {
          if (!active) return;
          active = false;
          await scanner.stop().catch(() => {});
          setScanOpen(false);
          setScanError('');
          try {
            await onPairQr(parseQrValue(decodedText));
          } catch (scanFailure) {
            setScanError(scanFailure.message || 'Could not join with that QR code.');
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
      if (scanner?.isScanning) scanner.stop().then(() => scanner.clear()).catch(() => {});
    };
  }, [scanOpen, onPairQr]);

  const submitCode = async (event) => {
    event.preventDefault();
    const normalizedCode = code.replace(/\D/g, '');
    if (!/^\d{6}$/.test(normalizedCode)) return;
    setCodeBusy(true);
    try {
      await onPairCode(normalizedCode);
    } catch (pairError) {
      setScanError(pairError.message || 'Could not join with that code.');
    } finally {
      setCodeBusy(false);
    }
  };

  return (
    <main className="pairing-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Quickdrop home">
          <span className="brand-mark"><Link2 size={19} /></span>
          <span>quick<span className="brand-light">drop</span></span>
        </a>
        <span className="peerjs-badge"><span /> Peer-to-peer</span>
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
                <span className={`socket-state ${pairing ? 'online' : ''}`} title={pairing ? 'Ready to pair' : 'Connecting'}>
                  <span /> {pairing ? 'Ready' : 'Connecting'}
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
                <strong>{pairing?.code ? `${pairing.code.slice(0, 3)} - ${pairing.code.slice(3)}` : '--- - ---'}</strong>
                <span className="code-timer"><span className="timer-dot" /> Refreshes in {remaining}s</span>
              </div>
              <div className="card-footer host-footer">
                <span className="host-hint">The link expires after 30 seconds.</span>
                <button className="generate-button" type="button" onClick={onRefresh}>
                  <RefreshCw size={15} /> Generate New Code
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
              {(scanError || error) && <p className="inline-error" role="alert">{scanError || error}</p>}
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
                <button type="submit" disabled={code.replace(/\D/g, '').length !== 6 || codeBusy} aria-label="Submit code">
                  {codeBusy ? <LoaderCircle className="spin" size={17} /> : <ArrowRight size={18} />}
                </button>
              </form>
              <div className="guest-help"><CircleHelp size={15} /> Manual codes are convenient but less secure than scanning the QR.</div>
            </>
          )}
          {isHost && error && <p className="inline-error" role="alert">{error}</p>}
        </div>
      </section>

      <footer className="privacy-note"><ShieldCheck size={15} /> QR pairing uses a random end-to-end encryption key.</footer>
    </main>
  );
}
