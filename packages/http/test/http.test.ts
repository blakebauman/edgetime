import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from '../src/index.ts';
import {
  appendVary,
  errorHandler,
  etagMatches,
  expireCookie,
  HttpError,
  isNotModified,
  parseCookies,
  parseJson,
  parseQuery,
  parseRange,
  readJson,
  readText,
  type StandardSchema,
  serializeCookie,
  withHeaders,
} from '../src/index.ts';

function streamed(chunks: string[], headers: Record<string, string> = {}): Request {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Request('https://example.test/', {
    method: 'POST',
    body,
    headers,
    duplex: 'half',
  } as RequestInit);
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected a rejection');
}

test('HttpError renders RFC 9457 problem details', async () => {
  const error = new HttpError(429, {
    detail: 'Slow down',
    headers: { 'retry-after': '60' },
    extensions: { limit: 10 },
  });
  const response = error.toResponse();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('content-type'), 'application/problem+json; charset=utf-8');
  assert.equal(response.headers.get('retry-after'), '60');
  assert.deepEqual(await response.json(), {
    limit: 10,
    type: 'about:blank',
    title: 'Too Many Requests',
    status: 429,
    detail: 'Slow down',
  });
});

test('errorHandler hides unexpected errors and reports them', async () => {
  const reported: unknown[] = [];
  const handle = errorHandler<{ id: string }>({
    report: (error) => reported.push(error),
    extensions: (c) => ({ requestId: c.id }),
  });

  const unexpected = handle(new Error('db password is hunter2'), { id: 'r1' });
  assert.equal(unexpected.status, 500);
  const body = (await unexpected.json()) as Record<string, unknown>;
  assert.equal(body.title, 'Internal Server Error');
  assert.equal(body.requestId, 'r1');
  assert.equal(JSON.stringify(body).includes('hunter2'), false);
  assert.equal(reported.length, 1);

  const routed = handle(
    Object.assign(new Error('Method Not Allowed'), { status: 405, headers: { allow: 'GET' } }),
    { id: 'r2' },
  );
  assert.equal(routed.status, 405);
  assert.equal(routed.headers.get('allow'), 'GET');
  assert.equal(reported.length, 1);

  const unavailable = handle(Object.assign(new Error('pointer read failed'), { status: 503 }), {
    id: 'r3',
  });
  assert.equal(unavailable.status, 503);
  assert.equal(JSON.stringify(await unavailable.json()).includes('pointer'), false);
  assert.equal(reported.length, 2);
  assert.equal(handle(Object.assign(new Error('odd'), { status: 200 }), { id: 'r4' }).status, 500);
});

