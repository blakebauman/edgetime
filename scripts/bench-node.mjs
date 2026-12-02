// Measures the Node adapter over real HTTP/1.1 connections, using only Node's own `fetch` as the
// client. The server runs on a worker thread, so the client does not share its event loop. Two
// numbers per case: requests per second, which the client usually limits, and the server's CPU
// time per request, which is what a change to the adapter moves. Run with `pnpm bench:node`;
// compare numbers between changes on one machine rather than reading them as limits.
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

const payload = 'x'.repeat(16 * 1024);

if (!isMainThread) {
  const { serve } = await import('../packages/node/src/index.ts');
  const { Router } = await import('../packages/router/src/index.ts');
  const app = new Router()
    .get('/small', (c) => c.text('ok'))
    .get('/large', (c) => c.text(payload))
    .get(
      '/stream',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < 16; i++) controller.enqueue(new Uint8Array(1024));
              controller.close();
            },
          }),
        ),
    )
    .post('/echo', async (c) => new Response(await c.req.arrayBuffer()));
  let served = 0;
  const counted = (request, env, ctx) => {
    served++;
    return app.fetch(request, env, ctx);
  };
  const server = await serve(counted, { env: {}, port: 0, hostname: '127.0.0.1' });
  parentPort.postMessage(server.address().port);
  let started = process.threadCpuUsage();
  parentPort.on('message', (message) => {
    if (message === 'start') {
      served = 0;
      started = process.threadCpuUsage();
      parentPort.postMessage('started');
    } else if (message === 'measure') {
      const used = process.threadCpuUsage(started);
      parentPort.postMessage((used.user + used.system) / Math.max(served, 1));
    } else {
      server.shutdown().then(() => process.exit(0));
    }
  });
} else {
  const worker = new Worker(new URL(import.meta.url));
  const reply = () => new Promise((resolve) => worker.once('message', resolve));
  const port = await reply();
  const base = `http://127.0.0.1:${port}`;
  // Enough connections to keep the server busy; with fewer, the numbers measure round trips.
  const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 128);
  const DURATION_MS = 3000;

  async function run(name, path, init = () => ({})) {
    worker.postMessage('start');
    await reply();
    let done = 0;
    const until = performance.now() + DURATION_MS;
    const client = async () => {
      while (performance.now() < until) {
        const response = await fetch(base + path, init());
        await response.arrayBuffer();
        done++;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, client));
    worker.postMessage('measure');
    const cpu = await reply();
    const perSecond = Math.round((done / DURATION_MS) * 1000).toLocaleString('en-US');
    console.log(
      `${name.padEnd(30)} ${perSecond.padStart(9)} req/s  ${cpu.toFixed(1).padStart(6)} µs CPU/req`,
    );
  }

  await run('warm-up', '/small');
  await run('GET /small (2 bytes)', '/small');
  await run('GET /large (16 KiB)', '/large');
  await run('GET /stream (16 x 1 KiB)', '/stream');
  await run('POST /echo (16 KiB)', '/echo', () => ({ method: 'POST', body: payload }));
  worker.postMessage('stop');
}
