/**
 * Runs a callback whose failure must not matter. A throw is swallowed, and so is the rejection
 * of a promise it returns, which would otherwise be an unhandled rejection.
 */
function quiet<R>(call: () => R): R | undefined {
  try {
    const result = call();
    const then = (result as { then?: unknown } | null | undefined)?.then;
    if (typeof then === 'function') {
      Promise.resolve(result).catch(() => {});
      return undefined;
    }
    return result;
  } catch {
    return undefined;
  }
}

export interface BackoffOptions {
  /** Delay before the first retry, in seconds. Defaults to 30. */
  base?: number;
  /** Longest delay, in seconds. Defaults to 900. */
  max?: number;
}

/** Exponential retry delay in seconds for a message on its nth attempt. */
export function backoff(attempts: number, options: BackoffOptions = {}): number {
  const base = options.base ?? 30;
  const max = options.max ?? 900;
  for (const [name, value] of [
    ['base', base],
    ['max', max],
  ] as const) {
    if (!(value > 0) || !Number.isFinite(value)) {
      throw new RangeError(`Backoff ${name} must be a positive number of seconds`);
    }
  }
  // An attempt count that is missing or not a number is treated as the first attempt.
  const retries = Number.isFinite(attempts) ? Math.max(Math.trunc(attempts) - 1, 0) : 0;
  return Math.min(base * 2 ** Math.min(retries, 60), max);
}

/**
 * Runs `call` over `items` with at most `limit` in flight. Rejects on the first failure, after
 * which no further items are started; calls already in flight are left to finish.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  call: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!(limit >= 1)) throw new RangeError('Concurrency limit must be 1 or more');
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await call(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const workers = Array.from({ length: Math.min(Math.floor(limit), items.length) }, worker);
  await Promise.all(workers);
  return results;
}

export interface RetryOptions {
  /** Total tries, including the first. Defaults to 3. */
  attempts?: number;
  /**
   * Milliseconds to wait before the given retry, counted from 1. Defaults to an exponential delay
   * from 100 ms up to 2 s with full jitter, so callers that fail together do not retry together.
   */
  delay?: (retry: number) => number;
  /** Decides whether a failure is worth another try. Defaults to retrying every failure. */
  retryable?: (error: unknown, attempt: number) => boolean;
  /** Stops waiting and retrying when aborted; the abort reason is thrown. */
  signal?: AbortSignal;
  /** Replaces the timer, for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const jittered = (retry: number): number => Math.random() * Math.min(100 * 2 ** (retry - 1), 2000);

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    // An abort that happened while the operation ran fires no further event.
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const done = (): void => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * Calls `operation` until it resolves, up to `attempts` times, waiting between tries. The last
 * failure is thrown. Only retry operations that are safe to repeat.
 */
export async function retry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError('Attempts must be a whole number, 1 or more');
  }
  for (const name of ['delay', 'retryable', 'sleep'] as const) {
    if (options[name] !== undefined && typeof options[name] !== 'function') {
      throw new TypeError(`retry ${name} must be a function`);
    }
  }
  const delay = options.delay ?? jittered;
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= attempts) throw error;
      // A failing predicate must not replace the failure it was asked about, and one that
      // answers with a promise has not answered: both stop the retrying.
      const retryable = options.retryable;
      if (retryable && quiet(() => retryable(error, attempt)) !== true) throw error;
      let ms: number;
      try {
        ms = delay(attempt);
      } catch {
        ms = jittered(attempt);
      }
      if (!(ms > 0) || !Number.isFinite(ms)) ms = 0;
      if (options.sleep) {
        try {
          await options.sleep(ms);
        } catch {
          // A timer that fails must not replace the failure being retried; an abort still wins.
          options.signal?.throwIfAborted();
          throw error;
        }
      } else {
        await wait(ms, options.signal);
      }
    }
  }
}

/** A step that is skipped when it is `false`, `null` or `undefined`, so a flag can switch it off inline. */
export type Optional<T> = T | false | null | undefined;

export interface FirstAvailableOptions {
  /** Called for each source that throws, with its position in the list. */
  onError?: (error: unknown, index: number) => void;
}

/**
 * Reads from each source in order and returns the first value found. A source that throws or
 * resolves to `null` or `undefined` hands over to the next one.
 *
 * Returns `undefined` only when every source answered and none had the value. If any source
 * failed and no other had the value, the first failure is thrown: a source that is down may hold
 * what the others lack, so an outage is never reported as a missing value.
 *
 * ```ts
 * const object = await firstAvailable([
 *   () => env.ASSETS.get(key),
 *   flag(env.REPLICA_ENABLED) && (() => env.ASSETS_REPLICA.get(key)),
 * ]);
 * ```
 */
export async function firstAvailable<T>(
  sources: readonly Optional<() => Promise<T | null | undefined>>[],
  options: FirstAvailableOptions = {},
): Promise<T | undefined> {
  let failed = false;
  let failure: unknown;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index];
    if (!source) continue;
    try {
      const value = await source();
      if (value != null) return value;
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
      // A failing reporter must not stop the next source from being tried.
      quiet(() => options.onError?.(error, index));
    }
  }
  if (failed) throw failure;
  return undefined;
}

export interface WriteAllOptions {
  /** Called for each replica write that fails, with its position in the list. */
  onError?: (error: unknown, index: number) => void;
  /**
   * Receives the replica writes so they can finish after the response; usually `ctx.waitUntil`.
   * Without it the returned promise waits for them.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * Runs the first write, then the rest. The first is the primary: if it fails, this throws and
 * nothing else runs. The others are replicas: they run together once the primary has succeeded,
 * and a failure is reported through `onError` without failing the call, so a replica can lag
 * behind the primary until the write is repeated.
 *
 * Each write is called once, so give every target its own copy of a body that can only be read
 * once, such as a stream.
 *
 * Resolves to the number of replica writes that failed, or `0` when they were handed to
 * `waitUntil`.
 */
export async function writeAll(
  writes: readonly Optional<() => Promise<unknown>>[],
  options: WriteAllOptions = {},
): Promise<number> {
  const active: [index: number, write: () => Promise<unknown>][] = [];
  writes.forEach((write, index) => {
    if (write) active.push([index, write]);
  });
  const primary = active.shift();
  if (!primary) throw new TypeError('writeAll needs at least one write');
  await primary[1]();

  let failures = 0;
  const replicas = Promise.all(
    active.map(async ([index, write]) => {
      try {
        await write();
      } catch (error) {
        failures++;
        // A failing reporter must not turn into an unhandled rejection.
        quiet(() => options.onError?.(error, index));
      }
    }),
  );
  if (options.waitUntil) {
    try {
      options.waitUntil(replicas);
      return 0;
    } catch {
      // The primary write has succeeded; a hand-off that fails, as an unbound `ctx.waitUntil`
      // does, must not undo that. The replicas are waited for here instead.
    }
  }
  await replicas;
  return failures;
}