test('errorHandler can render another body shape with the same status and headers', async () => {
  const handle = errorHandler({ body: (problem) => ({ error: problem.detail ?? problem.title }) });
  const limited = handle(
    new HttpError(429, { detail: 'Slow down', headers: { 'retry-after': '60' } }),
    undefined,
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal(limited.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await limited.json(), { error: 'Slow down' });
  assert.deepEqual(await handle(new Error('secret'), undefined).json(), {
    error: 'Internal Server Error',
  });

  assert.equal(limited.headers.get('cache-control'), 'no-store');
  const cacheable = errorHandler()(
    new HttpError(404, { headers: { 'cache-control': 'max-age=60' } }),
    undefined,
  );
  assert.equal(cacheable.headers.get('cache-control'), 'max-age=60');
  assert.equal(cacheable.headers.get('content-type'), 'application/problem+json; charset=utf-8');
  assert.equal(errorHandler({ unexpectedStatus: 503 })(new Error('down'), undefined).status, 503);

  class InputError extends Error {}
  const reported: unknown[] = [];
  const translate = errorHandler({
    map: (error) => (error instanceof InputError ? new HttpError(422, error.message) : undefined),
    report: (error) => reported.push(error),
  });
  const invalid = translate(new InputError('Bad field'), undefined);
  assert.equal(invalid.status, 422);
  assert.equal(((await invalid.json()) as { detail: string }).detail, 'Bad field');
  assert.equal(translate(new Error('other'), undefined).status, 500);
  assert.equal(reported.length, 1);
});

test('body readers enforce the limit on declared and streamed sizes', async () => {
  const declared = new Request('https://example.test/', {
    method: 'POST',
    body: 'x'.repeat(100),
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal((await rejection(readText(declared, { limit: 10 }))).status, 413);

  const chunked = streamed(['aaaa', 'bbbb', 'cccc']);
  assert.equal(chunked.headers.get('content-length'), null);
  assert.equal((await rejection(readText(chunked, { limit: 10 }))).status, 413);

  assert.equal(await readText(streamed(['he', 'llo']), { limit: 10 }), 'hello');
});

test('readJson checks content type, syntax and encoding', async () => {
  const json = { 'content-type': 'application/json; charset=utf-8' };
  assert.deepEqual(await readJson(streamed(['{"a":', '1}'], json)), { a: 1 });
  assert.equal(
    (await rejection(readJson(streamed(['{}'], { 'content-type': 'text/plain' })))).status,
    415,
  );
  assert.equal((await rejection(readJson(streamed(['{nope'], json)))).status, 400);

  const invalidUtf8 = new Request('https://example.test/', {
    method: 'POST',
    body: new Uint8Array([0xff, 0xfe]),
    headers: json,
  });
  assert.equal((await rejection(readJson(invalidUtf8))).status, 400);
});

test('cookies parse leniently and serialize with safe defaults', () => {
  assert.deepEqual(
    { ...parseCookies('a=1; b="two"; a=ignored; c=x%20y; bad') },
    { a: '1', b: 'two', c: 'x y' },
  );
  assert.equal(parseCookies('__proto__=x').constructor, undefined);

  assert.equal(
    serializeCookie('__Host-sid', 'abc', { maxAge: 60 }),
    '__Host-sid=abc; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax',
  );
  assert.equal(serializeCookie('n', 'a b;c').startsWith('n=a%20b%3Bc;'), true);
  assert.throws(() => serializeCookie('bad name', 'x'), TypeError);
  assert.throws(() => serializeCookie('__Host-x', 'v', { path: '/app' }), TypeError);
  assert.throws(() => serializeCookie('x', 'v', { sameSite: 'None', secure: false }), TypeError);
  assert.match(expireCookie('sid'), /Max-Age=0; Expires=Thu, 01 Jan 1970/);
});

test('conditional helpers follow RFC 9110', () => {
  assert.equal(etagMatches('W/"a", "b"', '"b"'), true);
  assert.equal(etagMatches('"a"', 'W/"a"'), true);
  assert.equal(etagMatches('*', '"x"'), true);
  assert.equal(etagMatches('"a"', '"b"'), false);

  const request = (headers: Record<string, string>, method = 'GET') =>
    new Request('https://example.test/', { method, headers });
  const modified = new Date('2026-01-01T00:00:00.500Z');
  assert.equal(isNotModified(request({ 'if-none-match': '"v1"' }), { etag: '"v1"' }), true);
  assert.equal(
    isNotModified(request({ 'if-modified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), {
      lastModified: modified,
    }),
    true,
  );
  // If-None-Match wins over If-Modified-Since.
  assert.equal(
    isNotModified(
      request({ 'if-none-match': '"old"', 'if-modified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }),
      { etag: '"new"', lastModified: modified },
    ),
    false,
  );
  assert.equal(
    isNotModified(request({ 'if-none-match': '"v1"' }, 'POST'), { etag: '"v1"' }),
    false,
  );
});

test('parseRange handles prefixes, suffixes and unsatisfiable ranges', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { offset: 0, length: 100 });
  assert.deepEqual(parseRange('bytes=900-', 1000), { offset: 900, length: 100 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { offset: 900, length: 100 });
  assert.deepEqual(parseRange('bytes=0-5000', 1000), { offset: 0, length: 1000 });
  assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-6', 1000), undefined);
  assert.equal(parseRange(null, 1000), undefined);
});

const userSchema: StandardSchema<unknown, { name: string }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      const name = (value as { name?: unknown } | null)?.name;
      return typeof name === 'string'
        ? { value: { name } }
        : { issues: [{ message: 'Required', path: ['name'] }] };
    },
  },
};

test('validation accepts any Standard Schema and reports issues as a 422', async () => {
  const request = (body: string) =>
    new Request('https://example.test/', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
    });
  assert.deepEqual(await parseJson(request('{"name":"Ada"}'), userSchema), { name: 'Ada' });

  const failed = await rejection(parseJson(request('{}'), userSchema));
  assert.equal(failed.status, 422);
  assert.deepEqual(failed.toProblem().errors, [{ path: 'name', message: 'Required' }]);

  const url = new URL('https://example.test/?name=Ada&tag=a&tag=b');
  assert.deepEqual(await parseQuery(url, userSchema), { name: 'Ada' });
});

test('withHeaders copies immutable responses and leaves upgrades alone', () => {
  const immutable = Response.redirect('https://example.test/next', 302);
  assert.throws(() => immutable.headers.set('x', '1'));
  const changed = withHeaders(immutable, (headers) => headers.set('x', '1'));
  assert.equal(changed.headers.get('x'), '1');
  assert.equal(changed.status, 302);
  assert.equal(changed.headers.get('location'), 'https://example.test/next');

  const mutable = new Response('ok');
  assert.equal(
    withHeaders(mutable, (headers) => headers.set('x', '1')),
    mutable,
  );

  const headers = new Headers({ vary: 'Accept-Encoding' });
  appendVary(headers, 'Origin');
  appendVary(headers, 'origin');
  assert.equal(headers.get('vary'), 'Accept-Encoding, Origin');
});

test('errorHandler keeps only safe headers from errors it did not create', () => {
  const upstream = Object.assign(new Error('upstream said no'), {
    status: 401,
    headers: new Headers({
      'set-cookie': 'session=upstream',
      'content-length': '9999',
      'www-authenticate': 'Bearer realm="x"',
      'retry-after': '30',
    }),
  });
  const response = errorHandler()(upstream, undefined);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('www-authenticate'), 'Bearer realm="x"');
  assert.equal(response.headers.get('retry-after'), '30');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('content-length'), null);

  const plain = errorHandler()(
    Object.assign(new Error('x'), { status: 405, headers: { Allow: 'GET', 'X-Internal': '1' } }),
    undefined,
  );
  assert.equal(plain.headers.get('allow'), 'GET');
  assert.equal(plain.headers.get('x-internal'), null);
});

