import { HttpError } from '@edgetime/http';
import type { AppTypes, Context, Middleware } from '@edgetime/router';

/** Anything that can count a request against a key. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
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
  /** Value for `Retry-After`, in seconds. Defaults to 60. */
  retryAfter?: number;
  /** Message sent with the 429. Defaults to `Rate limit exceeded`. */
  detail?: string;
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
 * `undefined` limiter allows the request. Only a result of `success: true` lets it through.
 */
export async function enforceRateLimit(
  limiter: RateLimiter | undefined,
  key: string,
  options: { retryAfter?: number; detail?: string } = {},
): Promise<void> {
  const retryAfter = retryAfterSeconds(options.retryAfter);
  if (!limiter) return;
  // A key that is missing would put every caller in one bucket, or none.
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('The rate-limit key must be a non-empty string');
  }
  if ((await limiter.limit({ key })).success === true) return;
  throw new HttpError(429, {
    detail: options.detail ?? 'Rate limit exceeded',
    headers: { 'retry-after': retryAfter },
  });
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
  if (typeof options.limiter !== 'function' || typeof options.key !== 'function') {
    throw new TypeError('rateLimit needs limiter and key functions');
  }
  const missing = options.onMissingKey ?? 'reject';
  if (missing !== 'reject' && missing !== 'skip') {
    throw new TypeError('rateLimit onMissingKey must be "reject" or "skip"');
  }
  return async (c, next) => {
    const limiter = options.limiter(c);
    if (!limiter) {
      const { required } = options;
      if (typeof required === 'function' ? required(c) : required) {
        throw new HttpError(503, { cause: new Error('No rate limiter is bound') });
      }
      return next();
    }
    const key = options.key(c);
    if (key === undefined) {
      if (missing === 'skip') return next();
      throw new HttpError(503, { cause: new Error('The rate-limit key is missing') });
    }
    await enforceRateLimit(limiter, key, options);
    return next();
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
      return Promise.resolve({ success: window.count <= options.limit });
    },
  };
}
