import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  byHost,
  compose,
  hostOf,
  type Middleware,
  normalizePath,
  pathOf,
  perEnv,
  provide,
  RouteError,
  Router,
} from '../src/index.ts';

const get = (router: Router<never>, path: string, init?: RequestInit) =>
  router.fetch(new Request(`https://example.test${path}`, init));

test('pathOf extracts the path without query or fragment', () => {
  assert.equal(pathOf('https://example.test'), '/');
  assert.equal(pathOf('https://example.test/a/b?x=1'), '/a/b');
  assert.equal(pathOf('https://example.test/a#frag'), '/a');
  assert.equal(pathOf('http://localhost:8787/?q=/x'), '/');
});

test('matches literal routes and ignores a trailing slash', async () => {
  const router = new Router().get('/', (c) => c.text('root')).get('/health', (c) => c.text('ok'));
  assert.equal(await (await get(router, '/')).text(), 'root');
  assert.equal(await (await get(router, '/health')).text(), 'ok');
  assert.equal(await (await get(router, '/health/?probe=1')).text(), 'ok');
});

test('extracts and decodes typed parameters', async () => {
  const router = new Router().get('/users/:id/posts/:post', (c) =>
    c.json({ id: c.params.id, post: c.params.post }),
  );
  const response = await get(router, '/users/a%20b/posts/42');
  assert.deepEqual(await response.json(), { id: 'a b', post: '42' });
  assert.equal((await get(router, '/users//posts/42')).status, 404);
});

test('prefers literal over parameter over wildcard, and backtracks', async () => {
  const router = new Router()
    .get('/files/*', (c) => c.text(`wild:${c.params['*']}`))
    .get('/files/:name', (c) => c.text(`param:${c.params.name}`))
    .get('/files/index', (c) => c.text('literal'))
    .get('/files/:name/meta', (c) => c.text(`meta:${c.params.name}`));
  assert.equal(await (await get(router, '/files/index')).text(), 'literal');
  assert.equal(await (await get(router, '/files/a')).text(), 'param:a');
  assert.equal(await (await get(router, '/files/a/meta')).text(), 'meta:a');
  assert.equal(await (await get(router, '/files/a/b/c')).text(), 'wild:a/b/c');
  assert.equal(await (await get(router, '/files/index/extra')).text(), 'wild:index/extra');
  assert.equal(await (await get(router, '/files')).text(), 'wild:');
});

test('falls back to another branch when a literal has no route for the method', async () => {
  const router = new Router()
    .get('/users/me', (c) => c.text('me'))
    .post('/users/:id', (c) => c.text(`post:${c.params.id}`));
  const response = await get(router, '/users/me', { method: 'POST' });
  assert.equal(await response.text(), 'post:me');
});

test('answers 404, 405 with Allow, and automatic OPTIONS', async () => {
  const router = new Router()
    .get('/items', (c) => c.text('list'))
    .post('/items', (c) => c.text('new'));
  assert.equal((await get(router, '/nope')).status, 404);

  const wrong = await get(router, '/items', { method: 'DELETE' });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET, HEAD, OPTIONS, POST');

  const options = await get(router, '/items', { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('allow'), 'GET, HEAD, OPTIONS, POST');
});

test('serves HEAD from the GET route without a body', async () => {
  const router = new Router().get('/doc', (c) => c.text('body', { headers: { etag: '"v1"' } }));
  const response = await get(router, '/doc', { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('etag'), '"v1"');
  assert.equal(await response.text(), '');
});

test('all() matches any method but a specific route wins', async () => {
  const router = new Router().all('/any', (c) => c.text('all')).put('/any', (c) => c.text('put'));
  assert.equal(await (await get(router, '/any', { method: 'PATCH' })).text(), 'all');
  assert.equal(await (await get(router, '/any', { method: 'PUT' })).text(), 'put');
});

test('runs middleware in order, scoped by prefix, around every outcome', async () => {
  const seen: string[] = [];
  const mark =
    (name: string): Middleware =>
    async (_c, next) => {
      seen.push(`>${name}`);
      const response = await next();
      seen.push(`<${name}`);
      response.headers.append('x-seen', name);
      return response;
    };
  const router = new Router()
    .get('/api/thing', (c) => c.text('thing'))
    .use(mark('global'))
    .use('/api', mark('api'))
    .use('/apix', mark('never'));

  const hit = await get(router, '/api/thing');
  assert.deepEqual(seen, ['>global', '>api', '<api', '<global']);
  assert.equal(hit.headers.get('x-seen'), 'api, global');

  const miss = await get(router, '/other');
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('x-seen'), 'global');
});

test('turns thrown errors into responses that outer middleware still sees', async () => {
  let observed: unknown;
  const router = new Router()
    .use(async (c, next) => {
      const response = await next();
      observed = c.error;
      response.headers.set('x-wrapped', '1');
      return response;
    })
    .get('/boom', () => {
      throw new Error('secret detail');
    });
  const response = await get(router, '/boom');
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('x-wrapped'), '1');
  assert.equal(await response.text(), 'Internal Server Error');
  assert.ok(observed instanceof Error);
});

