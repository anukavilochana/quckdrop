const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MANUAL_CODE_SALT = encoder.encode('quickdrop-manual-pair-v1');
const PBKDF2_ITERATIONS = 600_000;

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError('Invalid encrypted data encoding.');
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
    throw new TypeError('AES-GCM room secrets must be 256 bits.');
  }
  return globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function createIv() {
  return globalThis.crypto.getRandomValues(new Uint8Array(12));
}

export async function generateRoomSecretKey() {
  return bytesToBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

export async function deriveCodeSecretKey(code) {
  const normalizedCode = String(code).replace(/\D/g, '');
  if (!/^\d{6}$/.test(normalizedCode)) {
    throw new TypeError('Enter a valid six-digit pairing code.');
  }
  const material = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(`quickdrop:${normalizedCode}`),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: MANUAL_CODE_SALT, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function importRoomSecretKey(secretKey) {
  return resolveKey(secretKey);
}

export async function encryptData(data, secretKey) {
  const key = await resolveKey(secretKey);
  const iv = createIv();
  const plaintext = encoder.encode(JSON.stringify(data));
  const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return {
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
  };
}

export async function decryptData(encrypted, secretKey) {
  if (!encrypted || typeof encrypted.iv !== 'string' || typeof encrypted.ciphertext !== 'string') {
    throw new TypeError('Encrypted message is missing its authentication data.');
  }
  const key = await resolveKey(secretKey);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(encrypted.iv) },
    key,
    base64UrlToBytes(encrypted.ciphertext),
  );
  return JSON.parse(decoder.decode(plaintext));
}

export async function encryptBytes(bytes, secretKey) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('File chunks must be Uint8Array values.');
  const key = await resolveKey(secretKey);
  const iv = createIv();
  const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return {
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
  };
}

export async function decryptBytes(encrypted, secretKey) {
  if (!encrypted || typeof encrypted.iv !== 'string' || typeof encrypted.ciphertext !== 'string') {
    throw new TypeError('Encrypted file chunk is malformed.');
  }
  const key = await resolveKey(secretKey);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(encrypted.iv) },
    key,
    base64UrlToBytes(encrypted.ciphertext),
  );
  return new Uint8Array(plaintext);
}

export function readPairingFragment(fragment = globalThis.location.hash) {
  const params = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : fragment);
  return params.get('key') || params.get('k');
}

export function generateNonce() {
  return bytesToBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(24)));
}
