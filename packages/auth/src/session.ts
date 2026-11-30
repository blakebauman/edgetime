import { type CookieOptions, expireCookie, getCookie, serializeCookie } from '@edgetime/http';
import { EncryptJWT, errors, jwtDecrypt } from 'jose';
import { isCanonicalCompact } from './encoding.ts';
import { assertSecrets, resolveSecret, type SealKey } from './seal.ts';

export interface SessionOptions {
  /** Secret the encryption key is derived from; at least 32 characters. */
  secret: SealKey;
  /** Retired secrets still accepted when reading, for rotation without signing users out. */
  previous?: readonly (SealKey | undefined)[];
  /** Session lifetime in seconds. */
  ttl: number;
  /** Cookie name. Defaults to `__Host-session`. */
  name?: string;
  /** Cookie attributes. `Max-Age` follows `ttl`. */
  cookie?: Omit<CookieOptions, 'maxAge' | 'expires'>;
}

export interface SessionCodec<T extends object> {
  /** Encrypts session data into a token. */
  seal(data: T): Promise<string>;
  /** Decrypts a token; `undefined` when it is missing, expired, tampered with or under an unknown key. */
  open(token: string | undefined): Promise<T | undefined>;
  /** Reads the session from a request's cookie. */
  read(request: Request): Promise<T | undefined>;
  /** A `Set-Cookie` value that stores the session. */
  cookie(data: T): Promise<string>;
  /** A `Set-Cookie` value that removes the session. */
  clear(): string;
}

const MAX_TOKEN_LENGTH = 4096;
const encoder = new TextEncoder();
const derived = new Map<string, Promise<Uint8Array>>();

/**
 * Derives a 256-bit content-encryption key from the secret with HKDF-SHA256. The cookie name is
 * part of the derivation, so two codecs that share a secret cannot open each other's sessions.
 */
function encryptionKey(secret: string, name: string): Promise<Uint8Array> {
  const cacheKey = `${name}\n${secret}`;
  let key = derived.get(cacheKey);
  if (!key) {
    if (derived.size >= 16) derived.clear();
    key = (async () => {
      const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, [
        'deriveBits',
      ]);
      const bits = await crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new Uint8Array(32),
          info: encoder.encode(`edgetime session v1 ${name}`),
        },
        material,
        256,
      );
      return new Uint8Array(bits);
    })();
    derived.set(cacheKey, key);
  }
  return key;
}

/**
 * Stateless sessions held in an encrypted cookie (JWE, `dir` + `A256GCM`). The browser can neither
 * read nor alter the contents. Nothing is stored server-side, so a session cannot be revoked
 * before it expires: keep `ttl` short or pair it with a server-side check where that matters.
 */
export function createSessionCodec<T extends object>(options: SessionOptions): SessionCodec<T> {
  const name = options.name ?? '__Host-session';
  assertSecrets([options.secret, ...(options.previous ?? [])]);
  if (!Number.isInteger(options.ttl) || options.ttl < 1) {
    throw new RangeError('Session ttl must be a whole number of seconds, 1 or more');
  }
  // Builds one cookie now, so a bad name or attribute stops start-up and not the first login.
  serializeCookie(name, 'x', { ...options.cookie, maxAge: options.ttl });

  const seal = async (data: T): Promise<string> => {
    const key = await encryptionKey(await resolveSecret(options.secret), name);
    const token = await new EncryptJWT({ data })
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + options.ttl)
      .encrypt(key);
    // Browsers drop a cookie this large without telling anyone, which would look like a logout.
    // The browser's limit covers the name, the `=` and the value together.
    if (name.length + 1 + token.length > MAX_TOKEN_LENGTH) {
      throw new RangeError(`Session is too large for a cookie (${token.length} characters)`);
    }
    return token;
  };

  const open = async (token: string | undefined): Promise<T | undefined> => {
    if (token === undefined || token.length > MAX_TOKEN_LENGTH) return undefined;
    if (!isCanonicalCompact(token)) return undefined;
    for (const candidate of [options.secret, ...(options.previous ?? [])]) {
      if (candidate === undefined) continue;
      const key = await encryptionKey(await resolveSecret(candidate), name);
      try {
        const { payload } = await jwtDecrypt(token, key, {
          keyManagementAlgorithms: ['dir'],
          contentEncryptionAlgorithms: ['A256GCM'],
          requiredClaims: ['exp'],
        });
        const { data } = payload;
        return typeof data === 'object' && data !== null ? (data as T) : undefined;
      } catch (error) {
        if (!(error instanceof errors.JOSEError)) throw error;
        // A wrong key and a tampered token look the same; try the next key.
      }
    }
    return undefined;
  };

  return {
    seal,
    open,
    read: (request) => open(getCookie(request, name)),
    cookie: async (data) =>
      serializeCookie(name, await seal(data), { ...options.cookie, maxAge: options.ttl }),
    clear: () => expireCookie(name, options.cookie),
  };
}