test('onError receives route errors and thrown values, and survives its own failure', async () => {
  const router = new Router()
    .get('/boom', () => {
      throw new Error('x');
    })
    .get('/bad-handler', () => {
      throw new RangeError('handler');
    })
    .onError((error, c) => {
      if (error instanceof RangeError) throw new Error('handler failed too');
      const status = error instanceof RouteError ? error.status : 500;
      return c.json({ status }, status);
    });
  assert.deepEqual(await (await get(router, '/missing')).json(), { status: 404 });
  assert.deepEqual(await (await get(router, '/boom')).json(), { status: 500 });
  assert.equal((await get(router, '/bad-handler')).status, 500);
});

test('rejects a second next() call and a handler without a response', async () => {
  const twice = new Router()
    .use(async (_c, next) => {
      await next();
      return next();
    })
    .get('/', (c) => c.text('ok'));
  assert.equal((await get(twice, '/')).status, 500);

  const empty = new Router().get('/', (() => undefined) as unknown as Middleware);
  assert.equal((await get(empty, '/')).status, 500);
});

test('mounts a child router with its middleware scoped to the prefix', async () => {
  const child = new Router()
    .use(async (_c, next) => {
      const response = await next();
      response.headers.set('x-child', '1');
      return response;
    })
    .get('/', (c) => c.text('child root'))
    .get('/items/:id', (c) => c.text(`item ${c.params.id}`));
  const router = new Router().get('/top', (c) => c.text('top')).mount('/v1', child);

  assert.equal(await (await get(router, '/v1')).text(), 'child root');
  const item = await get(router, '/v1/items/7');
  assert.equal(await item.text(), 'item 7');
  assert.equal(item.headers.get('x-child'), '1');
  assert.equal((await get(router, '/top')).headers.get('x-child'), null);
});

test('threads env, ctx and typed vars through the context', async () => {
  type App = { env: { NAME: string }; vars: { user: string } };
  const waited: Promise<unknown>[] = [];
  const router = new Router<App>()
    .use((c, next) => {
      c.set('user', `user-of-${c.env.NAME}`);
      return next();
    })
    .get('/who', (c) => {
      c.ctx.waitUntil(Promise.resolve('later'));
      return c.json({ user: c.get('user'), q: c.query('q') });
    });
  const response = await router.fetch(
    new Request('https://example.test/who?q=1'),
    { NAME: 'env' },
    { waitUntil: (p) => void waited.push(p) },
  );
  assert.deepEqual(await response.json(), { user: 'user-of-env', q: '1' });
  assert.equal(waited.length, 1);
});

test('rejects invalid route definitions at registration', () => {
  assert.throws(() => new Router().get('no-slash', (c) => c.text('')), TypeError);
  assert.throws(() => new Router().get('/a/*/b', (c) => c.text('')), TypeError);
  assert.throws(() => new Router().get('/:id/:id', (c) => c.text('')), TypeError);
  assert.throws(
    () => new Router().get('/a', (c) => c.text('')).get('/a/', (c) => c.text('')),
    /Duplicate route/,
  );
  assert.throws(() => new Router().use('/users/:id', (_c, next) => next()), TypeError);
});

