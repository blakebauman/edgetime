/** The Turnstile Siteverify endpoint. Widgets on China domains use `challenges.cloudflare-cn.com`. */
export const TURNSTILE_SITEVERIFY: string =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const MAX_TOKEN_LENGTH = 2048;

export interface TurnstileOptions {
  /** The widget's secret key. When it is missing the check fails as `not-configured`. */
  secret: string | undefined;
  /** The token the widget produced, usually the `cf-turnstile-response` form field. */
  token: string | null | undefined;
  /** The visitor's address. */
  remoteIp?: string | undefined;
  /** Host names the token may have been issued for. Checked when given. */
  hostname?: string | readonly string[];
  /** The widget action the token must carry. Checked when given. */
  action?: string;
  /** A UUID that lets the same token be verified again when a call is retried. */
  idempotencyKey?: string;
  /** Milliseconds to wait for Siteverify. Defaults to 5000. */
  timeout?: number;
  /** Siteverify endpoint. Defaults to {@link TURNSTILE_SITEVERIFY}. */
  url?: string;
  fetch?: typeof fetch;
}

export type TurnstileFailure =
  /** No secret, or Siteverify refused it. A deployment fault. */
  | 'not-configured'
  /** No token, or one too long to be genuine. */
  | 'missing-token'
  /** Siteverify says the token is invalid, expired or already used. */
  | 'rejected'
  | 'hostname-mismatch'
  | 'action-mismatch'
  /** Siteverify could not be reached or did not answer properly. */
  | 'unavailable';

export type TurnstileResult =
  | {
      success: true;
      hostname: string | undefined;
      action: string | undefined;
      cdata: string | undefined;
      /** When the challenge was solved, as an ISO 8601 timestamp. */
      challengeTime: string | undefined;
    }
  | { success: false; reason: TurnstileFailure; errorCodes: readonly string[] };

interface SiteverifyResponse {
  success?: unknown;
  hostname?: unknown;
  action?: unknown;
  cdata?: unknown;
  challenge_ts?: unknown;
  'error-codes'?: unknown;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const failed = (reason: TurnstileFailure, errorCodes: readonly string[] = []): TurnstileResult => ({
  success: false,
  reason,
  errorCodes,
});

/** A Siteverify answer is a few hundred bytes; anything far larger did not come from it. */
const MAX_RESPONSE_BYTES = 64 * 1024;

/** Reads a response body as text, giving up once it passes {@link MAX_RESPONSE_BYTES}. */
async function boundedText(response: Response): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      reader.cancel().catch(() => {});
      throw new RangeError('Siteverify response is too large');
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Verifies a Turnstile token with Siteverify. It never throws and fails closed: every outcome
 * other than a confirmed token, issued for the expected host name and action, is a failure with
 * a reason. Answer 403 for `missing-token`, `rejected` and the mismatches, and 503 for
 * `not-configured` and `unavailable`.
 *
 * A token is valid for five minutes and for one verification.
 */
export async function verifyTurnstile(options: TurnstileOptions): Promise<TurnstileResult> {
  const { secret, token } = options;
  if (!secret) return failed('not-configured');
  if (!token || token.length > MAX_TOKEN_LENGTH) return failed('missing-token');

  const body: Record<string, string> = { secret, response: token };
  if (options.remoteIp !== undefined) body.remoteip = options.remoteIp;
  if (options.idempotencyKey !== undefined) body.idempotency_key = options.idempotencyKey;

  // A timeout that is not a usable number would fail every check and read as an outage.
  const wanted = options.timeout;
  const timeout =
    typeof wanted === 'number' && wanted > 0 && wanted <= 60_000 ? Math.ceil(wanted) : 5000;

  let result: SiteverifyResponse;
  try {
    const response = await (options.fetch ?? fetch)(options.url ?? TURNSTILE_SITEVERIFY, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    result = JSON.parse(await boundedText(response)) as SiteverifyResponse;
    if (typeof result !== 'object' || result === null) return failed('unavailable');
    // Success is only ever reported with a 2xx; anything else did not come from Siteverify.
    if (result.success === true && !response.ok) return failed('unavailable');
  } catch {
    return failed('unavailable');
  }

  if (result.success !== true) {
    const raw = result['error-codes'];
    const codes = Array.isArray(raw)
      ? raw.slice(0, 20).filter((code) => typeof code === 'string')
      : [];
    if (codes.some((code) => code.endsWith('-input-secret')))
      return failed('not-configured', codes);
    if (codes.length === 0 || codes.includes('internal-error')) return failed('unavailable', codes);
    return failed('rejected', codes);
  }

  const hostname = text(result.hostname);
  const action = text(result.action);
  if (options.hostname !== undefined) {
    const allowed = typeof options.hostname === 'string' ? [options.hostname] : options.hostname;
    // Host names are case-insensitive.
    const actual = hostname?.toLowerCase();
    if (actual === undefined || !allowed.some((name) => name.toLowerCase() === actual)) {
      return failed('hostname-mismatch');
    }
  }
  if (options.action !== undefined && action !== options.action) return failed('action-mismatch');
  return {
    success: true,
    hostname,
    action,
    cdata: text(result.cdata),
    challengeTime: text(result.challenge_ts),
  };
}
