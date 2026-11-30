export interface CookieOptions {
  /** Defaults to `/`. */
  path?: string;
  domain?: string;
  /** Lifetime in seconds. Omit for a session cookie. */
  maxAge?: number;
  expires?: Date;
  /** Defaults to `true`. */
  httpOnly?: boolean;
  /** Defaults to `true`. */
  secure?: boolean;
  /** Defaults to `Lax`. */
  sameSite?: 'Strict' | 'Lax' | 'None';
  partitioned?: boolean;
}

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Printable ASCII without whitespace, double quote, comma, semicolon or backslash. A `%` is left
// out as well: parsing decodes escapes, so a literal one has to be encoded to survive.
const VALUE = /^[!#$&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]*$/;
// A path starts with `/` and holds printable ASCII other than `;`.
const PATH = /^\/[\x20-\x3a\x3c-\x7e]*$/;
const DOMAIN = /^\.?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const SAME_SITE: Record<string, 'Strict' | 'Lax' | 'None'> = {
  strict: 'Strict',
  lax: 'Lax',
  none: 'None',
};

function decode(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parses a `Cookie` header. When a name repeats, the first occurrence wins. */
export function parseCookies(header: string | null | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (!header) return cookies;
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    if (name === '' || name in cookies) continue;
    let value = pair.slice(eq + 1).trim();
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    cookies[name] = decode(value);
  }
  return cookies;
}

export function getCookie(request: Request, name: string): string | undefined {
  return parseCookies(request.headers.get('cookie'))[name];
}

/**
 * Builds a `Set-Cookie` value. Cookies are `HttpOnly`, `Secure`, `SameSite=Lax` and scoped to `/`
 * unless told otherwise, and the `__Host-` and `__Secure-` prefix rules are enforced. The value is
 * percent-encoded when it contains characters a cookie cannot carry.
 */
export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  if (!NAME.test(name)) throw new TypeError(`Invalid cookie name: ${name}`);
  const path = options.path ?? '/';
  const secure = options.secure ?? true;
  if (typeof value !== 'string') throw new TypeError('Cookie value must be a string');
  // Written out from a fixed list, so the attribute can never carry anything else.
  const sameSite = SAME_SITE[String(options.sameSite ?? 'Lax').toLowerCase()];
  if (sameSite === undefined) throw new TypeError('Cookie sameSite must be Strict, Lax or None');
  if (typeof path !== 'string' || !PATH.test(path)) {
    throw new TypeError('Cookie path must start with "/" and contain no ";" or control characters');
  }
  if (options.domain !== undefined && !DOMAIN.test(String(options.domain))) {
    throw new TypeError('Cookie domain must be a host name');
  }
  // Browsers match the prefixes without regard to case.
  const prefix = name.toLowerCase();
  if (prefix.startsWith('__host-') && (!secure || path !== '/' || options.domain !== undefined)) {
    throw new TypeError('A __Host- cookie must be Secure, have Path=/ and no Domain');
  }
  if (prefix.startsWith('__secure-') && !secure) {
    throw new TypeError('A __Secure- cookie must be Secure');
  }
  if (options.partitioned && !secure) {
    throw new TypeError('A Partitioned cookie must be Secure');
  }
  if (sameSite === 'None' && !secure) {
    throw new TypeError('A SameSite=None cookie must be Secure');
  }

  if (
    options.maxAge !== undefined &&
    !(typeof options.maxAge === 'number' && Math.abs(options.maxAge) <= 1e10)
  ) {
    throw new RangeError('Cookie maxAge must be a number of seconds');
  }
  if (options.expires !== undefined && Number.isNaN(options.expires.getTime())) {
    throw new RangeError('Cookie expires must be a valid date');
  }

  let cookie = `${name}=${VALUE.test(value) ? value : encodeURIComponent(value)}; Path=${path}`;
  if (options.domain !== undefined) cookie += `; Domain=${options.domain}`;
  if (options.maxAge !== undefined) cookie += `; Max-Age=${Math.trunc(options.maxAge)}`;
  if (options.expires !== undefined) cookie += `; Expires=${options.expires.toUTCString()}`;
  if (options.httpOnly ?? true) cookie += '; HttpOnly';
  if (secure) cookie += '; Secure';
  cookie += `; SameSite=${sameSite}`;
  if (options.partitioned) cookie += '; Partitioned';
  return cookie;
}

/** Builds a `Set-Cookie` value that removes a cookie. Path and domain must match the original. */
export function expireCookie(
  name: string,
  options: Pick<CookieOptions, 'path' | 'domain' | 'secure' | 'sameSite' | 'partitioned'> = {},
): string {
  return serializeCookie(name, '', { ...options, maxAge: 0, expires: new Date(0) });
}
