// Measures full request dispatch (match, middleware, handler, response) through the router.
// Run with `pnpm bench`. Numbers are for comparing changes on one machine, not absolutes.
import { Router } from '../packages/router/src/index.ts';

const router = new Router().use(async (_c, next) => next());
for (let i = 0; i < 50; i++) {
  router.get(`/static/route-${i}`, (c) => c.text('ok'));
  router.get(`/resources-${i}/:id`, (c) => c.text(c.params.id));
  router.post(`/resources-${i}/:id/children/:child`, (c) => c.text(c.params.child));
}
router.get('/files/*', (c) => c.text(c.params['*']));

const cases = {
  'literal    GET /static/route-25': new Request('https://bench.test/static/route-25'),
  'one param  GET /resources-25/abc': new Request('https://bench.test/resources-25/abc?x=1'),
  'two params POST /resources-49/a/children/b': new Request(
    'https://bench.test/resources-49/a/children/b',
    { method: 'POST' },
  ),
  'wildcard   GET /files/a/b/c/d.txt': new Request('https://bench.test/files/a/b/c/d.txt'),
  'not found  GET /missing/path': new Request('https://bench.test/missing/path'),
};

const ITERATIONS = 200_000;
for (const [name, request] of Object.entries(cases)) {
  for (let i = 0; i < 20_000; i++) await router.fetch(request);
  const start = performance.now();
  for (let i = 0; i < ITERATIONS; i++) await router.fetch(request);
  const elapsed = performance.now() - start;
  const perSecond = Math.round((ITERATIONS / elapsed) * 1000).toLocaleString('en-US');
  const micros = ((elapsed / ITERATIONS) * 1000).toFixed(2);
  console.log(`${name.padEnd(46)} ${perSecond.padStart(11)} req/s  ${micros} µs/req`);
}
