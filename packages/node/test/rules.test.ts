import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { serve } from '../src/index.ts';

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

test('an async reporter that rejects does not bring the server down', async (t) => {
  const server = await serve(
    (_request, _env, ctx) => {
      ctx.waitUntil(Promise.reject(new Error('background')));
      throw new Error('handler failed');
    },
    { port: 0, hostname: '127.0.0.1', env: undefined, onError: rejects as never },
  );
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  await noUnhandled(async () => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 500);
  });
});
