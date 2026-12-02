import { appendVary, HttpError, withHeaders } from '@edgetime/http';
import type { Middleware } from '@edgetime/router';

export interface CorsOptions {
  /**
   * Origins allowed to read responses: `'*'`, an exact origin, a list of them, or a predicate.
   * There is no default; decide deliberately.
   */
  origin: '*' | string | readonly string[] | ((origin: string) => boolean);
  /** Methods allowed in preflight. Defaults to the common set. */
  methods?: readonly string[];
  /**
   * Request headers allowed in preflight. Without credentials it defaults to echoing what the
   * browser asks for; with `credentials` it is required, so a credentialed caller is never
   * granted every header it names.
   */
  allowHeaders?: readonly string[];
  /** Response headers scripts may read. */
  exposeHeaders?: readonly string[];
  /** Allow cookies and HTTP auth. Cannot be combined with `origin: '*'`. */
  credentials?: boolean;
  /** Seconds a browser may cache the preflight. Defaults to 600. */
  maxAge?: number;
}

/** Refuses a header the platform would reject, when the middleware is made and not per request. */
function assertHeader(name: string, value: unknown): void {
  if (typeof value !== 'string') throw new TypeError(`Header ${name} must be a string`);
  new Headers().set(name, value);
}

/** An origin exactly as a browser sends it: scheme, host and any non-default port, nothing else. */
function assertOrigin(value: unknown): string {
  let parsed: string | undefined;
  try {
    parsed = typeof value === 'string' ? new URL(value).origin : undefined;
  } catch {
    // Reported below.
  }
  if (parsed === undefined || parsed === 'null' || parsed !== value) {
    throw new TypeError(
      `An origin must be written as a browser sends it, such as https://app.example.com: ${String(value)}`,
    );
  }
  return parsed;
}

/** Method and header names are tokens; anything else would not survive in a header. */
function assertTokens(name: string, values: unknown): void {
  const ok =
    Array.isArray(values) &&
    values.every(
      (value) => typeof value === 'string' && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value),
    );
  if (!ok) throw new TypeError(`CORS ${name} must be a list of method or header names`);
}

const DEFAULT_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Answers preflight requests and adds CORS headers to responses for allowed origins. */
export function cors(options: CorsOptions): Middleware {
  const { origin } = options;
  if (origin === '*' && options.credentials) {
    throw new TypeError('CORS credentials cannot be combined with origin "*"');
  }
  if (options.credentials && options.allowHeaders === undefined) {
    throw new TypeError('CORS credentials need an explicit allowHeaders list');
  }
  if (typeof origin !== 'function' && origin !== '*') {
    if (typeof origin === 'string') assertOrigin(origin);
    else if (Array.isArray(origin)) origin.forEach(assertOrigin);
    else throw new TypeError('CORS origin must be "*", an origin, a list of origins or a function');
  }
  const methods = (options.methods ?? DEFAULT_METHODS).join(', ');
  assertTokens('methods', options.methods ?? DEFAULT_METHODS);
  if (options.allowHeaders) assertTokens('allowHeaders', options.allowHeaders);
  if (options.exposeHeaders) assertTokens('exposeHeaders', options.exposeHeaders);
  if (options.maxAge !== undefined && !(options.maxAge >= 0 && Number.isFinite(options.maxAge))) {
    throw new RangeError('CORS maxAge must be zero or a positive number of seconds');
  }
  const maxAge = String(Math.trunc(options.maxAge ?? 600));
  const allows =
    typeof origin === 'function'
      ? // Only a plain `true` allows: a promise, as an async predicate returns, is not a yes.
        // One that throws allows nothing either.
        (value: string) => {
          try {
            return (origin(value) as unknown) === true;
          } catch {
            return false;
          }
        }
      : origin === '*'
        ? () => true
        : typeof origin === 'string'
          ? (value: string) => value === origin
          : (value: string) => origin.includes(value);

  const apply = (headers: Headers, requestOrigin: string | null): void => {
    if (origin === '*') {
      headers.set('access-control-allow-origin', '*');
    } else {
      headers.set('access-control-allow-origin', requestOrigin ?? '');
      appendVary(headers, 'Origin');
    }
    if (options.credentials) headers.set('access-control-allow-credentials', 'true');
  };

  return async (c, next) => {
    const requestOrigin = c.header('origin');
    // With `*` the answer is the same for every caller, so it is also given to a request without
    // an `Origin`: a shared cache may hand that copy to a browser.
    const allowed = origin === '*' || (requestOrigin !== null && allows(requestOrigin));
    const preflight =
      c.req.method === 'OPTIONS' && c.header('access-control-request-method') !== null;

    if (preflight) {
      const headers = new Headers();
      if (allowed) {
        apply(headers, requestOrigin);
        headers.set('access-control-allow-methods', methods);
        const requested =
          options.allowHeaders?.join(', ') ?? c.header('access-control-request-headers');
        if (requested) headers.set('access-control-allow-headers', requested);
        if (!options.allowHeaders) appendVary(headers, 'Access-Control-Request-Headers');
        headers.set('access-control-max-age', maxAge);
      } else if (origin !== '*') {
        appendVary(headers, 'Origin');
      }
      return new Response(null, { status: 204, headers });
    }

    const response = await next();
    return withHeaders(response, (headers) => {
      if (allowed) {
        apply(headers, requestOrigin);
        if (options.exposeHeaders?.length) {
          headers.set('access-control-expose-headers', options.exposeHeaders.join(', '));
        }
      } else if (origin !== '*') {
        appendVary(headers, 'Origin');
      }
    });
  };
}

