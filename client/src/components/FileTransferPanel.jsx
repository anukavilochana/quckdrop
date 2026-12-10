import { useEffect, useRef, useState } from 'react';
import { Zip, ZipDeflate } from 'fflate';
import { AlertTriangle, Check, Download, File, FolderUp, LoaderCircle, Paperclip, ShieldCheck, X } from 'lucide-react';

const CHUNK_SIZE = 65_536;
const OFFER_TIMEOUT_MS = 120_000;
const EXECUTABLE_EXTENSION = /\.(exe|apk|bat|sh|msi|dmg|scr)$/i;

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function newTransferId() {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)))
    .map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function* fileChunks(file) {
  for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
    yield new Uint8Array(await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer());
  }
}

async function* zippedFileChunks(files, onSourceProgress) {
  const queue = [];
  let wakeReader = null;
  let finished = false;
  let aborted = false;
  let failure = null;
  let outputChain = Promise.resolve();

  const wake = () => {
    if (!wakeReader) return;
    const resolve = wakeReader;
    wakeReader = null;
    resolve();
  };

  const zip = new Zip((error, chunk, final) => {
    if (error) {
      failure = error;
      finished = true;
      wake();
      return;
    }
    if (!aborted && chunk?.length) {
      outputChain = outputChain.then(() => {
        if (aborted) return;
        return new Promise((resolve) => {
          queue.push({ chunk, resolve });
          wake();
        });
      });
    }
    if (final) {
      outputChain = outputChain.then(() => {
        finished = true;
        wake();
      });
    }
  });

  const producer = (async () => {
    try {
      let totalRead = 0;
      for (const file of files) {
        if (aborted) break;
        const path = file.webkitRelativePath || file.name;
        const entry = new ZipDeflate(path, { level: 3 });
        zip.add(entry);
        for await (const chunk of fileChunks(file)) {
          if (aborted) break;
          entry.push(chunk, false);
          totalRead += chunk.byteLength;
          onSourceProgress(totalRead);
          await outputChain;
        }
        if (aborted) break;
        entry.push(new Uint8Array(0), true);
        await outputChain;
      }
      if (!aborted) {
        zip.end();
        await outputChain;
      }
      finished = true;
      wake();
    } catch (zipError) {
      failure = zipError;
      finished = true;
      wake();
    }
  })();

  try {
    while (!finished || queue.length) {
      if (queue.length) {
        const next = queue.shift();
        next.resolve();
        yield next.chunk;
      } else if (failure) {
        throw failure;
      } else {
        await new Promise((resolve) => { wakeReader = resolve; });
      }
    }
    if (failure) throw failure;
  } finally {
    aborted = true;
    for (const pending of queue.splice(0)) pending.resolve();
    wake();
    await producer;
    zip.terminate();
  }
}

