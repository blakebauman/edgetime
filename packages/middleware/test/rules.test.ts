import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Router } from '@edgetime/router';
import {
  accessLog,
  bodyLimit,
  cors,
  memoryRateLimiter,
  rateLimit,
  requestId,
  sameOrigin,
  secureHeaders,
} from '../src/index.ts';

async function noUnhandled(run: () => unknown): Promise<void> {
  const seen: unknown[] = [];
  const listen = (reason: unknown) => seen.push(reason);
  process.on('unhandledRejection', listen);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off('unhandledRejection', listen);
  }
  assert.deepEqual(seen, []);
}
const rejects = async (): Promise<never> => {
  throw new Error('async callback failed');
};

test('settings are checked when the middleware is made', () => {
  const wrong: (() => unknown)[] = [
    () => secureHeaders({ 'content-security-policy': "default-src 'self';\n img-src *" }),
    () => secureHeaders({ 'bad name': 'x' }),
    () => secureHeaders({ 'x-frame-options': undefined as never }),
    () => cors({} as never),
    () => cors({ origin: 42 as never }),
    () => cors({ origin: 'https://A.example/' }),
    () => cors({ origin: ['*'] }),
    () => cors({ origin: '*', exposeHeaders: ['x-é'] }),
    () => requestId({ header: 'x request id' }),
    () => requestId({ generate: 'nope' as never }),
    () => sameOrigin({ allow: 'https://app.example' as never }),
    () => sameOrigin({ allow: ['https://app.example/'] }),
    () => bodyLimit('10' as never),
    () => rateLimit({} as never),
    () => accessLog({} as never),
  ];
  for (const [index, make] of wrong.entries()) assert.throws(make, Error, `case ${index}`);
});

test('an async predicate or key never fails open', async () => {
  const open = new Router()
    .use(cors({ origin: (async () => false) as never, credentials: true, allowHeaders: [] }))
    .get('/', (c) => c.text('ok'));
  const response = await open.fetch(
    new Request('http://x/', { headers: { origin: 'https://evil.example' } }),
  );
  assert.equal(response.headers.get('access-control-allow-origin'), null);

  const limiter = memoryRateLimiter({ limit: 1, period: 60 });
  const limited = new Router()
    .use(rateLimit({ limiter: () => limiter, key: (async () => 'ip') as never }))
    .get('/', (c) => c.text('ok'));
  assert.equal((await limited.fetch(new Request('http://x/'))).status, 500);
  const loose = new Router()
    .use(
      rateLimit({
        limiter: () => ({ limit: async () => ({ success: 'false' }) }) as never,
        key: () => 'k',
      }),
    )
    .get('/', (c) => c.text('ok'));
  assert.equal((await loose.fetch(new Request('http://x/'))).status, 429);
});

test('a failing generator or async logger does not fail the request', async () => {
  const app = new Router()
    .use(
      requestId({
        generate: () => {
          throw new Error('generator down');
        },
      }),
      accessLog({
        logger: { info: rejects, warn: rejects, error: rejects } as never,
        fields: rejects as never,
      }),
    )
    .post('/pay', (c) => c.json({ ok: true }, 201));
  await noUnhandled(async () => {
    const response = await app.fetch(new Request('http://x/pay', { method: 'POST' }));
    assert.equal(response.status, 201);
    assert.match(response.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
  });
  const odd = new Router().use(requestId({ generate: () => 'a\nb' })).get('/', (c) => c.text('ok'));
  assert.equal((await odd.fetch(new Request('http://x/'))).status, 200);
});

test('a clock that returns no time does not lock a key out', async () => {
  let broken = true;
  const limiter = memoryRateLimiter({
    limit: 1,
    period: 0.02,
    now: () => (broken ? Number.NaN : Date.now()),
  });
  assert.equal((await limiter.limit({ key: 'k' })).success, true);
  assert.equal((await limiter.limit({ key: 'k' })).success, false);
  broken = false;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal((await limiter.limit({ key: 'k' })).success, true);
});
