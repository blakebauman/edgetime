import assert from 'node:assert/strict';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { type AddressInfo, connect } from 'node:net';
import { test } from 'node:test';
import { createListener, serve } from '../src/index.ts';

async function http2(
  t: { after(fn: () => void): void },
  handler: Parameters<typeof createListener>[0],
) {
  const errors: unknown[] = [];
  const server = createHttp2Server(
    createListener(handler, { env: undefined, onError: (e) => errors.push(e) }) as never,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = connectHttp2(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  t.after(() => {
    client.destroy();
    server.close();
  });
  return { client, errors };
}

test('HTTP/2: a response to a large unread upload completes and frees the stream', async (t) => {
  let released = false;
  const listener = createListener(() => new Response('ignored', { status: 401 }), {
    env: undefined,
  });
  const server = createHttp2Server(((
    incoming: never,
    outgoing: { once(event: string, listener: () => void): void },
  ) => {
    outgoing.once('close', () => {
      released = true;
    });
    (listener as unknown as (request: unknown, response: unknown) => void)(incoming, outgoing);
  }) as never);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = connectHttp2(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  t.after(() => {
    client.destroy();
    server.close();
  });

  const outcome = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const stream = client.request({ ':method': 'POST', ':path': '/' });
    let status = 0;
    let body = '';
    stream.on('response', (headers) => {
      status = Number(headers[':status']);
    });
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      body += chunk;
    });
    stream.on('error', () => {});
    stream.on('end', () => resolve({ status, body }));
    setTimeout(() => reject(new Error('the response never completed')), 3000).unref();
    const block = Buffer.alloc(64 * 1024, 120);
    const pump = (sent: number): void => {
      if (sent >= 2_000_000 || stream.destroyed || stream.closed) return;
      stream.write(block, () => pump(sent + block.length));
    };
    pump(0);
  });
  assert.deepEqual(outcome, { status: 401, body: 'ignored' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The server's side of the stream is gone although the client never finished its upload.
  assert.equal(released, true);
});

test('HTTP/2: a client reset aborts the request, and Host cannot contradict :authority', async (t) => {
  let aborted: Promise<boolean> | undefined;
  const { client, errors } = await http2(t, async (request) => {
    if (new URL(request.url).pathname === '/slow') {
      aborted = new Promise((resolve) => {
        request.signal.addEventListener('abort', () => resolve(true), { once: true });
        setTimeout(() => resolve(false), 1000).unref();
      });
      await aborted;
    }
    return Response.json({ url: request.url, host: request.headers.get('host') });
  });

  const slow = client.request({ ':path': '/slow' });
  slow.on('error', () => {});
  slow.end();
  await new Promise((resolve) => setTimeout(resolve, 60));
  slow.close(8);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(await aborted, true);
  assert.deepEqual(errors, []);

  const info = await new Promise<string>((resolve, reject) => {
    const stream = client.request({
      ':path': '/info',
      ':authority': 'real.example',
      host: 'evil.example',
    });
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      body += chunk;
    });
    stream.on('end', () => resolve(body));
    stream.on('error', reject);
    stream.end();
  });
  assert.deepEqual(JSON.parse(info), { url: 'http://real.example/info', host: null });
});

test('a Content-Length with no body is refused, except where none is expected', async (t) => {
  const server = await serve(
    (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/304')
        return new Response(null, { status: 304, headers: { 'content-length': '5' } });
      return new Response(null, {
        headers: { 'content-length': pathname === '/zero' ? '0' : '5' },
      });
    },
    { port: 0, hostname: '127.0.0.1', env: undefined },
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const status = (method: string, path: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () =>
        socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`),
      );
      let received = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        received += chunk;
      });
      socket.on('close', () => resolve(received.slice(9, 12)));
      socket.on('error', reject);
    });
  assert.equal(await status('GET', '/five'), '500');
  assert.equal(await status('GET', '/zero'), '200');
  assert.equal(await status('HEAD', '/five'), '200');
  assert.equal(await status('GET', '/304'), '304');
});
