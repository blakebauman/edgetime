import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler, type HttpError } from '@edgetime/http';
import { Router } from '@edgetime/router';
import {
  accessLog,
  bodyLimit,
  clientAddress,
  cors,
  enforceRateLimit,
  memoryRateLimiter,
  type RateLimiter,
  rateLimit,
  requestId,
  sameOrigin,
  secureHeaders,
} from '../src/index.ts';

const send = (router: Router<never>, path: string, init?: RequestInit, env?: unknown) =>
  router.fetch(new Request(`https://api.example.test${path}`, init), env as never);

test('requestId generates an ID, and trusts an inbound one only when told to', async () => {
  const app = new Router<{ vars: { requestId: string } }>()
    .use(requestId())
    .get('/', (c) => c.text(c.get('requestId')));
  const response = await send(app, '/', { headers: { 'x-request-id': 'caller-chosen-id' } });
  const id = response.headers.get('x-request-id');
  assert.match(String(id), /^[0-9a-f-]{36}$/);
  assert.equal(await response.text(), id);

  const trusting = new Router().use(requestId({ trustInbound: true })).get('/', (c) => c.text(''));
  const echoed = await send(trusting, '/', { headers: { 'x-request-id': 'caller-chosen-id' } });
  assert.equal(echoed.headers.get('x-request-id'), 'caller-chosen-id');
  const malformed = await send(trusting, '/', {
    headers: { 'x-request-id': 'has spaces <script>' },
  });
  assert.match(String(malformed.headers.get('x-request-id')), /^[0-9a-f-]{36}$/);
});

test('accessLog records status and level, without the query string', async () => {
  const lines: [string, Record<string, unknown>][] = [];
  const logger = {
    info: (_m: string, f = {}) => void lines.push(['info', f]),
    warn: (_m: string, f = {}) => void lines.push(['warn', f]),
    error: (_m: string, f = {}) => void lines.push(['error', f]),
  };
  const app = new Router<{ vars: { requestId: string } }>()
    .use(requestId(), accessLog({ logger }))
    .get('/ok', (c) => c.text('ok'))
    .get('/boom', () => {
      throw new Error('kaput');
    });
  await send(app, '/ok?token=secret');
  await send(app, '/missing');
  await send(app, '/boom');
  assert.deepEqual(
    lines.map(([level, f]) => [level, f.path, f.status]),
    [
      ['info', '/ok', 200],
      ['warn', '/missing', 404],
      ['error', '/boom', 500],
    ],
  );
  assert.equal(typeof lines[0]?.[1].requestId, 'string');
  assert.ok(lines[2]?.[1].error instanceof Error);
});

