// Measures full request dispatch (match, middleware, handler, response) through the router.
// Run with `pnpm bench`. Numbers are for comparing changes on one machine, not absolutes.
import { errorHandler } from '../packages/http/src/index.ts';
import { createLogger } from '../packages/log/src/index.ts';
import { accessLog, cors, requestId, secureHeaders } from '../packages/middleware/src/index.ts';
import { Router } from '../packages/router/src/index.ts';

const router = new Router().use(async (_c, next) => next());
for (let i = 0; i < 50; i++) {
  router.get(`/static/route-${i}`, (c) => c.text('ok'));
  router.get(`/resources-${i}/:id`, (c) => c.text(c.params.id));
  router.post(`/resources-${i}/:id/children/:child`, (c) => c.text(c.params.child));
}
router.get('/files/*', (c) => c.text(c.params['*']));

// A realistic application: the usual middleware, ten prefix-scoped ones and an error handler.
const log = createLogger({ sink: () => {} });
const stacked = new Router()
  .use(
    requestId(),
    accessLog({ logger: log }),
    secureHeaders(),
    cors({ origin: 'https://app.example.test' }),
  )
  .onError(errorHandler());
for (let i = 0; i < 10; i++) stacked.use(`/area-${i}`, async (_c, next) => next());
for (let i = 0; i < 50; i++) stacked.get(`/area-${i % 10}/items-${i}/:id`, (c) => c.json(c.params));

const cases = [
  ['literal    GET /static/route-25', router, new Request('https://bench.test/static/route-25')],
  [
    'one param  GET /resources-25/abc',
    router,
    new Request('https://bench.test/resources-25/abc?x=1'),
  ],
  [
    'two params POST /resources-49/a/children/b',
    router,
    new Request('https://bench.test/resources-49/a/children/b', { method: 'POST' }),
  ],
  [
    'wildcard   GET /files/a/b/c/d.txt',
    router,
    new Request('https://bench.test/files/a/b/c/d.txt'),
  ],
  ['not found  GET /missing/path', router, new Request('https://bench.test/missing/path')],
  [
    'not allowed DELETE /static/route-25',
    router,
    new Request('https://bench.test/static/route-25', { method: 'DELETE' }),
  ],
  [
    'stack      GET /area-3/items-13/abc',
    stacked,
    new Request('https://bench.test/area-3/items-13/abc', {
      headers: { origin: 'https://app.example.test' },
    }),
  ],
  ['stack 404  GET /area-3/nothing', stacked, new Request('https://bench.test/area-3/nothing')],
];

const ITERATIONS = 200_000;
for (const [name, app, request] of cases) {
  for (let i = 0; i < 20_000; i++) await app.fetch(request);
  const start = performance.now();
  for (let i = 0; i < ITERATIONS; i++) await app.fetch(request);
  const elapsed = performance.now() - start;
  const perSecond = Math.round((ITERATIONS / elapsed) * 1000).toLocaleString('en-US');
  const micros = ((elapsed / ITERATIONS) * 1000).toFixed(2);
  console.log(`${name.padEnd(46)} ${perSecond.padStart(11)} req/s  ${micros} µs/req`);
}
