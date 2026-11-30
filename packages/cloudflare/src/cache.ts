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
  /** Receives the cache write so it can finish after the response; usually `ctx.waitUntil`. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

function cacheUrl(key: string): string {
  // The Cache API is keyed by URL. `.invalid` can never be a real origin.
  // In the query, not the path: a path of `.` or `..` would be normalised away.
  return `https://cache.invalid/?key=${encodeURIComponent(key)}`;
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
  // Anything else would be turned into text, and two callers could then share an entry.
  if (typeof options.key !== 'string' || options.key === '') {
    throw new TypeError('Cache key must be a non-empty string');
  }
  if (!cache) return load();
  // Best effort on both sides: a cache that fails, a key that cannot be encoded or an entry that
  // cannot be read is a miss, and a value that cannot be stored is simply not stored.
  let url: string | undefined;
  try {
    url = cacheUrl(options.key);
    const hit = await cache.match(url);
    if (hit) return (await hit.json()) as T;
  } catch {
    // Fall through to the source of truth.
  }

  const loaded = await load();
  if (loaded === undefined || url === undefined) return loaded;
  let serialized: string;
  try {
    serialized = JSON.stringify(loaded);
  } catch {
    return loaded;
  }
  if (serialized === undefined) return loaded;
  // A miss returns what the next hit will: the value as JSON carries it.
  const value = JSON.parse(serialized) as T;
  {
    const target = url;
    const write = (async () => {
      await cache.put(
        target,
        new Response(serialized, {
          headers: {
            'content-type': 'application/json',
            'cache-control': `max-age=${Math.trunc(options.ttl)}`,
          },
        }),
      );
    })().catch(() => {});
    let handed = false;
    if (options.waitUntil) {
      try {
        options.waitUntil(write);
        handed = true;
      } catch {
        // A hand-off that fails, as an unbound `ctx.waitUntil` does, must not lose the value.
      }
    }
    if (!handed) await write;
  }
  return value;
}
