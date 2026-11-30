function opaque(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}

/** Weak comparison of an `If-None-Match` header against an entity tag (RFC 9110 §13.1.2). */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const target = opaque(etag);
  for (const candidate of ifNoneMatch.split(',')) {
    if (opaque(candidate) === target) return true;
  }
  return false;
}

export interface Validators {
  etag?: string;
  lastModified?: Date;
}

/**
 * Whether a GET or HEAD request can be answered with 304. `If-None-Match` takes precedence over
 * `If-Modified-Since`, as the specification requires.
 */
export function isNotModified(request: Request, validators: Validators): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch !== null) {
    return validators.etag !== undefined && etagMatches(ifNoneMatch, validators.etag);
  }
  const since = request.headers.get('if-modified-since');
  if (since !== null && validators.lastModified !== undefined) {
    const time = Date.parse(since);
    // HTTP dates have one-second resolution.
    return (
      !Number.isNaN(time) && Math.floor(validators.lastModified.getTime() / 1000) * 1000 <= time
    );
  }
  return false;
}

export interface ByteRange {
  offset: number;
  length: number;
}

/**
 * Parses a single-range `Range` header against a representation of `size` bytes. Returns
 * `undefined` when there is no usable range header (serve the whole body) and `'unsatisfiable'`
 * when the range lies outside the representation (answer 416). Multi-range requests are treated
 * as absent, which the specification allows.
 */
export function parseRange(
  header: string | null,
  size: number,
): ByteRange | 'unsatisfiable' | undefined {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new RangeError('Representation size must be a non-negative whole number');
  }
  if (header === null) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return undefined;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const start = Number(match[1]);
  if (start >= size) return 'unsatisfiable';
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (end < start) return undefined;
  return { offset: start, length: end - start + 1 };
}

/** A 304 carrying the validators and any caching headers the full response would have had. */
export function notModified(
  validators: Validators,
  headers?: ConstructorParameters<typeof Headers>[0],
): Response {
  const out = new Headers(headers);
  if (validators.etag !== undefined) out.set('etag', validators.etag);
  if (validators.lastModified !== undefined) {
    out.set('last-modified', validators.lastModified.toUTCString());
  }
  return new Response(null, { status: 304, headers: out });
}