test('a body limit that is not a number is refused instead of ignored', async () => {
  const request = new Request('https://example.test', { method: 'POST', body: 'x'.repeat(5000) });
  await assert.rejects(readText(request, { limit: Number.NaN }), RangeError);
});

test('response helpers set the content type and leave an explicit one alone', async () => {
  const data = http.json({ a: 1 }, 201);
  assert.equal(data.status, 201);
  assert.equal(data.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await data.json(), { a: 1 });
  assert.equal(http.text('hi').headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(http.html('<p>hi</p>').headers.get('content-type'), 'text/html; charset=utf-8');

  const custom = http.json(
    {},
    { status: 202, headers: { 'content-type': 'application/vnd.x+json' } },
  );
  assert.equal(custom.status, 202);
  assert.equal(custom.headers.get('content-type'), 'application/vnd.x+json');

  assert.equal(http.noContent().status, 204);
  assert.equal(http.noContent({ etag: '"v1"' }).headers.get('etag'), '"v1"');
  const moved = http.redirect(new URL('https://example.test/next'), 308);
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get('location'), 'https://example.test/next');
  assert.equal(http.redirect('/login').status, 302);
});

test('readForm parses URL-encoded bodies and refuses other types', async () => {
  const form = (type: string) =>
    new Request('https://example.test', {
      method: 'POST',
      headers: { 'content-type': type },
      body: 'a=1&b=two+words',
    });
  const fields = await http.readForm(form('application/x-www-form-urlencoded; charset=utf-8'));
  assert.equal(fields.get('b'), 'two words');
  await assert.rejects(http.readForm(form('text/plain')), (e: HttpError) => e.status === 415);
  assert.equal((await http.readBytes(new Request('https://example.test'))).byteLength, 0);
});

test('notModified carries validators, and cookie attributes are validated', () => {
  const modified = new Date('2026-01-02T03:04:05Z');
  const response = http.notModified(
    { etag: '"v2"', lastModified: modified },
    { 'cache-control': 'max-age=60' },
  );
  assert.equal(response.status, 304);
  assert.equal(response.headers.get('etag'), '"v2"');
  assert.equal(response.headers.get('last-modified'), 'Fri, 02 Jan 2026 03:04:05 GMT');
  assert.equal(response.headers.get('cache-control'), 'max-age=60');
  const since = new Request('https://example.test', {
    headers: { 'if-modified-since': 'Fri, 02 Jan 2026 03:04:05 GMT' },
  });
  assert.equal(isNotModified(since, { lastModified: modified }), true);
  assert.equal(isNotModified(since, { lastModified: new Date('2026-01-03T00:00:00Z') }), false);

  assert.throws(() => serializeCookie('bad name', 'v'), TypeError);
  assert.throws(() => serializeCookie('a', 'v', { path: '/x; Domain=evil.test' }), TypeError);
  assert.throws(() => serializeCookie('a', 'v', { sameSite: 'None', secure: false }), TypeError);
  assert.throws(() => serializeCookie('__Secure-a', 'v', { secure: false }), TypeError);
  assert.equal(parseCookies('a="quoted"; b=%zz; novalue').a, 'quoted');
  assert.equal(parseCookies('b=%zz').b, '%zz');
});

test('an invalid status is refused, and failing callbacks do not cost the response', async () => {
  assert.throws(() => new HttpError(204), RangeError);
  assert.throws(() => new HttpError(1000), RangeError);
  assert.throws(() => new HttpError(404.5), RangeError);

  const boom = () => {
    throw new Error('callback failed');
  };
  const handle = errorHandler({ report: boom, extensions: boom, body: boom, map: boom });
  const response = handle(new HttpError(503, { headers: { 'retry-after': '5' } }), undefined);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal(response.headers.get('content-type'), 'application/problem+json; charset=utf-8');
  assert.equal(((await response.json()) as { title: string }).title, 'Service Unavailable');
  assert.equal(handle(new Error('x'), undefined).status, 500);
});