test('perEnv builds once per environment object', () => {
  let builds = 0;
  const client = perEnv((env: { URL: string }) => ({ url: env.URL, n: ++builds }));
  const a = { URL: 'a' };
  assert.equal(client(a), client(a));
  assert.equal(client({ URL: 'b' }).n, 2);
});

test('hostOf extracts the host name without port or credentials', () => {
  assert.equal(hostOf('https://API.example.test/a'), 'api.example.test');
  assert.equal(hostOf('http://localhost:8787/?q=a:b@c'), 'localhost');
  assert.equal(hostOf('https://user:pw@example.test:444'), 'example.test');
  assert.equal(hostOf('http://[::1]:8787/x'), '[::1]');
  assert.equal(hostOf('https://example.test?x=1'), 'example.test');
});

test('byHost prefers an exact host, then the longest wildcard, then the fallback', async () => {
  const named = (name: string) => () => new Response(name);
  const api = new Router<{ env: { NAME: string } }>().get('/', (c) => c.text(c.env.NAME));
  const dispatch = byHost<{ NAME: string }, undefined>(
    {
      'api.example.test': api,
      '*.example.test': named('tenant'),
      '*.eu.example.test': named('eu-tenant'),
    },
    named('fallback'),
  );
  const ask = async (host: string) =>
    (await dispatch(new Request(`https://${host}/`), { NAME: 'api' }, undefined)).text();

  assert.equal(await ask('api.example.test'), 'api');
  assert.equal(await ask('acme.example.test'), 'tenant');
  assert.equal(await ask('acme.eu.example.test'), 'eu-tenant');
  assert.equal(await ask('example.test'), 'fallback');
  assert.equal(await ask('notexample.test'), 'fallback');

  const strict = byHost({ 'api.example.test': named('api') });
  const missed = await strict(new Request('https://other.test/'), undefined, undefined);
  assert.equal(missed.status, 404);
  assert.throws(() => byHost({ 'a.*.test': named('x') }), TypeError);
});

test('compose runs middleware in order as one unit', async () => {
  const order: string[] = [];
  const step =
    (name: string): Middleware =>
    async (_c, next) => {
      order.push(`${name}:in`);
      const response = await next();
      order.push(`${name}:out`);
      return response;
    };
  const guard: Middleware = (c) => c.text('stopped', 403);
  const router = new Router()
    .get('/open', compose(step('a'), step('b')), (c) => c.text('ok'))
    .get('/closed', compose(step('c'), guard), () => assert.fail('handler must not run'));

  assert.equal(await (await get(router, '/open')).text(), 'ok');
  assert.deepEqual(order, ['a:in', 'b:in', 'b:out', 'a:out']);
  assert.equal((await get(router, '/closed')).status, 403);
  assert.equal(
    await (
      await get(
        new Router().get('/', compose(), (c) => c.text('x')),
        '/',
      )
    ).text(),
    'x',
  );
});

test('provide builds a dependency on first read, once per request', async () => {
  type App = {
    env: { DSN: string };
    vars: { db: { dsn: string; id: number }; clock: () => number };
  };
  let built = 0;
  const router = new Router<App>()
    .use(
      provide<App>({
        db: (c) => ({ dsn: c.env.DSN, id: ++built }),
        clock: () => () => 42,
      }),
    )
    .get('/unused', (c) => c.text('none'))
    .get('/used', (c) =>
      c.json({ first: c.get('db').id, second: c.get('db').id, at: c.get('clock')() }),
    )
    .get('/override', (c) => {
      c.set('db', { dsn: 'fake', id: 0 });
      return c.json(c.get('db'));
    });
  const ask = (path: string) =>
    router.fetch(new Request(`https://example.test${path}`), { DSN: 'postgres://db' });

  assert.equal(await (await ask('/unused')).text(), 'none');
  assert.equal(built, 0);
  assert.deepEqual(await (await ask('/used')).json(), { first: 1, second: 1, at: 42 });
  assert.deepEqual(await (await ask('/used')).json(), { first: 2, second: 2, at: 42 });
  assert.deepEqual(await (await ask('/override')).json(), { dsn: 'fake', id: 0 });
  assert.equal(built, 2);
});

