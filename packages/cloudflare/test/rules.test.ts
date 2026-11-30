import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cached, type ResponseCache, verifyTurnstile } from '../src/index.ts';

test('cached needs a real key and keeps its value when waitUntil fails', async () => {
  const store = new Map<string, Response>();
  const cache: ResponseCache = {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, response) => void store.set(key, response),
  };
  for (const key of [undefined, '', {}]) {
    await assert.rejects(
      cached({ cache, key: key as never, ttl: 60 }, async () => 1),
      TypeError,
    );
  }
  await assert.rejects(
    cached({ cache, key: 'k', ttl: 0.5 }, async () => 1),
    RangeError,
  );
  const value = await cached(
    {
      cache,
      key: 'k',
      ttl: 60,
      waitUntil: () => {
        throw new TypeError('Illegal invocation');
      },
    },
    async () => ({ n: 1 }),
  );
  assert.deepEqual(value, { n: 1 });
  assert.equal(store.size, 1);
});

test('Turnstile compares host names without regard to case and survives a bad timeout', async () => {
  const result = await verifyTurnstile({
    secret: 's',
    token: 't',
    hostname: 'App.Example.com',
    timeout: Number.NaN,
    fetch: async () => Response.json({ success: true, hostname: 'app.example.com' }),
  });
  assert.equal(result.success, true);
});
