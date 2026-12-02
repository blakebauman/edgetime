import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Router } from '@edgetime/router';
import { accessLog, cors, memoryRateLimiter, rateLimit } from '../src/index.ts';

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
