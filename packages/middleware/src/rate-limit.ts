import { HttpError, withHeaders } from '@edgetime/http';
import type { AppTypes, Context, Middleware } from '@edgetime/router';

/** What a limiter reports. Only `success` is required; the rest refine the response headers. */
export interface RateLimitResult {
  success: boolean;
  /** Requests left in the current window. */
  remaining?: number;
  /** When the current window ends, in Unix milliseconds. */
  resetAt?: number;
}

/** Anything that can count a request against a key. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<RateLimitResult>;
}

export interface RateLimitOptions<T extends AppTypes> {
  /**
   * Resolves the limiter for a request, usually a binding on `c.env`. Returning `undefined`
   * skips limiting unless `required` is set.
   */
  limiter: (c: Context<T>) => RateLimiter | undefined;
  /**
   * Answers 503 when no limiter is resolved, instead of letting the request through. Defaults to
   * `false`, which suits local runs where the binding is absent. Set it wherever a missing
   * binding must not leave the route unlimited.
   */
  required?: boolean | ((c: Context<T>) => boolean);
  /**
   * What to count by, such as the caller's identity or {@link clientAddress}. There is no
   * default, because which header carries the client's address depends on the platform.
   * `undefined` means the key is not known for this request; see `onMissingKey`.
   */
  key: (c: Context<T>) => string | undefined;
  /**
   * What to do when `key` returns `undefined`, such as a request that arrived without the
   * header carrying the client's address. `reject` (the default) answers 503, since counting
   * every such request in one shared bucket would let one caller exhaust it for all the others.
   * `skip` lets the request through unlimited, for local runs.
   */
  onMissingKey?: 'reject' | 'skip';
  /**
   * Value for `Retry-After`, in seconds, when the limiter does not report when its window ends.
   * Defaults to 60.
   */
  retryAfter?: number;
  /** Message sent with the 429. Defaults to `Rate limit exceeded`. */
  detail?: string;
  /**
   * Sends a `RateLimit` header (IETF draft `ratelimit-headers`) with the requests left and the
   * seconds until the window ends, on every response the limiter reported them for. Defaults to
   * `false`.
   */
  headers?: boolean;
  /** The policy name in the `RateLimit` header. Defaults to `default`. */
  policy?: string;
}

/** A year. A limiter that reports a reset further away is not trusted for `Retry-After`. */
const MAX_RESET_SECONDS = 366 * 24 * 60 * 60;
const POLICY = /^[A-Za-z0-9_.-]{1,64}$/;

/** Seconds until `resetAt`, when the limiter reported a usable one. */
function secondsUntil(resetAt: unknown): number | undefined {
  if (typeof resetAt !== 'number' || !Number.isFinite(resetAt)) return undefined;
  const seconds = Math.ceil((resetAt - Date.now()) / 1000);
  return seconds >= 0 && seconds <= MAX_RESET_SECONDS ? seconds : undefined;
}

/** The `RateLimit` header value, when the limiter reported enough to build one. */
function rateLimitHeader(policy: string, result: RateLimitResult): string | undefined {
  const seconds = secondsUntil(result.resetAt);
  const { remaining } = result;
  if (seconds === undefined || typeof remaining !== 'number' || !(remaining >= 0)) {
    return undefined;
  }
  return `"${policy}";r=${Math.floor(Math.min(remaining, Number.MAX_SAFE_INTEGER))};t=${seconds}`;
}

/**
 * A callback or limiter that fails leaves the request unjudged, and an unjudged request is
 * refused: 503, or the callback's own {@link HttpError} when it chose one.
 */
function failClosed(cause: unknown): HttpError {
  return cause instanceof HttpError ? cause : new HttpError(503, { cause });
}

function retryAfterSeconds(value: number | undefined): string {
  if (value === undefined) return '60';
  if (!(value >= 0) || !Number.isFinite(value)) {
    throw new RangeError('retryAfter must be zero or a positive number of seconds');
  }
  return String(Math.ceil(value));
}

/**
 * Counts one request against `key` and throws a 429 with `Retry-After` when the limiter refuses
 * it. Use it inside a handler when the key depends on input the handler has parsed. An
 * `undefined` limiter allows the request. Only a result of `success: true` lets it through, and
 * a limiter that fails is answered with 503. Resolves to what the limiter reported.
 */
export async function enforceRateLimit(
  limiter: RateLimiter | undefined,
  key: string,
  options: { retryAfter?: number; detail?: string; headers?: boolean; policy?: string } = {},
): Promise<RateLimitResult | undefined> {
  const retryAfter = retryAfterSeconds(options.retryAfter);
  const policy = policyName(options.policy);
  if (!limiter) return undefined;
  // A key that is missing would put every caller in one bucket, or none.
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('The rate-limit key must be a non-empty string');
  }
  let result: RateLimitResult;
  try {
    result = await limiter.limit({ key });
  } catch (error) {
    throw failClosed(error);
  }
  if (result?.success === true) return result;
  const headers: Record<string, string> = {
    'retry-after': String(secondsUntil(result?.resetAt) ?? retryAfter),
  };
  const header = options.headers && result ? rateLimitHeader(policy, result) : undefined;
  if (header !== undefined) headers.ratelimit = header;
  throw new HttpError(429, { detail: options.detail ?? 'Rate limit exceeded', headers });
}

