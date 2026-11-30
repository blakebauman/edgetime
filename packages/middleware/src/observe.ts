import { withHeaders } from '@edgetime/http';
import type { Middleware } from '@edgetime/router';

export interface RequestIdOptions {
  /** Header that carries the ID in both directions. Defaults to `x-request-id`. */
  header?: string;
  /**
   * Reuse a well-formed ID sent by the caller. Leave off unless a trusted proxy sets the header,
   * since callers could otherwise choose the IDs that appear in your logs.
   */
  trustInbound?: boolean;
  generate?: () => string;
}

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

const ID = /^[A-Za-z0-9._:-]{8,128}$/;
/** What a generator may return: anything a header can carry, within a sensible length. */
const GENERATED = /^[\x21-\x7e]{1,128}$/;

/** Assigns each request an ID, exposes it as the `requestId` var and echoes it on the response. */
export function requestId(
  options: RequestIdOptions = {},
): Middleware<{ vars: { requestId: string } }> {
  const header = options.header ?? 'x-request-id';
  new Headers().set(header, 'x');
  const { generate } = options;
  if (generate !== undefined && typeof generate !== 'function') {
    throw new TypeError('requestId generate must be a function');
  }
  return async (c, next) => {
    const inbound = options.trustInbound ? c.header(header) : null;
    let id = inbound !== null && ID.test(inbound) ? inbound : undefined;
    if (id === undefined && generate) {
      // A generator that throws, or returns something a header cannot carry, must not fail the
      // request before or after the handler runs.
      const made = quiet(generate);
      if (typeof made === 'string' && GENERATED.test(made)) id = made;
    }
    id ??= crypto.randomUUID();
    const value = id;
    c.set('requestId', value);
    return withHeaders(await next(), (headers) => headers.set(header, value));
  };
}

/** The subset of a logger the access log needs; `@edgetime/log` satisfies it. */
export interface AccessLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface AccessLogOptions {
  logger: AccessLogger;
  /** Extra fields for each record, read from the request, such as a trace header. */
  fields?: (request: Request) => Record<string, unknown> | undefined;
}

/**
 * Writes one record per request with method, path, status and duration. The query string is left
 * out because it often carries secrets. 5xx responses log at `error` with the failure attached,
 * 4xx at `warn`.
 */
export function accessLog(options: AccessLogOptions): Middleware<{ vars: { requestId?: string } }> {
  const { logger } = options;
  for (const method of ['info', 'warn', 'error'] as const) {
    if (typeof logger?.[method] !== 'function') {
      throw new TypeError(`accessLog needs a logger with a ${method} method`);
    }
  }
  if (options.fields !== undefined && typeof options.fields !== 'function') {
    throw new TypeError('accessLog fields must be a function');
  }
  return async (c, next) => {
    const started = Date.now();
    const response = await next();
    let extra: Record<string, unknown> | undefined;
    try {
      const fields = options.fields?.(c.req);
      if (typeof fields === 'object' && fields !== null) {
        // A promise is not a set of fields; its rejection must not go unhandled either.
        if (typeof (fields as { then?: unknown }).then === 'function') {
          Promise.resolve(fields).catch(() => {});
        } else extra = fields;
      }
    } catch (error) {
      extra = { fieldsError: error };
    }
    const record: Record<string, unknown> = {
      ...extra,
      method: c.req.method,
      path: c.path,
      status: response.status,
      durationMs: Date.now() - started,
    };
    const id = c.get('requestId');
    if (id !== undefined) record.requestId = id;
    // The handler has already done its work; a failing logger must not replace its response.
    quiet(() => {
      if (response.status >= 500) {
        if (c.error !== undefined) record.error = c.error;
        return logger.error('request failed', record);
      }
      if (response.status >= 400) return logger.warn('request rejected', record);
      return logger.info('request', record);
    });
    return response;
  };
}
