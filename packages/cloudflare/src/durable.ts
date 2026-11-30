import { DurableObject } from 'cloudflare:workers';

interface Window {
  start: number;
  /** When the window ends, in Unix milliseconds. */
  end: number;
  count: number;
}

function assertPositive(name: string, value: number): void {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw new RangeError(`Rate limit ${name} must be a positive number`);
  }
}

/** A year. Longer windows are a mistake, and alarms cannot be set arbitrarily far ahead. */
const MAX_PERIOD_SECONDS = 366 * 24 * 60 * 60;

/** A window shorter than a millisecond never limits, and an endless one never reopens. */
function assertPeriod(seconds: number): void {
  if (!(seconds >= 0.001) || !(seconds <= MAX_PERIOD_SECONDS)) {
    throw new RangeError('Rate limit period must be from 0.001 seconds to 366 days');
  }
}

export interface LimitResult {
  success: boolean;
  /** Requests left in the current window. */
  remaining: number;
  /** When the current window ends, in Unix milliseconds. */
  resetAt: number;
}

/**
 * A strict fixed-window rate limiter: one Durable Object per key, so every request for that key
 * is counted in one place worldwide. The Rate Limiting binding is cheaper and faster but counts
 * per location and approximately; reach for this when a limit must hold exactly, such as an
 * upstream API quota.
 *
 * Export the class from the Worker entry and bind it with SQLite storage.
 */
export class RateLimiterObject extends DurableObject {
  #window: Window | undefined;

  hit(limit: number, periodSeconds: number, delta = 1): LimitResult {
    // An invalid period would make a window that never ends and lock the key out for good.
    assertPositive('limit', limit);
    assertPeriod(periodSeconds);
    assertPositive('delta', delta);
    const now = Date.now();
    const periodMs = Math.ceil(periodSeconds * 1000);
    let window = this.#window ?? this.ctx.storage.kv.get<Window>('window');
    if (!window || !(now < window.end)) {
      window = { start: now, end: now + periodMs, count: 0 };
      // Clears storage once the window is over, so idle keys cost nothing. If the alarm cannot
      // be set the count is still right; the storage is cleared by a later window instead.
      this.ctx.storage.setAlarm(window.end).catch(() => {});
    }
    const success = window.count + delta <= limit;
    if (success) {
      // Written before it is remembered, so memory never counts a hit that storage refused.
      const counted = { ...window, count: window.count + delta };
      this.ctx.storage.kv.put('window', counted);
      window = counted;
    }
    this.#window = window;
    return {
      success,
      remaining: Math.max(limit - window.count, 0),
      resetAt: window.end,
    };
  }

  override async alarm(): Promise<void> {
    // An alarm left over from an earlier, shorter window must not clear the current one.
    const window = this.#window ?? this.ctx.storage.kv.get<Window>('window');
    if (window && Date.now() < window.end) {
      await this.ctx.storage.setAlarm(window.end);
      return;
    }
    this.#window = undefined;
    await this.ctx.storage.deleteAll();
  }
}

export interface DurableRateLimiterOptions {
  /** Requests allowed per window. */
  limit: number;
  /** Window length in seconds. */
  period: number;
}

/**
 * Adapts a {@link RateLimiterObject} namespace to the `limit({ key })` shape the rate-limit
 * middleware and the Rate Limiting binding share, so the two are interchangeable.
 */
export function durableRateLimiter(
  namespace: DurableObjectNamespace<RateLimiterObject>,
  options: DurableRateLimiterOptions,
): { limit(input: { key: string }): Promise<LimitResult> } {
  assertPositive('limit', options.limit);
  assertPeriod(options.period);
  // The settings are part of the object's name, so two limiters on one namespace keep separate
  // counts even when their keys coincide.
  const scope = `${options.limit}/${options.period}:`;
  return {
    limit: async ({ key }) => namespace.getByName(scope + key).hit(options.limit, options.period),
  };
}
