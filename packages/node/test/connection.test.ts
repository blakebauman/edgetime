import assert from 'node:assert/strict';
import { Agent, request as httpRequest } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { test } from 'node:test';
import { createListener, serve } from '../src/index.ts';

function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      received += chunk;
    });
    socket.on('close', () => resolve(received));
    socket.on('error', reject);
    setTimeout(() => socket.destroy(), 500);
  });
}

test('a request body the handler never read does not block the next request', async (t) => {
  const server = await serve(
    (request) => new Response(request.method, { status: request.method === 'POST' ? 413 : 200 }),
    { port: 0, hostname: '127.0.0.1', env: undefined },
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());

  const send = (method: string, body?: string) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest({ port, host: '127.0.0.1', method, path: '/', agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('timed out')));
      req.end(body);
    });

  assert.equal(await send('POST', 'x'.repeat(300_000)), 413);
  assert.equal(await send('GET'), 200);
});

test('a body longer than its Content-Length is not written past that length', async (t) => {
  const errors: unknown[] = [];
  const server = await serve(
    () => new Response('AAAsmuggled', { headers: { 'content-length': '3' } }),
    { port: 0, hostname: '127.0.0.1', env: undefined, onError: (e) => errors.push(e) },
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const received = await raw(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  assert.ok(!received.includes('smuggled'), received);
  assert.equal(errors.length, 1);
});

test('HEAD releases the body, and odd requests get the right refusal', async (t) => {
  let cancelled = false;
  const server = await serve(
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('x'));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
    { port: 0, hostname: '127.0.0.1', env: undefined },
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  const head = await raw(port, 'HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  assert.match(head, /^HTTP\/1\.1 200 /);
  assert.equal(cancelled, true);

  const twoHosts = await raw(port, 'HEAD / HTTP/1.1\r\nHost: a.example\r\nHost: b.example\r\n\r\n');
  assert.match(twoHosts, /^HTTP\/1\.1 400 /);
  const underscore = await raw(
    port,
    'HEAD / HTTP/1.1\r\nHost: my_service:3000\r\nConnection: close\r\n\r\n',
  );
  assert.match(underscore, /^HTTP\/1\.1 200 /);
  const trace = await raw(port, 'TRACE / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  assert.match(trace, /^HTTP\/1\.1 405 /);
});

test('a configured origin must be a bare http(s) origin', () => {
  const handler = () => new Response('ok');
  for (const origin of ['api.example.com', 'https://api.example.com/base', 'ftp://x.example']) {
    assert.throws(() => createListener(handler, { env: undefined, origin }), TypeError);
  }
  createListener(handler, { env: undefined, origin: 'https://api.example.com/' });
});

test('a very large unread body closes the connection after the response', async (t) => {
  const server = await serve(() => new Response('no', { status: 413 }), {
    port: 0,
    hostname: '127.0.0.1',
    env: undefined,
  });
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const outcome = await new Promise<{ head: string; closed: boolean }>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let head = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      head += chunk;
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve({ head, closed: true }));
    setTimeout(() => {
      socket.destroy();
      resolve({ head, closed: false });
    }, 3000);
    socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8000000\r\n\r\n');
    const block = Buffer.alloc(64 * 1024, 120);
    const pump = (sent: number): void => {
      if (sent >= 8_000_000 || socket.destroyed) return;
      socket.write(block, () => pump(sent + block.length));
    };
    pump(0);
  });
  assert.match(outcome.head, /^HTTP\/1\.1 413 /);
  assert.equal(outcome.closed, true);
});

test('a streamed body is sent as it is produced, and a single chunk with its length', async (t) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = await serve(
    (request) => {
      if (new URL(request.url).pathname === '/once') return new Response('whole body');
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('event: first\n\n'));
            await gate;
            controller.enqueue(new TextEncoder().encode('event: second\n\n'));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
    { env: {}, port: 0, hostname: '127.0.0.1' },
  );
  t.after(() => server.shutdown({ timeout: 1000 }));
  const { port } = server.address() as AddressInfo;

  const once = await fetch(`http://127.0.0.1:${port}/once`);
  assert.equal(once.headers.get('content-length'), '10');
  assert.equal(await once.text(), 'whole body');

  // The first event arrives while the stream is still open; it is not held for the next one.
  const events = await fetch(`http://127.0.0.1:${port}/events`);
  const reader = events.body!.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'event: first\n\n');
  release();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += new TextDecoder().decode(value);
  }
  assert.equal(rest, 'event: second\n\n');
});
