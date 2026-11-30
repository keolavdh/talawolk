// Journal file encryption.
//
// File layout (all integers big-endian):
//   0  .. 7   magic   "TALAWOLK"
//   8  .. 11  PBKDF2 iterations (uint32)
//   12 .. 27  salt (16 bytes)
//   28 .. 39  AES-GCM IV (12 bytes, fresh on every save)
//   40 .. end AES-256-GCM ciphertext (+16-byte tag) of the SQLite database,
//             gzip-compressed first. (Older files hold the raw database; the two are told
//             apart after decryption: gzip data starts 1F 8B, SQLite with "SQLite format 3".)
//
// The header (bytes 0..39) is bound to the ciphertext as additional
// authenticated data, so any tampering with it is detected.

const MAGIC = new TextEncoder().encode('TALAWOLK');
const HEADER_LEN = 40;
export const DEFAULT_ITERATIONS = 600_000;

export class WrongPasswordError extends Error {
  constructor() { super('Wrong password, or the file is damaged.'); }
}
export class NotAJournalError extends Error {
  constructor() { super('This file is not a journal file.'); }
}

export async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** A key bundle holds everything needed to encrypt again without the password. */
export async function newKeyBundle(password, iterations = DEFAULT_ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { key: await deriveKey(password, salt, iterations), salt, iterations };
}

export function isJournalFile(bytes) {
  if (bytes.length < HEADER_LEN + 16) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false;
  return true;
}

// ---- compression (the browser's built-in gzip; no library needed) ----
const canCompress = typeof CompressionStream === 'function';
async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
export async function gzip(bytes) { return canCompress ? pipe(bytes, new CompressionStream('gzip')) : bytes; }
async function maybeGunzip(bytes) {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes; // uncompressed (older file)
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This browser is too old to open compressed journals. Please update it (Safari 16.4 or later).');
  }
  return pipe(bytes, new DecompressionStream('gzip'));
}

export async function encrypt(plain, bundle) {
  plain = await gzip(plain);
  const header = new Uint8Array(HEADER_LEN);
  header.set(MAGIC, 0);
  new DataView(header.buffer).setUint32(8, bundle.iterations);
  header.set(bundle.salt, 12);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  header.set(iv, 28);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header }, bundle.key, plain));
  const out = new Uint8Array(HEADER_LEN + ct.length);
  out.set(header, 0);
  out.set(ct, HEADER_LEN);
  return out;
}

/** Returns { plain, bundle } or throws WrongPasswordError / NotAJournalError. */
export async function decrypt(bytes, password) {
  if (!isJournalFile(bytes)) throw new NotAJournalError();
  const header = bytes.slice(0, HEADER_LEN);
  const iterations = new DataView(header.buffer).getUint32(8);
  if (iterations < 10_000 || iterations > 10_000_000) throw new NotAJournalError();
  const salt = header.slice(12, 28);
  const iv = header.slice(28, 40);
  const key = await deriveKey(password, salt, iterations);
  try {
    var plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: header }, key, bytes.subarray(HEADER_LEN)));
  } catch {
    throw new WrongPasswordError();
  }
  return { plain: await maybeGunzip(plain), bundle: { key, salt, iterations } };
}

/** Salt and iteration count of a journal file (to tell whether a key bundle fits it). */
export function headerInfo(bytes) {
  if (!isJournalFile(bytes)) throw new NotAJournalError();
  return { iterations: new DataView(bytes.buffer, bytes.byteOffset).getUint32(8), salt: bytes.slice(12, 28) };
}
export function sameKey(bytes, bundle) {
  const h = headerInfo(bytes);
  return h.iterations === bundle.iterations && h.salt.every((v, i) => v === bundle.salt[i]);
}
/** Decrypt with an already-derived key bundle (no password needed). */
export async function decryptWithBundle(bytes, bundle) {
  const header = bytes.slice(0, HEADER_LEN);
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: header.slice(28, 40), additionalData: header }, bundle.key, bytes.subarray(HEADER_LEN)));
  } catch {
    throw new WrongPasswordError();
  }
  return maybeGunzip(plain);
}
