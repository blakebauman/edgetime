import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { type AddressInfo, connect } from 'node:net';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { secureHeaders } from '@edgetime/middleware';
import { Router } from '@edgetime/router';
import { createListener, serve } from '../src/index.ts';

test('serves a router over node:http with streaming bodies, cookies and env', async (t) => {
  type App = { env: { NAME: string }; ctx: { waitUntil(promise: Promise<unknown>): void } };
  const errors: unknown[] = [];
  const app = new Router<App>()
    .get('/hello', (c) => c.json({ name: c.env.NAME, url: c.req.url, agent: c.header('x-agent') }))
    .post('/echo', (c) => new Response(c.req.body, { status: 201 }))
    .get('/cookies', () => {
      const headers = new Headers();
      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2; Path=/');
      return new Response(null, { status: 204, headers });
    })
    .get('/later', (c) => {
      c.ctx.waitUntil(Promise.reject(new Error('background failed')));
      return c.text('ok');
    });
  const broken = () => {
    throw new Error('handler failed');
  };

  const server = await serve(
    (request, env, ctx) =>
      new URL(request.url).pathname === '/broken' ? broken() : app.fetch(request, env, ctx),
    { port: 0, hostname: '127.0.0.1', env: { NAME: 'node' }, onError: (e) => errors.push(e) },
  );
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const hello = await fetch(`${origin}/hello?x=1`, { headers: { 'x-agent': 'test' } });
  assert.deepEqual(await hello.json(), { name: 'node', url: `${origin}/hello?x=1`, agent: 'test' });

  const body = 'x'.repeat(200_000);
  const echo = await fetch(`${origin}/echo`, { method: 'POST', body });
  assert.equal(echo.status, 201);
  assert.equal(await echo.text(), body);

  const cookies = await fetch(`${origin}/cookies`);
  assert.equal(cookies.status, 204);
  assert.deepEqual(cookies.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/']);

  const head = await fetch(`${origin}/hello`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  assert.equal((await fetch(`${origin}/later`)).status, 200);
  const failed = await fetch(`${origin}/broken`);
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), 'Internal Server Error');
  assert.deepEqual(
    errors.map((e) => (e as Error).message),
    ['background failed', 'handler failed'],
  );
});

test('uses the configured origin behind a proxy', async (t) => {
  const server = await serve((request) => new Response(request.url), {
    port: 0,
    hostname: '127.0.0.1',
    env: undefined,
    origin: 'https://api.example.test',
  });
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/v1/items?page=2`);
  assert.equal(await response.text(), 'https://api.example.test/v1/items?page=2');
});

test('the request target cannot choose the host, and a malformed Host is refused', async (t) => {
  const server = await serve((request) => new Response(request.url), {
    port: 0,
    hostname: '127.0.0.1',
    env: undefined,
  });
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const raw = (target: string, host: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk;
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });

  const smuggled = await raw('//evil.example/x?y=1', 'good.example');
  assert.match(smuggled, /^HTTP\/1\.1 200/);
  assert.match(smuggled, /http:\/\/good\.example\/\/evil\.example\/x\?y=1/);

  const absolute = await raw('http://evil.example/admin', 'good.example');
  assert.match(absolute, /http:\/\/good\.example\/admin/);

  assert.match(await raw('/', 'evil.example/path@good.example'), /^HTTP\/1\.1 400/);
});

test('a proxied fetch response is sent with framing that matches its decoded body', async (t) => {
  const text = 'compressible '.repeat(200);
  const upstream = createServer((_request, response) => {
    const body = gzipSync(text);
    response.writeHead(200, {
      'content-type': 'text/plain',
      'content-encoding': 'gzip',
      'content-length': body.byteLength,
    });
    response.end(body);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;

  const proxy = await serve(() => fetch(upstreamUrl), {
    port: 0,
    hostname: '127.0.0.1',
    env: undefined,
  });
  t.after(() => proxy.close());
  const { port } = proxy.address() as AddressInfo;

  for (let i = 0; i < 2; i++) {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { 'accept-encoding': 'identity' },
    });
    assert.equal(response.headers.get('content-encoding'), null);
    // Never the upstream's compressed length: either chunked, or the decoded body's own length.
    const length = response.headers.get('content-length');
    assert.ok(length === null || Number(length) === Buffer.byteLength(text), String(length));
    assert.equal(await response.text(), text);
  }
});

test('a fetched response re-wrapped by middleware keeps correct framing', async (t) => {
  const text = 'compressible '.repeat(200);
  const upstream = createServer((_request, response) => {
    const body = gzipSync(text);
    response.writeHead(200, {
      'content-encoding': 'gzip',
      'content-length': body.byteLength,
      'keep-alive': 'timeout=5',
    });
    response.end(body);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;

  const app = new Router().use(secureHeaders()).get('/', () => fetch(upstreamUrl));
  const proxy = await serve(app.fetch, { port: 0, hostname: '127.0.0.1', env: undefined });
  t.after(() => proxy.close());
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/`;

  for (let i = 0; i < 2; i++) {
    const response = await fetch(url, { headers: { 'accept-encoding': 'identity' } });
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await response.text(), text);
  }
});

test('HTTP/2 uses :authority, drops connection headers and refuses rewritten hosts', async (t) => {
  const server = createHttp2Server(
    createListener(
      (request) =>
        new Response(request.url, {
          statusText: 'Fine',
          headers: { connection: 'keep-alive', 'keep-alive': 'timeout=5', 'x-kept': '1' },
        }),
      { env: undefined },
    ) as never,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const client = connectHttp2(`http://127.0.0.1:${port}`);
  t.after(() => client.close());

  const ask = (headers: Record<string, string>) =>
    new Promise<{ status: number; kept: unknown; body: string }>((resolve, reject) => {
      const stream = client.request({ ':path': '/echo', ...headers });
      let status = 0;
      let kept: unknown;
      let body = '';
      stream.on('response', (response) => {
        status = Number(response[':status']);
        kept = response['x-kept'];
      });
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        body += chunk;
      });
      stream.on('end', () => resolve({ status, kept, body }));
      stream.on('error', reject);
      stream.end();
    });

  const routed = await ask({ ':authority': 'good.example', host: 'evil.example' });
  assert.deepEqual(routed, { status: 200, kept: '1', body: 'http://good.example/echo' });
  assert.equal((await ask({ ':authority': '0x7f000001' })).status, 400);
  assert.equal((await ask({ ':authority': 'bad$host' })).status, 400);
});

test('a failed response sends a clean 500, and a departed client aborts the request', async (t) => {
  let aborted: Promise<boolean> | undefined;
  const server = await serve(
    async (request) => {
      if (new URL(request.url).pathname === '/slow') {
        aborted = new Promise((resolve) => {
          request.signal.addEventListener('abort', () => resolve(true), { once: true });
          setTimeout(() => resolve(false), 1_000);
        });
        await aborted;
        return new Response('late');
      }
      const used = new Response('x', {
        headers: { 'content-length': '1', 'set-cookie': 'a=1', 'cache-control': 'public' },
      });
      await used.text();
      return used;
    },
    { port: 0, hostname: '127.0.0.1', env: undefined },
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  const failed = await fetch(`http://127.0.0.1:${port}/used`);
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), 'Internal Server Error');
  assert.equal(failed.headers.get('set-cookie'), null);
  assert.equal(failed.headers.get('cache-control'), 'no-store');

  await new Promise<void>((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write('GET /slow HTTP/1.1\r\nHost: localhost\r\n\r\n');
      setTimeout(() => {
        socket.destroy();
        resolve();
      }, 100);
    });
  });
  assert.equal(await aborted, true);
});