export default function FileTransferPanel({ connection }) {
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [outgoing, setOutgoing] = useState(null);
  const [incomingOffer, setIncomingOffer] = useState(null);
  const [incomingProgress, setIncomingProgress] = useState(null);
  const [download, setDownload] = useState(null);
  const [error, setError] = useState('');
  const [wakeNote, setWakeNote] = useState('');
  const [copied, setCopied] = useState(false);
  const fileInput = useRef(null);
  const folderInput = useRef(null);
  const incomingChunks = useRef([]);
  const incomingTransferId = useRef(null);
  const incomingReceivedBytes = useRef(0);
  const outgoingTransferId = useRef(null);
  const offerResponse = useRef(null);
  const cancelledTransfer = useRef(false);
  const incomingStartedAt = useRef(0);

  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '');
    folderInput.current?.setAttribute('directory', '');
  }, []);

  useEffect(() => {
    if (!download?.url) return undefined;
    return () => URL.revokeObjectURL(download.url);
  }, [download?.url]);

  useEffect(() => connection.subscribe((message) => {
    if (message.type === 'file-offer') {
      if (incomingOffer || incomingTransferId.current) {
        connection.send({ type: 'file-decline', transferId: message.transferId })
          .catch((sendError) => setError(sendError.message));
        return;
      }
      setError('');
      setDownload(null);
      setIncomingOffer(message);
      setIncomingProgress(null);
      return;
    }

    if (message.type === 'file-accept' || message.type === 'file-decline') {
      if (offerResponse.current?.transferId === message.transferId) {
        offerResponse.current.resolve(message.type === 'file-accept');
        offerResponse.current = null;
      }
      return;
    }

    if (message.type === 'file-chunk' && incomingTransferId.current === message.transferId) {
      incomingChunks.current.push(message.bytes);
      incomingReceivedBytes.current += message.bytes.byteLength;
      const elapsedSeconds = Math.max(0.1, (performance.now() - incomingStartedAt.current) / 1000);
      setIncomingProgress({
        progressBytes: message.progressBytes,
        totalBytes: message.totalBytes,
        receivedBytes: incomingReceivedBytes.current,
        speed: incomingReceivedBytes.current / elapsedSeconds,
      });
      return;
    }

    if (message.type === 'file-complete' && incomingTransferId.current === message.transferId) {
      const blob = new Blob(incomingChunks.current, { type: message.mimeType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      setDownload({ url, name: message.name, size: blob.size });
      setIncomingProgress(null);
      setIncomingOffer(null);
      incomingChunks.current = [];
      incomingTransferId.current = null;
      incomingReceivedBytes.current = 0;
      return;
    }

    if (message.type === 'file-cancel') {
      if (incomingTransferId.current === message.transferId) {
        incomingChunks.current = [];
        incomingTransferId.current = null;
        incomingReceivedBytes.current = 0;
        setIncomingOffer(null);
        setIncomingProgress(null);
      } else if (incomingOffer?.transferId === message.transferId) {
        setIncomingOffer(null);
      }
      if (outgoingTransferId.current === message.transferId) cancelledTransfer.current = true;
    }
  }), [connection, incomingOffer]);

  useEffect(() => {
    const transferring = outgoing?.status === 'sending' || incomingTransferId.current;
    if (!transferring) {
      setWakeNote('');
      return undefined;
    }
    let active = true;
    let lock;
    if (!navigator.wakeLock?.request) {
      setWakeNote('Keep this screen awake during the transfer.');
      return undefined;
    }
    navigator.wakeLock.request('screen').then((wakeLock) => {
      if (active) lock = wakeLock;
      else wakeLock.release();
    }).catch(() => {
      if (active) setWakeNote('Keep this screen awake during the transfer.');
    });
    return () => {
      active = false;
      if (lock) lock.release().catch(() => {});
    };
  }, [outgoing?.status, Boolean(incomingProgress)]);

  const addFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (outgoing?.status === 'waiting' || outgoing?.status === 'sending') return;
    setSelectedFiles(files);
    setError('');
    setDownload(null);
    setOutgoing(null);
  };

  const acceptIncoming = async () => {
    if (!incomingOffer) return;
    try {
      incomingChunks.current = [];
      incomingReceivedBytes.current = 0;
      incomingTransferId.current = incomingOffer.transferId;
      incomingStartedAt.current = performance.now();
      await connection.send({ type: 'file-accept', transferId: incomingOffer.transferId });
      setIncomingProgress({ progressBytes: 0, totalBytes: incomingOffer.size, receivedBytes: 0, speed: 0 });
    } catch (acceptError) {
      incomingTransferId.current = null;
      setError(`Could not accept this file: ${acceptError.message}`);
    }
  };

  const declineIncoming = async () => {
    if (!incomingOffer) return;
    try {
      await connection.send({ type: 'file-decline', transferId: incomingOffer.transferId });
      setIncomingOffer(null);
    } catch (declineError) {
      setError(`Could not decline this file: ${declineError.message}`);
    }
  };

  const sendFiles = async () => {
    if (!selectedFiles.length || outgoing) return;
    const files = selectedFiles;
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    const shouldZip = files.length > 1 || files.some((file) => file.webkitRelativePath);
    const folderName = files[0].webkitRelativePath?.split('/')[0];
    const transferId = newTransferId();
    const name = shouldZip ? `${folderName || 'quickdrop-files'}.zip` : files[0].name;
    const mimeType = shouldZip ? 'application/zip' : files[0].type || 'application/octet-stream';

    cancelledTransfer.current = false;
    outgoingTransferId.current = transferId;
    setError('');
    setOutgoing({ status: 'waiting', name, progress: 0, speed: 0 });

    const accepted = new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        offerResponse.current = null;
        reject(new Error('The receiver did not respond to the file offer.'));
      }, OFFER_TIMEOUT_MS);
      offerResponse.current = {
        transferId,
        resolve(value) {
          window.clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          window.clearTimeout(timer);
          reject(error);
        },
      };
    });
    accepted.catch(() => {});

    let offerSent = false;
    try {
      await connection.send({
        type: 'file-offer',
        transferId,
        name,
        size: totalBytes,
        fileCount: files.length,
        zipped: shouldZip,
        mimeType,
      });
      offerSent = true;
      if (!await accepted) {
        throw new Error(cancelledTransfer.current ? 'Transfer cancelled.' : 'The receiver declined this transfer.');
      }

      setOutgoing({ status: 'sending', name, progress: 0, speed: 0 });
      const startedAt = performance.now();
      let sentBytes = 0;
      let sourceProgress = 0;

      const sendChunk = async (chunk) => {
        if (cancelledTransfer.current) throw new Error('Transfer cancelled.');
        for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_SIZE) {
          const part = chunk.subarray(offset, Math.min(offset + CHUNK_SIZE, chunk.byteLength));
          sentBytes += part.byteLength;
          await connection.sendBytes({
            type: 'file-chunk',
            transferId,
            progressBytes: shouldZip ? sourceProgress : sentBytes,
            totalBytes,
          }, part);
          const elapsedSeconds = Math.max(0.1, (performance.now() - startedAt) / 1000);
          setOutgoing({
            status: 'sending',
            name,
            progress: Math.min(99, Math.floor(((shouldZip ? sourceProgress : sentBytes) / Math.max(1, totalBytes)) * 100)),
            speed: sentBytes / elapsedSeconds,
          });
        }
      };

      if (shouldZip) {
        for await (const chunk of zippedFileChunks(files, (value) => { sourceProgress = value; })) {
          await sendChunk(chunk);
        }
      } else {
        for await (const chunk of fileChunks(files[0])) {
          sourceProgress += chunk.byteLength;
          await sendChunk(chunk);
        }
      }

      if (cancelledTransfer.current) throw new Error('Transfer cancelled.');
      await connection.send({ type: 'file-complete', transferId, name, mimeType });
      setOutgoing({ status: 'complete', name, progress: 100, speed: sentBytes / Math.max(0.1, (performance.now() - startedAt) / 1000) });
      setSelectedFiles([]);
    } catch (transferError) {
      if (transferError.message === 'Transfer cancelled.') {
        await connection.send({ type: 'file-cancel', transferId }).catch(() => {});
      } else {
        if (offerSent) {
          await connection.send({ type: 'file-cancel', transferId }).catch(() => {});
        }
        setError(`File transfer failed: ${transferError.message}`);
      }
      if (offerResponse.current?.transferId === transferId) {
        offerResponse.current.reject(transferError);
        offerResponse.current = null;
      }
      setOutgoing(null);
    } finally {
      if (offerResponse.current?.transferId === transferId) offerResponse.current = null;
      if (outgoingTransferId.current === transferId) outgoingTransferId.current = null;
    }
  };

  const cancelTransfer = async () => {
    cancelledTransfer.current = true;
    if (outgoing?.status === 'waiting' && offerResponse.current) {
      const response = offerResponse.current;
      offerResponse.current = null;
      response.resolve(false);
    }
    if (incomingTransferId.current) {
      const transferId = incomingTransferId.current;
      incomingTransferId.current = null;
      incomingChunks.current = [];
      incomingReceivedBytes.current = 0;
      setIncomingProgress(null);
      setIncomingOffer(null);
      await connection.send({ type: 'file-cancel', transferId })
        .catch((sendError) => setError(sendError.message));
    }
  };

  const copyFileName = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText(download.name);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch (copyError) {
      setError(`Could not copy the filename: ${copyError.message}`);
    }
  };

  const isExecutable = incomingOffer && EXECUTABLE_EXTENSION.test(incomingOffer.name);

  return (
    <section className="transfer-panel file-transfer-panel">
      <header className="transfer-panel-heading">
        <div>
          <span className="card-kicker">PRIVATE FILE TRANSFER</span>
          <h2>Send files or folders</h2>
        </div>
        <span className="encrypted-pill"><ShieldCheck size={13} /> Encrypted</span>
      </header>

      <div
        className="file-drop-zone"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => { event.preventDefault(); addFiles(event.dataTransfer.files); }}
      >
        <input ref={fileInput} className="sr-only" type="file" multiple onChange={(event) => addFiles(event.target.files)} />
        <input ref={folderInput} className="sr-only" type="file" multiple onChange={(event) => addFiles(event.target.files)} />
        <span className="drop-icon"><Paperclip size={20} /></span>
        <strong>Drop files here</strong>
        <span>Multiple files and folders are compressed into a ZIP as they stream.</span>
        <div className="file-picker-actions">
          <button className="secondary-button" type="button" onClick={() => fileInput.current?.click()}><File size={15} /> Choose files</button>
          <button className="secondary-button" type="button" onClick={() => folderInput.current?.click()}><FolderUp size={15} /> Choose folder</button>
        </div>
      </div>

      {selectedFiles.length > 0 && (
        <div className="selected-files">
          <div className="selected-files-summary">
            <strong>{selectedFiles.length === 1 ? selectedFiles[0].name : `${selectedFiles.length} files`}</strong>
            <span>{formatSize(selectedFiles.reduce((total, file) => total + file.size, 0))}{selectedFiles.length > 1 || selectedFiles.some((file) => file.webkitRelativePath) ? ' · ZIP' : ''}</span>
          </div>
          <button className="primary-button" type="button" onClick={sendFiles} disabled={outgoing?.status === 'waiting' || outgoing?.status === 'sending'}>
            Send {selectedFiles.length > 1 || selectedFiles.some((file) => file.webkitRelativePath) ? 'ZIP' : 'file'}
          </button>
        </div>
      )}

      {outgoing && (
        <div className="transfer-progress-card">
          <div className="progress-title">
            <span>{outgoing.status === 'waiting' ? 'Waiting for acceptance' : outgoing.status === 'complete' ? 'Transfer complete' : outgoing.name}</span>
            {outgoing.status === 'complete' ? <Check size={16} /> : <button className="icon-button" type="button" onClick={cancelTransfer} aria-label="Cancel transfer"><X size={15} /></button>}
          </div>
          {outgoing.status !== 'waiting' && (
            <>
              <div className="progress-track"><span style={{ width: `${outgoing.progress}%` }} /></div>
              <div className="progress-details"><span>{outgoing.progress}%</span><span>{formatSize(outgoing.speed)}/s</span></div>
            </>
          )}
        </div>
      )}

      {incomingOffer && (
        <div className={`incoming-file-card ${isExecutable ? 'has-executable-warning' : ''}`}>
          <div className="incoming-file-icon"><File size={20} /></div>
          <div className="incoming-file-info">
            <strong>{incomingOffer.name}</strong>
            <span>{formatSize(incomingOffer.size)}{incomingOffer.zipped ? ` · ZIP with ${incomingOffer.fileCount} items` : ''}</span>
          </div>
          {isExecutable && (
            <div className="executable-warning" role="alert">
              <AlertTriangle size={16} />
              <span>Executable file. Only accept it if you trust the sender.</span>
            </div>
          )}
          {incomingProgress ? (
            <>
              <div className="progress-track"><span style={{ width: `${Math.min(99, Math.floor((incomingProgress.progressBytes / Math.max(1, incomingProgress.totalBytes)) * 100))}%` }} /></div>
              <div className="progress-details">
                <span>{formatSize(incomingProgress.receivedBytes)} received</span>
                <span>{formatSize(incomingProgress.speed)}/s</span>
              </div>
              <button className="text-action cancel-transfer" type="button" onClick={cancelTransfer}>Cancel transfer</button>
            </>
          ) : (
            <div className="incoming-actions">
              <button className="secondary-button" type="button" onClick={declineIncoming}>Decline</button>
              <button className="primary-button" type="button" onClick={acceptIncoming}>
                <ShieldCheck size={15} /> Accept
              </button>
            </div>
          )}
        </div>
      )}

      {download && (
        <div className="download-ready">
          <span className="download-ready-icon"><Check size={17} /></span>
          <div className="download-ready-info"><strong>{download.name}</strong><span>Ready · {formatSize(download.size)}</span></div>
          <a className="primary-button download-button" href={download.url} download={download.name}><Download size={15} /> Download</a>
          <button className="icon-button" type="button" onClick={copyFileName} aria-label="Copy filename">
            {copied ? <Check size={15} /> : <Paperclip size={15} />}
          </button>
        </div>
      )}

      {wakeNote && <p className="wake-note"><ShieldCheck size={13} /> {wakeNote}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      <p className="transfer-safety-note"><ShieldCheck size={13} /> Incoming files are never opened automatically.</p>
      {outgoing?.status === 'sending' && <span className="sr-only" aria-live="polite"><LoaderCircle className="spin" size={14} /> Sending</span>}
    </section>
  );
}
