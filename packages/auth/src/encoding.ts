const encoder = new TextEncoder();

export function base64urlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Returns `undefined` for input that is not canonical unpadded base64url. Spellings that differ
 * only in the unused trailing bits are refused, so each byte string has exactly one encoding.
 */
export function base64urlDecode(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (text.length % 4 !== 0 && base64urlEncode(bytes) !== text) return undefined;
  return bytes;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Whether every dot-separated part of a compact token is canonical unpadded base64url. A token
 * that differs from another only in unused trailing bits decodes to the same bytes and so still
 * verifies; refusing it leaves each token exactly one accepted spelling, which matters wherever
 * tokens are compared, counted or revoked by their text.
 */
export function isCanonicalCompact(token: string): boolean {
  for (const part of token.split('.')) {
    if (!/^[A-Za-z0-9_-]*$/.test(part)) return false;
    const spare = part.length % 4;
    if (spare === 1) return false;
    if (spare !== 0) {
      const last = ALPHABET.indexOf(part[part.length - 1]!);
      if ((last & (spare === 2 ? 15 : 3)) !== 0) return false;
    }
  }
  return true;
}

export function hexEncode(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * SHA-256 as lowercase hex. Store this instead of an API token and look the digest up, so the
 * token itself never needs comparing.
 */
export async function sha256Hex(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const data = typeof value === 'string' ? encoder.encode(value) : value;
  return hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

/** A URL-safe random token with `bytes` bytes of entropy (32 by default). */
export function randomToken(bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 1024) {
    throw new RangeError('A random token needs a whole number of bytes, from 16 to 1024');
  }
  return base64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * Compares two secrets without revealing where they differ or how long they are. Both sides are
 * hashed to a fixed size first, then compared in constant time.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  // A missing value on both sides, such as an unset secret and an absent header, must never
  // count as a match.
  if (typeof a !== 'string' || typeof b !== 'string') {
    throw new TypeError('timingSafeEqual compares two strings');
  }
  if (a === '' || b === '') return false;
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const x = new Uint8Array(left);
  const y = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
