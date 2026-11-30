import { HttpError } from './errors.ts';

/** 1 MiB. Callers that accept larger bodies should say so explicitly. */
export const DEFAULT_BODY_LIMIT: number = 1024 * 1024;

export interface ReadOptions {
  /** Maximum body size in bytes. Larger bodies are rejected with 413. */
  limit?: number;
}

function tooLarge(limit: number): HttpError {
  return new HttpError(413, { detail: `Body exceeds the ${limit} byte limit` });
}

/**
 * Reads a body into memory, refusing to buffer more than `limit` bytes. The declared
 * `Content-Length` is checked first, then the stream is counted, since the header can be absent or
 * wrong.
 */
export async function readBytes(
  source: Request | Response,
  options: ReadOptions = {},
): Promise<Uint8Array> {
  const limit = options.limit ?? DEFAULT_BODY_LIMIT;
  // NaN compares false to everything, which would switch the limit off.
  if (typeof limit !== 'number' || !(limit >= 0)) {
    throw new RangeError('Body limit must be a non-negative number');
  }
  const declared = source.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) throw tooLarge(limit);
  if (source.body === null) return new Uint8Array(0);

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    // Empty chunks add no bytes but would still pile up.
    if (value.byteLength === 0) continue;
    size += value.byteLength;
    if (size > limit) {
      // Not awaited: cancelling can wait on another consumer of a cloned request.
      void reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readText(
  source: Request | Response,
  options: ReadOptions = {},
): Promise<string> {
  const bytes = await readBytes(source, options);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (cause) {
    throw new HttpError(400, { detail: 'Body is not valid UTF-8', cause });
  }
}

function mediaType(source: Request | Response): string {
  return (source.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
}

/**
 * Reads and parses a JSON body. Answers 415 for a non-JSON content type, 413 over the limit and
 * 400 for malformed JSON.
 */
export async function readJson(
  source: Request | Response,
  options: ReadOptions = {},
): Promise<unknown> {
  const type = mediaType(source);
  if (type !== 'application/json' && !type.endsWith('+json')) {
    throw new HttpError(415, { detail: 'Expected a JSON body' });
  }
  const body = await readText(source, options);
  try {
    return JSON.parse(body);
  } catch (cause) {
    throw new HttpError(400, { detail: 'Body is not valid JSON', cause });
  }
}

/** Reads an `application/x-www-form-urlencoded` body. */
export async function readForm(
  source: Request | Response,
  options: ReadOptions = {},
): Promise<URLSearchParams> {
  if (mediaType(source) !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415, { detail: 'Expected a URL-encoded form body' });
  }
  return new URLSearchParams(await readText(source, options));
}