function policyName(value: string | undefined): string {
  if (value === undefined) return 'default';
  if (typeof value !== 'string' || !POLICY.test(value)) {
    throw new TypeError('Rate-limit policy must be 1 to 64 letters, digits, ".", "_" or "-"');
  }
  return value;
}

/**
 * The client's address from the header the platform in front of the service sets, or `undefined`
 * when it is absent or empty. Name only a header that platform overwrites on every request; a
 * header the client controls lets callers pick their own rate-limit key.
 */
export function clientAddress(request: Request, header: string): string | undefined {
  return request.headers.get(header) || undefined;
}

/** Answers 429 with `Retry-After` once the limiter refuses a key. */
export function rateLimit<T extends AppTypes = AppTypes>(
  options: RateLimitOptions<T>,
): Middleware<T> {
  retryAfterSeconds(options.retryAfter);
  const policy = policyName(options.policy);
  if (options.headers !== undefined && typeof options.headers !== 'boolean') {
    throw new TypeError('rateLimit headers must be a boolean');
  }
  if (typeof options.limiter !== 'function' || typeof options.key !== 'function') {
    throw new TypeError('rateLimit needs limiter and key functions');
  }
  const missing = options.onMissingKey ?? 'reject';
  if (missing !== 'reject' && missing !== 'skip') {
    throw new TypeError('rateLimit onMissingKey must be "reject" or "skip"');
  }
  const { required } = options;
  if (required !== undefined && typeof required !== 'boolean' && typeof required !== 'function') {
    throw new TypeError('rateLimit required must be a boolean or a function');
  }
  return async (c, next) => {
    // Every callback fails closed: one that throws refuses the request rather than skipping the
    // limit.
    let limiter: RateLimiter | undefined;
    let key: string | undefined;
    try {
      limiter = options.limiter(c);
      if (!limiter) {
        if (typeof required === 'function' ? required(c) !== false : required) {
          throw new HttpError(503, { cause: new Error('No rate limiter is bound') });
        }
        return next();
      }
      key = options.key(c);
    } catch (error) {
      throw failClosed(error);
    }
    if (key === undefined) {
      if (missing === 'skip') return next();
      throw new HttpError(503, { cause: new Error('The rate-limit key is missing') });
    }
    const result = await enforceRateLimit(limiter, key, options);
    const response = await next();
    const header = options.headers && result ? rateLimitHeader(policy, result) : undefined;
    if (header === undefined) return response;
    return withHeaders(response, (headers) => {
      if (!headers.has('ratelimit')) headers.set('ratelimit', header);
    });
  };
}

export interface MemoryRateLimiterOptions {
  /** Requests allowed per window. */
  limit: number;
  /** Window length in seconds. */
  period: number;
  /**
   * The most keys tracked at once. Defaults to 10 000. Past it, expired windows are dropped, and
   * while every tracked window is live, new keys share one overflow window with the same limit.
   * Memory stays bounded and no live count is ever reset.
   */
  maxKeys?: number;
  now?: () => number;
}

/**
 * A fixed-window limiter held in process memory, for single-process servers and tests. Counts are
 * per instance and vanish on restart, so a service that runs as many instances needs a shared
 * limiter.
 */
export function memoryRateLimiter(options: MemoryRateLimiterOptions): RateLimiter {
  const maxKeys = options.maxKeys ?? 10_000;
  for (const [name, value] of [
    ['limit', options.limit],
    ['period', options.period],
    ['maxKeys', maxKeys],
  ] as const) {
    if (!(value > 0) || !Number.isFinite(value)) {
      throw new RangeError(`Rate limit ${name} must be a positive number`);
    }
  }
  const clock = options.now ?? Date.now;
  // A clock that returns something other than a time would open a window that never ends.
  const now = (): number => {
    const time = clock();
    return Number.isFinite(time) ? time : Date.now();
  };
  const windowMs = options.period * 1000;
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();
  let overflow: { start: number; count: number } | undefined;
  return {
    limit({ key: name }) {
      // A long key is cut, so the keys held are bounded in size as well as in number.
      const key = name.length > 256 ? name.slice(0, 256) : name;
      const time = now();
      if (time - lastSweep >= windowMs) {
        for (const [k, w] of windows) if (time - w.start >= windowMs) windows.delete(k);
        lastSweep = time;
      }
      let window = windows.get(key);
      if (!window || time - window.start >= windowMs) {
        if (!window && windows.size >= maxKeys) {
          for (const [k, w] of windows) if (time - w.start >= windowMs) windows.delete(k);
        }
        if (!window && windows.size >= maxKeys) {
          // Evicting a live window would reset its count, so a caller cycling through keys could
          // clear anyone's limit. New keys share one overflow window until room frees up.
          if (!overflow || time - overflow.start >= windowMs) overflow = { start: time, count: 0 };
          window = overflow;
        } else {
          window = { start: time, count: 0 };
          // Re-inserted, so the map stays ordered by when each window started.
          windows.delete(key);
          windows.set(key, window);
        }
      }
      window.count++;
      return Promise.resolve({
        success: window.count <= options.limit,
        remaining: Math.max(options.limit - window.count, 0),
        resetAt: window.start + windowMs,
      });
    },
  };
}
