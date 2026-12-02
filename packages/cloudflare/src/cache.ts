/** The parts of the Cache API used here, so a test double or another store can stand in. */
export interface ResponseCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

/** The colo-local default cache, or `undefined` on runtimes without one. */
export function defaultCache(): ResponseCache | undefined {
  const store = (globalThis as { caches?: { default?: ResponseCache } }).caches;
  return store?.default;
}

export interface CachedOptions {
  /** The cache to use; `undefined` disables caching and always calls `load`. */
  cache: ResponseCache | undefined;
  /** Identifies the entry. Include a schema version so a format change misses old entries. */
  key: string;
  /** Freshness lifetime in seconds. */
  ttl: number;
  /**
   * Seconds after `ttl` during which an expired entry is still served while a fresh value is
   * loaded in the background through `waitUntil`, and served instead of an error when `load`
   * fails. Defaults to 0.
   */
  staleWhileRevalidate?: number | undefined;
  /** Receives the cache write so it can finish after the response; usually `ctx.waitUntil`. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

/** When an entry stops being fresh, in Unix milliseconds. */
const FRESH_UNTIL = 'x-edgetime-fresh-until';

function cacheUrl(key: string): string {
  // The Cache API is keyed by URL. `.invalid` can never be a real origin.
  // In the query, not the path: a path of `.` or `..` would be normalised away.
  return `https://cache.invalid/?key=${encodeURIComponent(key)}`;
}

/** Hands `work` to `waitUntil`, and reports whether that worked. */
function handOff(waitUntil: CachedOptions['waitUntil'], work: Promise<unknown>): boolean {
  if (!waitUntil) return false;
  try {
    waitUntil(work);
    return true;
  } catch {
    // A hand-off that fails, as an unbound `ctx.waitUntil` does, must not lose the work.
    return false;
  }
}

/**
 * Read-through caching of a JSON-serializable value in the Cache API. A miss calls `load` and
 * stores the result; returning `undefined` from `load` stores nothing. The cache is per data
 * center and best effort, so treat it as an optimisation, never as the source of truth.
 */
export async function cached<T>(
  options: CachedOptions,
  load: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const { cache } = options;
  if (!(options.ttl >= 1) || !Number.isFinite(options.ttl)) {
    throw new RangeError('Cache ttl must be a number of seconds, 1 or more');
  }
  const stale = options.staleWhileRevalidate ?? 0;
  if (!(stale >= 0) || !Number.isFinite(stale)) {
    throw new RangeError('Cache staleWhileRevalidate must be zero or a number of seconds');
  }
  // Anything else would be turned into text, and two callers could then share an entry.
  if (typeof options.key !== 'string' || options.key === '') {
    throw new TypeError('Cache key must be a non-empty string');
  }
  if (!cache) return load();
  // Best effort on both sides: a cache that fails, a key that cannot be encoded or an entry that
  // cannot be read is a miss, and a value that cannot be stored is simply not stored.
  let url: string | undefined;
  let fallback: { value: T } | undefined;
  try {
    url = cacheUrl(options.key);
    const hit = await cache.match(url);
    if (hit) {
      const freshUntil = Number(hit.headers.get(FRESH_UNTIL) ?? Number.POSITIVE_INFINITY);
      const value = (await hit.json()) as T;
      // An entry without the marker predates it and is fresh for as long as the cache keeps it.
      if (!(Date.now() >= freshUntil)) return value;
      if (stale > 0) {
        fallback = { value };
        if (options.waitUntil) {
          const target = url;
          // Loads and stores the next value, resolving to it as it will read back.
          const refresh = load().then(async (loaded) => {
            const entry = serialize(loaded);
            if (!entry) return loaded;
            await put(cache, target, entry.text, options);
            return entry.value;
          });
          if (
            handOff(
              options.waitUntil,
              refresh.catch(() => {}),
            )
          )
            return value;
          // The hand-off failed, so this request waits for the refresh it already started.
          try {
            return await refresh;
          } catch {
            return value;
          }
        }
      }
    }
  } catch {
    // Fall through to the source of truth.
  }

  let loaded: T | undefined;
  try {
    loaded = await load();
  } catch (error) {
    // A stale value is better than an error while it is still within its grace period.
    if (fallback) return fallback.value;
    throw error;
  }
  if (url === undefined) return loaded;
  const entry = serialize(loaded);
  if (!entry) return loaded;
  const write = put(cache, url, entry.text, options);
  if (!handOff(options.waitUntil, write)) await write;
  // A miss returns what the next hit will: the value as JSON carries it.
  return entry.value;
}

/** The value as JSON text and as it reads back, or `undefined` when it cannot be stored. */
function serialize<T>(value: T | undefined): { text: string; value: T } | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : { text, value: JSON.parse(text) as T };
  } catch {
    return undefined;
  }
}

/** Writes an entry, stamped with when it stops being fresh. Never rejects. */
async function put(
  cache: ResponseCache,
  url: string,
  serialized: string,
  options: CachedOptions,
): Promise<void> {
  const ttl = Math.trunc(options.ttl);
  const stale = Math.trunc(options.staleWhileRevalidate ?? 0);
  try {
    await cache.put(
      url,
      new Response(serialized, {
        headers: {
          'content-type': 'application/json',
          'cache-control': `max-age=${ttl + stale}`,
          [FRESH_UNTIL]: String(Date.now() + ttl * 1000),
        },
      }),
    );
  } catch {
    // Not stored; the value is still good.
  }
}
