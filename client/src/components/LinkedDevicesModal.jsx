import { useState } from 'react';
import { Laptop, Smartphone, X } from 'lucide-react';

export default function LinkedDevicesModal({ open, devices, onClose, onUnlink }) {
  const [busyLink, setBusyLink] = useState('');
  const [error, setError] = useState('');
  if (!open) return null;

  const unlink = async (device) => {
    setBusyLink(device.linkId);
    setError('');
    try {
      await onUnlink(device);
    } catch (unlinkError) {
      setError(unlinkError.message);
    } finally {
      setBusyLink('');
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="devices-modal" role="dialog" aria-modal="true" aria-labelledby="devices-title">
        <header className="modal-header">
          <div>
            <span className="card-kicker">YOUR ACCOUNT</span>
            <h2 id="devices-title">Linked devices</h2>
          </div>
          <button className="icon-button" type="button" aria-label="Close linked devices" onClick={onClose}><X size={19} /></button>
        </header>
        <p className="modal-description">Devices you trust can reconnect automatically when they’re both online.</p>
        {devices.length ? (
          <ul className="linked-device-list">
            {devices.map((device) => (
              <li key={device.linkId}>
                <span className="linked-device-icon">{/Android|iOS|iPhone|iPad/i.test(`${device.platform} ${device.deviceName}`) ? <Smartphone size={19} /> : <Laptop size={19} />}</span>
                <span className="linked-device-details">
                  <strong>{device.deviceName || 'Linked device'}</strong>
                  <small>{device.platform || 'Device'} · {device.browser || 'Browser'}</small>
                  <small>Linked {new Date(device.createdAt).toLocaleDateString()}</small>
                </span>
                <button className="unlink-button" type="button" disabled={busyLink === device.linkId} onClick={() => unlink(device)}>
                  {busyLink === device.linkId ? 'Unlinking…' : 'Unlink / Remote Logout'}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty-devices">
            <Laptop size={25} />
            <strong>No linked devices yet</strong>
            <span>Choose “Keep this device linked” the next time you pair.</span>
          </div>
        )}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <div className="modal-security">Your shared secret is stored only in this browser.</div>
      </section>
    </div>
  );
}
