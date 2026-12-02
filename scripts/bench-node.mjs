// Measures requests per second through the Node adapter over real HTTP/1.1 connections, using
// only Node's own `fetch` as the client. Run with `pnpm bench:node`. The client shares the
// process, so compare numbers between changes on one machine rather than reading them as limits.
import { serve } from '../packages/node/src/index.ts';
import { Router } from '../packages/router/src/index.ts';

const payload = 'x'.repeat(16 * 1024);
const app = new Router()
  .get('/small', (c) => c.text('ok'))
  .get('/large', (c) => c.text(payload))
  .post('/echo', async (c) => new Response(await c.req.arrayBuffer()));

const server = await serve(app.fetch, { env: {}, port: 0, hostname: '127.0.0.1' });
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

const CONCURRENCY = 32;
const DURATION_MS = 3000;

async function run(name, init, path) {
  let done = 0;
  const until = performance.now() + DURATION_MS;
  const worker = async () => {
    while (performance.now() < until) {
      const response = await fetch(base + path, init());
      await response.arrayBuffer();
      done++;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const perSecond = Math.round((done / DURATION_MS) * 1000).toLocaleString('en-US');
  console.log(`${name.padEnd(34)} ${perSecond.padStart(9)} req/s`);
}

// Warm up the connection pool and the JIT.
await run('warm-up', () => ({}), '/small');
await run('GET /small (2 bytes)', () => ({}), '/small');
await run('GET /large (16 KiB)', () => ({}), '/large');
await run('POST /echo (16 KiB)', () => ({ method: 'POST', body: payload }), '/echo');
server.close();
server.closeAllConnections();
