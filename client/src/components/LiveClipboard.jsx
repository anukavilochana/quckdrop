import { useEffect, useState } from 'react';
import { Check, Clipboard, ClipboardPaste, Copy, ExternalLink, Trash2 } from 'lucide-react';

function getContentKind(text) {
  const trimmed = text.trim();
  try {
    const url = new URL(trimmed);
    if (trimmed === text && ['http:', 'https:'].includes(url.protocol)) return 'link';
  } catch {
    // Text that is not a complete URL is treated as plain text or code.
  }
  return /\n|^\s*(const|let|var|function|class|import|export|SELECT|def|from)\b/m.test(text)
    ? 'code'
    : 'text';
}

function createItem(text, direction) {
  return {
    id: `${Date.now()}-${globalThis.crypto.getRandomValues(new Uint32Array(1))[0]}`,
    text,
    direction,
    createdAt: Date.now(),
    kind: getContentKind(text),
  };
}

export default function LiveClipboard({ connection }) {
  const [text, setText] = useState('');
  const [history, setHistory] = useState([]);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');

  useEffect(() => connection.subscribe((message) => {
    if (message.type !== 'clipboard' || typeof message.text !== 'string') return;
    setHistory((items) => [createItem(message.text, 'received'), ...items].slice(0, 100));
  }), [connection]);

  const sendText = async (value) => {
    const content = value.trim();
    if (!content) return;
    if (new TextEncoder().encode(content).byteLength > 1024 * 1024) {
      setError('Clipboard messages are limited to 1 MB.');
      return;
    }
    try {
      setError('');
      await connection.send({ type: 'clipboard', text: content });
      setHistory((items) => [createItem(content, 'sent'), ...items].slice(0, 100));
      setText('');
    } catch (sendError) {
      setError(`Could not send clipboard text: ${sendError.message}`);
    }
  };

  const pasteAndSend = async () => {
    if (!navigator.clipboard?.readText) {
      setError('Clipboard access is unavailable. Paste text into the box instead.');
      return;
    }
    try {
      const clipboardText = await navigator.clipboard.readText();
      await sendText(clipboardText);
    } catch (clipboardError) {
      setError(`Clipboard permission was denied: ${clipboardError.message}`);
    }
  };

  const copyText = async (item) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText(item.text);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId(''), 1500);
    } catch (copyError) {
      setError(`Could not copy text: ${copyError.message}`);
    }
  };

  return (
    <section className="transfer-panel clipboard-panel">
      <header className="transfer-panel-heading">
        <div>
          <span className="card-kicker">LIVE CLIPBOARD</span>
          <h2>Send text or links</h2>
        </div>
        <button className="text-icon-button" type="button" onClick={() => setHistory([])} disabled={!history.length}>
          <Trash2 size={15} /> Clear
        </button>
      </header>
      <form className="clipboard-compose" onSubmit={(event) => { event.preventDefault(); sendText(text); }}>
        <label className="sr-only" htmlFor="clipboard-message">Text or link to send</label>
        <textarea
          id="clipboard-message"
          rows="3"
          placeholder="Type a message, paste a link, or share an OTP…"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <div className="clipboard-actions">
          <button className="secondary-button" type="button" onClick={pasteAndSend}>
            <ClipboardPaste size={16} /> Paste &amp; Send
          </button>
          <button className="primary-button" type="submit" disabled={!text.trim()}>Send</button>
        </div>
      </form>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="clipboard-history" aria-live="polite">
        {history.length ? history.map((item) => (
          <article className="clipboard-item" key={item.id}>
            <div className="clipboard-item-meta">
              <span>{item.direction === 'sent' ? 'Sent' : 'Received'} · {new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              <span>{item.kind === 'link' ? 'Link' : item.kind === 'code' ? 'Code' : 'Text'}</span>
            </div>
            {item.kind === 'code' ? (
              <pre className="clipboard-code"><code>{item.text}</code></pre>
            ) : (
              <p className="clipboard-text">{item.text}</p>
            )}
            <div className="clipboard-item-actions">
              {item.kind === 'link' && (
                <a className="text-action" href={item.text} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={14} /> Open link
                </a>
              )}
              <button className="text-action" type="button" onClick={() => copyText(item)}>
                {copiedId === item.id ? <Check size={14} /> : <Copy size={14} />}
                {copiedId === item.id ? 'Copied' : 'Copy'}
              </button>
            </div>
          </article>
        )) : (
          <div className="clipboard-empty"><Clipboard size={18} /> Clipboard messages appear here until you disconnect.</div>
        )}
      </div>
    </section>
  );
}
