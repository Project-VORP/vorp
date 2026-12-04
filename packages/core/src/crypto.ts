/**
 * AES-256-GCM encryption/decryption using Web Crypto API.
 * Works in browsers, Node 20+, and React Native (with polyfill).
 */

const ALGO = "AES-GCM";
const KEY_LENGTH = 256;
const IV_LENGTH = 12; // 96-bit IV recommended for GCM

function getCrypto(): Crypto {
  if (typeof globalThis.crypto !== "undefined") return globalThis.crypto;
  throw new Error("Web Crypto API not available in this environment");
}

export async function generateKey(): Promise<CryptoKey> {
  return getCrypto().subtle.generateKey(
    { name: ALGO, length: KEY_LENGTH },
    true, // extractable — needed to share with recipient
    ["encrypt", "decrypt"]
  );
}

export async function exportKey(key: CryptoKey): Promise<string> {
  const raw = await getCrypto().subtle.exportKey("raw", key);
  return bufferToBase64(raw);
}

export async function importKey(base64: string): Promise<CryptoKey> {
  const raw = base64ToBuffer(base64);
  return getCrypto().subtle.importKey("raw", raw, { name: ALGO }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encrypt(
  data: ArrayBuffer,
  key: CryptoKey
): Promise<ArrayBuffer> {
  const iv = getCrypto().getRandomValues(new Uint8Array(IV_LENGTH));
  const ciphertext = await getCrypto().subtle.encrypt(
    { name: ALGO, iv },
    key,
    data
  );
  // Prepend IV to ciphertext so we can extract it on decrypt
  const result = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
  result.set(iv, 0);
  result.set(new Uint8Array(ciphertext), IV_LENGTH);
  return result.buffer;
}

export async function decrypt(
  data: ArrayBuffer,
  key: CryptoKey
): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(data);
  const iv = bytes.slice(0, IV_LENGTH);
  const ciphertext = bytes.slice(IV_LENGTH);
  return getCrypto().subtle.decrypt({ name: ALGO, iv }, key, ciphertext);
}

// --- Base64 helpers ---

function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}