test('cors answers preflight and decorates responses for allowed origins only', async () => {
  const app = new Router()
    .use(
      cors({
        origin: ['https://app.example.test'],
        credentials: true,
        allowHeaders: ['content-type'],
        exposeHeaders: ['etag'],
      }),
    )
    .get('/data', (c) => c.json({}))
    .onError(errorHandler());

  const preflight = await send(app, '/data', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example.test',
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example.test');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');

  const allowed = await send(app, '/data', { headers: { origin: 'https://app.example.test' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.test');
  assert.equal(allowed.headers.get('access-control-expose-headers'), 'etag');
  assert.equal(allowed.headers.get('vary'), 'Origin');

  const denied = await send(app, '/data', { headers: { origin: 'https://evil.example.test' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal(denied.headers.get('vary'), 'Origin');

  // Error responses from the router carry CORS headers too.
  const missing = await send(app, '/nope', { headers: { origin: 'https://app.example.test' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('access-control-allow-origin'), 'https://app.example.test');

  assert.throws(() => cors({ origin: '*', credentials: true }), TypeError);
  // A credentialed caller is never granted whatever headers it asks for.
  assert.throws(() => cors({ origin: 'https://app.example.test', credentials: true }), TypeError);
});

test('secureHeaders applies defaults without overriding the handler', async () => {
  const app = new Router()
    .use(
      secureHeaders({ 'Content-Security-Policy': "default-src 'none'", 'x-frame-options': false }),
    )
    .get('/', (c) => c.text('ok', { headers: { 'referrer-policy': 'no-referrer' } }));
  const response = await send(app, '/');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'");
  assert.equal(response.headers.get('x-frame-options'), null);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});

test('sameOrigin refuses cross-site writes but not reads or non-browser clients', async () => {
  const app = new Router()
    .use(sameOrigin({ allow: ['https://admin.example.test'] }))
    .all('/x', (c) => c.text('ok'));
  const post = (headers: Record<string, string>) => send(app, '/x', { method: 'POST', headers });

  assert.equal((await post({})).status, 200);
  assert.equal((await post({ origin: 'https://api.example.test' })).status, 200);
  assert.equal((await post({ 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal(
    (await post({ origin: 'https://admin.example.test', 'sec-fetch-site': 'cross-site' })).status,
    200,
  );
  assert.equal((await post({ origin: 'https://evil.example.test' })).status, 403);
  assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(
    (await post({ 'sec-fetch-site': 'same-site', origin: 'https://api.example.test' })).status,
    403,
  );
  const read = await send(app, '/x', { headers: { origin: 'https://evil.example.test' } });
  assert.equal(read.status, 200);
});

test('bodyLimit rejects an oversized declared length', async () => {
  const app = new Router().use(bodyLimit(8)).post('/', (c) => c.text('ok'));
  const post = (length: string) =>
    send(app, '/', { method: 'POST', body: 'x', headers: { 'content-length': length } });
  assert.equal((await post('8')).status, 200);
  assert.equal((await post('9')).status, 413);
});

test('bodyLimit bounds a body without a declared length, however it is read', async () => {
  const app = new Router()
    .use(bodyLimit(8))
    .post('/buffer', async (c) => c.text(String((await c.req.arrayBuffer()).byteLength)))
    .post('/json', async (c) => c.json(await c.req.json()))
    .post('/ignore', (c) => c.text('ok'))
    .onError(errorHandler());
  const streamed = (text: string): RequestInit =>
    ({
      method: 'POST',
      duplex: 'half',
      body: new ReadableStream({
        start(controller) {
          // Split, so the limit is crossed part-way through the stream.
          for (const part of [text.slice(0, 4), text.slice(4)]) {
            controller.enqueue(new TextEncoder().encode(part));
          }
          controller.close();
        },
      }),
    }) as RequestInit;
  assert.equal(await (await send(app, '/buffer', streamed('12345678'))).text(), '8');
  assert.equal((await send(app, '/buffer', streamed('123456789'))).status, 413);
  assert.equal((await send(app, '/json', streamed('"a long string"'))).status, 413);
  assert.equal((await send(app, '/json', streamed('[1,2]'))).status, 200);
  // A handler that never reads the body is not affected.
  assert.equal((await send(app, '/ignore', streamed('123456789'))).status, 200);
});

test('rateLimit answers 429 with Retry-After and skips when no limiter is bound', async () => {
  type App = { env: { LIMITER?: RateLimiter } };
  const app = new Router<App>()
    .use(rateLimit<App>({ limiter: (c) => c.env.LIMITER, key: (c) => c.path, retryAfter: 30 }))
    .get('/a', (c) => c.text('a'))
    .get('/b', (c) => c.text('b'));

  let time = 0;
  const env = { LIMITER: memoryRateLimiter({ limit: 2, period: 10, now: () => time }) };
  assert.equal((await send(app, '/a', {}, env)).status, 200);
  assert.equal((await send(app, '/a', {}, env)).status, 200);
  const limited = await send(app, '/a', {}, env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '30');
  assert.equal((await send(app, '/b', {}, env)).status, 200);
  assert.equal((await send(app, '/a', {}, {})).status, 200);

  const strict = new Router<App>()
    .use(
      rateLimit<App>({
        limiter: (c) => c.env.LIMITER,
        key: (c) => clientAddress(c.req, 'x-client-ip'),
        required: true,
      }),
    )
    .get('/a', (c) => c.text('a'))
    .onError(errorHandler());
  const fromClient = { headers: { 'x-client-ip': '203.0.113.7' } };
  assert.equal((await send(strict, '/a', fromClient, {})).status, 503);
  assert.equal((await send(strict, '/a', fromClient, env)).status, 200);
  // Without the address the request is refused rather than counted in a bucket every such
  // request would share, unless the application chooses to let it through.
  assert.equal((await send(strict, '/a', {}, env)).status, 503);
  const lenient = new Router<App>()
    .use(
      rateLimit<App>({
        limiter: (c) => c.env.LIMITER,
        key: (c) => clientAddress(c.req, 'x-client-ip'),
        onMissingKey: 'skip',
      }),
    )
    .get('/a', (c) => c.text('a'));
  assert.equal((await send(lenient, '/a', {}, env)).status, 200);
  assert.throws(
    () => rateLimit({ limiter: () => undefined, key: () => 'k', onMissingKey: 'share' as never }),
    TypeError,
  );
  assert.equal(
    clientAddress(new Request('http://x/', { headers: { 'x-client-ip': '' } }), 'x-client-ip'),
    undefined,
  );

  await assert.rejects(
    enforceRateLimit(env.LIMITER, '/a', { detail: 'Too many forms', retryAfter: 5 }),
    (error: HttpError) =>
      error.status === 429 &&
      error.detail === 'Too many forms' &&
      error.headers?.['retry-after'] === '5',
  );
  await enforceRateLimit(undefined, '/a');

  time = 10_000;
  assert.equal((await send(app, '/a', {}, env)).status, 200);
  assert.equal((await send(app, '/a', {}, {})).status, 200);
});

test('a failing access-log field callback does not fail the request', async () => {
  const records: Record<string, unknown>[] = [];
  const logger = {
    info: (_message: string, fields?: Record<string, unknown>) => void records.push(fields ?? {}),
    warn: () => {},
    error: () => {},
  };
  const app = new Router()
    .use(
      accessLog({
        logger,
        fields: () => {
          throw new Error('fields failed');
        },
      }),
    )
    .get('/', (c) => c.text('ok'));
  assert.equal((await send(app as never, '/')).status, 200);
  assert.ok(records[0]?.fieldsError instanceof Error);
  assert.throws(() => bodyLimit(Number.NaN), RangeError);
});
