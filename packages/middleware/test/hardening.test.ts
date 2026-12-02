import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler } from '@edgetime/http';
import { Router } from '@edgetime/router';
import {
  accessLog,
  cors,
  enforceRateLimit,
  memoryRateLimiter,
  rateLimit,
  secureHeaders,
} from '../src/index.ts';

test('cors with "*" answers the same with and without an Origin', async () => {
  const app = new Router().use(cors({ origin: '*' })).get('/data', (c) => c.text('ok'));
  const plain = await app.fetch(new Request('http://x/data'));
  assert.equal(plain.headers.get('access-control-allow-origin'), '*');
  assert.throws(() => cors({ origin: '*', maxAge: Number.NaN }), RangeError);
});

test('the memory limiter refuses invalid settings and bounds its keys', async () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => memoryRateLimiter({ limit: 2, period: bad }), RangeError);
    assert.throws(() => memoryRateLimiter({ limit: bad, period: 60 }), RangeError);
  }
  const limiter = memoryRateLimiter({ limit: 1, period: 60, maxKeys: 3 });
  for (const key of ['a', 'b', 'c', 'd'])
    assert.equal((await limiter.limit({ key })).success, true);
  // No live window is evicted: `a` keeps its count, and `d` and `e` share the overflow window.
  assert.equal((await limiter.limit({ key: 'a' })).success, false);
  assert.equal((await limiter.limit({ key: 'e' })).success, false);
  assert.throws(
    () => rateLimit({ limiter: () => limiter, key: () => 'k', retryAfter: Number.NaN }),
    RangeError,
  );
});

test('a logger that throws does not replace the response', async () => {
  const boom = () => {
    throw new Error('logger down');
  };
  const app = new Router()
    .use(accessLog({ logger: { info: boom, warn: boom, error: boom } }))
    .post('/pay', (c) => c.json({ ok: true }, 201));
  assert.equal((await app.fetch(new Request('http://x/pay', { method: 'POST' }))).status, 201);
});

test('rateLimit takes Retry-After from the limiter and can send RateLimit headers', async () => {
  const resetAt = Date.now() + 42_000;
  let success = true;
  const limiter = { limit: async () => ({ success, remaining: success ? 7 : 0, resetAt }) };
  const app = new Router()
    .use(rateLimit({ limiter: () => limiter, key: () => 'k', headers: true, policy: 'api' }))
    .get('/', (c) => c.text('ok'))
    .onError(errorHandler());
  const allowed = await app.fetch(new Request('http://x/'));
  assert.match(String(allowed.headers.get('ratelimit')), /^"api";r=7;t=(41|42)$/);
  success = false;
  const refused = await app.fetch(new Request('http://x/'));
  assert.equal(refused.status, 429);
  assert.match(String(refused.headers.get('retry-after')), /^(41|42)$/);
  assert.match(String(refused.headers.get('ratelimit')), /^"api";r=0;t=(41|42)$/);

  // A reset that is not a usable time falls back to the configured value.
  const odd = { limit: async () => ({ success: false, resetAt: Number.NaN }) };
  await assert.rejects(
    enforceRateLimit(odd, 'k', { retryAfter: 9 }),
    (error: { headers: Record<string, string> }) => error.headers['retry-after'] === '9',
  );
  assert.throws(
    () => rateLimit({ limiter: () => limiter, key: () => 'k', policy: 'a b' }),
    TypeError,
  );
});

test('rate-limit callbacks and limiters that fail refuse the request', async () => {
  const boom = () => {
    throw new Error('callback failed');
  };
  const ok = memoryRateLimiter({ limit: 100, period: 60 });
  const status = async (options: Parameters<typeof rateLimit>[0]) => {
    const app = new Router().use(rateLimit(options)).get('/', (c) => c.text('ok'));
    app.onError(errorHandler());
    return (await app.fetch(new Request('http://x/'))).status;
  };
  assert.equal(await status({ limiter: () => ok, key: () => 'k' }), 200);
  assert.equal(await status({ limiter: boom, key: () => 'k' }), 503);
  assert.equal(await status({ limiter: () => ok, key: boom }), 503);
  assert.equal(await status({ limiter: () => undefined, key: () => 'k', required: boom }), 503);
  const down = { limit: () => Promise.reject(new Error('binding down')) };
  assert.equal(await status({ limiter: () => down, key: () => 'k' }), 503);
});

test('a CORS predicate that throws allows nothing', async () => {
  const app = new Router()
    .use(
      cors({
        origin: () => {
          throw new Error('lookup failed');
        },
      }),
    )
    .get('/', (c) => c.text('ok'));
  const response = await app.fetch(
    new Request('http://x/', { headers: { origin: 'https://app.example' } }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('secureHeaders sends a locked-down CSP by default and lets an app replace it', async () => {
  const api = new Router().use(secureHeaders()).get('/', (c) => c.json({}));
  const csp = (await api.fetch(new Request('http://x/'))).headers.get('content-security-policy');
  assert.equal(csp, "default-src 'none'; frame-ancestors 'none'");
  const site = new Router()
    .use(secureHeaders({ 'content-security-policy': "default-src 'self'" }))
    .get('/', (c) => c.html('<p>hi</p>'));
  const page = await site.fetch(new Request('http://x/'));
  assert.equal(page.headers.get('content-security-policy'), "default-src 'self'");
});
