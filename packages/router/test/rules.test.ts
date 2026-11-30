import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compose, type Extension, provide, Router } from '../src/index.ts';

const ok = () => new Response('ok');

test('anything that is not a function is refused where a handler belongs', () => {
  const guard = (() => new Response(null, { status: 403 })) as never;
  assert.throws(() => compose(guard, false as never, guard), TypeError);
  assert.throws(() => new Router().use(undefined as never), TypeError);
  assert.throws(() => new Router().get('/x', undefined as never, ok), TypeError);
  assert.throws(() => new Router().get('/x', 'nope' as never), TypeError);
  assert.throws(() => provide({ db: 'x' } as never), TypeError);
  for (const method of ['G\nX', '', 'GET ', 'get,post']) {
    assert.throws(() => new Router().on(method, '/x', ok), TypeError, method);
  }
});

test('compose refuses a second next() like the router does', async () => {
  let runs = 0;
  const twice = compose(
    async (_c, next) => {
      await next();
      return next();
    },
    (_c, next) => {
      runs++;
      return next();
    },
  );
  const response = await new Router().get('/x', twice, ok).fetch(new Request('http://x/x'));
  assert.equal(response.status, 500);
  assert.equal(runs, 1);
});

test('fetch always resolves to a Response', async () => {
  const hostile = {
    get status(): number {
      throw new Error('getter');
    },
  };
  const app = new Router().get('/text', (() => 'hi') as never).get('/hostile', () => {
    throw hostile;
  });
  for (const method of ['GET', 'HEAD']) {
    const response = await app.fetch(new Request('http://x/text', { method }));
    assert.equal(response.status, 500);
  }
  assert.equal((await app.fetch(new Request('http://x/hostile'))).status, 500);
  const silent = new Router().get('/x', ok).onError((() => undefined) as never);
  assert.equal((await silent.fetch(new Request('http://x/none'))).status, 404);
});

test('an extension or mount that fails leaves the router as it was', async () => {
  const app = new Router().get('/home', ok).onError(() => new Response('app', { status: 500 }));
  const failing: Extension = (router) => {
    router.use((_c, next) => next().then(() => new Response('wrapped')));
    router.get('/billing', ok);
    router.onError(() => new Response('ext'));
    throw new Error('half way');
  };
  assert.throws(() => app.extend(failing), /half way/);
  assert.equal(await (await app.fetch(new Request('http://x/home'))).text(), 'ok');
  assert.equal((await app.fetch(new Request('http://x/billing'))).status, 500);
  assert.equal(await (await app.fetch(new Request('http://x/billing'))).text(), 'app');

  const child = new Router().get('/a', ok).get('/home', ok);
  assert.throws(() => app.mount('/', child), /Duplicate/);
  assert.equal(await (await app.fetch(new Request('http://x/a'))).text(), 'app');
  assert.throws(() => app.mount('/x', app), TypeError);

  // An expression-bodied extension returns the router, which is fine.
  app.extend((router) => router.get('/late', ok));
  assert.equal((await app.fetch(new Request('http://x/late'))).status, 200);
});

test('a refused async extension cannot register after its first await', async () => {
  const app = new Router().get('/home', ok);
  const late = (async (router: Router) => {
    router.get('/early', ok);
    await Promise.resolve();
    router.get('/late', ok);
  }) as never;
  assert.throws(() => app.extend(late), /synchronously/);
  assert.throws(() => app.get('/meanwhile', ok), /refused/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (const path of ['/early', '/late', '/meanwhile']) {
    assert.equal((await app.fetch(new Request(`http://x${path}`))).status, 404, path);
  }
  app.get('/after', ok);
  assert.equal((await app.fetch(new Request('http://x/after'))).status, 200);
});

test('an extension is checked against what the application provides', () => {
  type App = { env: { NAME: string }; vars: { requestId: string; user: string } };
  const narrow: Extension<{ vars: { requestId: string } }> = () => {};
  const needsEnv: Extension<{ env: { NAME: string } }> = () => {};
  const wider: Extension<{ env: { STRIPE: string }; vars: { tenant: string } }> = () => {};
  const app = new Router<App>();
  app.extend(narrow).extend(needsEnv);
  app.extend((router) => router.get('/inline', (c) => c.text(c.env.NAME + c.get('user'))));
  // @ts-expect-error the application has neither `env.STRIPE` nor the `tenant` var.
  app.extend(wider);
  // @ts-expect-error an application with no declared vars cannot satisfy it either.
  new Router().extend(narrow);
});