test('percent-encoding cannot sidestep routes or prefix middleware', async () => {
  const guard: Middleware = (c) => c.text('blocked', 403);
  const router = new Router()
    .use('/files/private', guard)
    .use('/users/admin', guard)
    .get('/files/*', (c) => c.text(c.params['*']))
    .get('/users/:id', (c) => c.text(c.params.id))
    .get('/health', (c) => c.text(c.path));

  assert.equal((await get(router, '/files/%70rivate/secret.txt')).status, 403);
  assert.equal((await get(router, '/users/%61dmin')).status, 403);
  assert.equal((await get(router, '/files/%2e%2e/files/private/x')).status, 403);
  assert.equal(await (await get(router, '/he%61lth')).text(), '/health');
  // An encoded slash is data inside one segment, never a separator. Decoded into a parameter it
  // is refused by default, and passed on when strict parameters are switched off.
  assert.equal((await get(router, '/users/a%2fb')).status, 404);
  const lenient = new Router({ strictParams: false }).get('/users/:id', (c) => c.text(c.params.id));
  assert.equal(await (await get(lenient, '/users/a%2fb')).text(), 'a/b');
  assert.equal((await get(router, '/files%2Fprivate/x')).status, 404);
  assert.equal(normalizePath('/a%2fb/%7Euser/%zz/%4'), '/a%2Fb/~user/%25zz/%254');

  // A stray "%" must not be able to join a decoded character into a new escape.
  for (const path of ['/files/%6%31dmin', '/%%361dmin', '/%%3661', '/%2561dmin', '/100%']) {
    const once = normalizePath(path);
    assert.equal(normalizePath(once), once, path);
  }
  const strict = new Router()
    .use('/files/admin', guard)
    .use('/admin', guard)
    .get('/files/:name', (c) => c.text(c.params.name))
    .get('/:page', (c) => c.text(c.params.page));
  assert.equal(await (await get(strict, '/files/%6%31dmin')).text(), '%61dmin');
  assert.equal(await (await get(strict, '/%%361dmin')).text(), '%61dmin');
  assert.equal((await get(strict, '/files/admin')).status, 403);

  // Registered paths are spelled the way request paths arrive.
  const words = new Router()
    .use('/café', guard)
    .get('/:page', (c) => c.text(c.params.page))
    .get('/naïve/%7euser', (c) => c.text('found'));
  assert.equal((await get(words, '/café')).status, 403);
  assert.equal((await get(words, '/caf%C3%A9/menu')).status, 403);
  assert.equal(await (await get(words, '/naïve/~user')).text(), 'found');
  assert.throws(() => new Router().get('/a?b', (c) => c.text('')), TypeError);
});

test('URL helpers do not mistake later text for a scheme or host', () => {
  assert.equal(hostOf('/path?next=http://evil.test/x'), '');
  assert.equal(pathOf('/path?next=http://evil.test/x'), '/path');
  assert.equal(hostOf('https://evil.test\\@good.test/'), 'evil.test');
});

test('the default error response never echoes a foreign error message', async () => {
  const router = new Router().get('/x', () => {
    throw Object.assign(new Error('GET https://internal.test/?api_key=SECRET failed'), {
      status: 404,
    });
  });
  const response = await get(router, '/x');
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'Request failed');
  assert.equal(await (await get(router, '/missing')).text(), 'Not Found');
});

test('a failing provider fails the same way on every read, and perEnv accepts no environment', async () => {
  type App = { vars: { db: string } };
  let calls = 0;
  const router = new Router<App>()
    .use(
      provide<App>({
        db: () => {
          calls++;
          throw new Error('cannot connect');
        },
      }),
    )
    .get('/', (c) => {
      assert.throws(() => c.get('db'), /cannot connect/);
      assert.throws(() => c.get('db'), /cannot connect/);
      return c.text('ok');
    });
  assert.equal(await (await get(router as never, '/')).text(), 'ok');
  assert.equal(calls, 2);

  let builds = 0;
  const client = perEnv((env: { URL: string } | undefined) => ({ url: env?.URL, n: ++builds }));
  assert.equal(client(undefined), client(undefined));
  assert.equal(builds, 1);
});
