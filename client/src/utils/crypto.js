const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError('The room secret is not valid base64url data');
  }
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function isCryptoKey(value) {
  return value !== null
    && typeof value === 'object'
    && value.type === 'secret'
    && value.algorithm?.name === 'AES-GCM';
}

async function resolveKey(key) {
  if (isCryptoKey(key)) return key;
  const raw = typeof key === 'string' ? base64UrlToBytes(key) : key;
  if (!(raw instanceof Uint8Array) || raw.byteLength !== 32) {
    throw new TypeError('AES-GCM room secrets must be 256 bits');
  }
  return globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function importRoomSecretKey(secretKey) {
  return resolveKey(secretKey);
}

export async function generateRoomSecretKey() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64Url(bytes);
}

export async function encryptData(data, secretKey) {
  const key = await resolveKey(secretKey);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(data));
  const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return {
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
  };
}

export async function decryptData(encrypted, secretKey) {
  if (!encrypted || typeof encrypted.iv !== 'string' || typeof encrypted.ciphertext !== 'string') {
    throw new TypeError('Encrypted data must include an IV and ciphertext');
  }
  const key = await resolveKey(secretKey);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(encrypted.iv) },
    key,
    base64UrlToBytes(encrypted.ciphertext),
  );
  return JSON.parse(decoder.decode(plaintext));
}

export function readPairingFragment(fragment = globalThis.location.hash) {
  const params = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : fragment);
  return {
    token: params.get('token') || params.get('t'),
    key: params.get('key') || params.get('k'),
  };
}