/**
 * Header defaults suited to an API that frames nothing and is framed by nothing. An application
 * that serves HTML replaces `content-security-policy` with a policy for its pages.
 */
export const SECURE_HEADER_DEFAULTS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  // An API response is data, never a document: nothing in it may load or frame anything.
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};

/**
 * Adds security headers to every response. Pass a value to add or replace a header (a
 * `content-security-policy`, for instance) or `false` to drop a default. A header the handler
 * already set is left alone.
 */
export function secureHeaders(overrides: Record<string, string | false> = {}): Middleware {
  const entries: [string, string][] = [];
  const merged: Record<string, string | false> = { ...SECURE_HEADER_DEFAULTS };
  for (const [name, value] of Object.entries(overrides)) merged[name.toLowerCase()] = value;
  for (const [name, value] of Object.entries(merged)) {
    if (value === false) continue;
    assertHeader(name, value);
    entries.push([name, value]);
  }
  return async (_c, next) =>
    withHeaders(await next(), (headers) => {
      for (const [name, value] of entries) {
        if (!headers.has(name)) headers.set(name, value);
      }
    });
}

export interface SameOriginOptions {
  /** Additional origins allowed to send state-changing requests, such as a separate web app. */
  allow?: readonly string[];
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Rejects cross-site state-changing requests (CSRF). Browsers label every such request with
 * `Sec-Fetch-Site` or `Origin`; a request carrying neither did not come from a browser and is let
 * through, so this does not replace authentication.
 */
export function sameOrigin(options: SameOriginOptions = {}): Middleware {
  if (options.allow !== undefined && !Array.isArray(options.allow)) {
    throw new TypeError('sameOrigin allow must be a list of origins');
  }
  const extra = new Set((options.allow ?? []).map(assertOrigin));
  return (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    const origin = c.header('origin');
    if (origin !== null && extra.has(origin)) return next();
    const site = c.header('sec-fetch-site');
    if (site !== null) {
      if (site === 'same-origin' || site === 'none') return next();
    } else if (origin === null || origin === c.url.origin) {
      return next();
    }
    throw new HttpError(403, { detail: 'Cross-origin request refused' });
  };
}

/**
 * Caps the request body at `maxBytes` for everything after it: the readers in `@edgetime/http`,
 * `c.req.json()`, `c.req.formData()` or a body passed on to `fetch()`. A declared
 * `Content-Length` over the limit is refused with 413 before any handler runs. A body without a
 * usable declared length is counted as it is read, and reading fails with the same 413 once it
 * passes the limit.
 */
export function bodyLimit(maxBytes: number): Middleware {
  if (typeof maxBytes !== 'number' || !(maxBytes >= 0)) {
    throw new RangeError('Body limit must be a non-negative number');
  }
  const tooLarge = (): HttpError =>
    new HttpError(413, { detail: `Body exceeds the ${maxBytes} byte limit` });
  return (c, next) => {
    const declared = c.header('content-length');
    const length = declared === null ? Number.NaN : Number(declared);
    if (length > maxBytes) throw tooLarge();
    // The server frames a body by its declared length, so only an undeclared one needs counting.
    const body = c.req.body;
    if (body === null || (declared !== null && /^\d+$/.test(declared.trim()))) return next();
    let seen = 0;
    const counted = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > maxBytes) controller.error(tooLarge());
          else controller.enqueue(chunk);
        },
      }),
    );
    const init: RequestInit & { duplex?: 'half' } = { body: counted, duplex: 'half' };
    c.replaceRequest(new Request(c.req, init));
    return next();
  };
}
