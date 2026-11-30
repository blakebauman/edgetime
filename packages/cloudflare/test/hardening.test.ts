import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cached, type ResponseCache, verifyTurnstile } from '../src/index.ts';

test('cached returns the same shape on a miss as on a hit', async () => {
  const store = new Map<string, Response>();
  const cache: ResponseCache = {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, response) => void store.set(key, response),
  };
  const load = async () => ({ at: new Date(0), n: 1 });
  const miss = await cached({ cache, key: 'k', ttl: 60 }, load);
  const hit = await cached({ cache, key: 'k', ttl: 60 }, load);
  assert.deepEqual(miss, hit);
  assert.equal(typeof (miss as unknown as { at: unknown }).at, 'string');
  for (const ttl of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
    await assert.rejects(cached({ cache, key: 'k', ttl }, load), RangeError);
  }
});

test('a success claimed by a failed Siteverify response is not believed', async () => {
  const result = await verifyTurnstile({
    secret: 's',
    token: 't',
    fetch: async () => Response.json({ success: true }, { status: 500 }),
  });
  assert.deepEqual([result.success, !result.success && result.reason], [false, 'unavailable']);
});
