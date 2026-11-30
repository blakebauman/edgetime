import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SignJWT } from 'jose';
import { app } from '../../api/src/app.ts';
import { dependencies } from '../src/adapters.ts';

const vars = {
  JWT_ISSUER: 'https://issuer.example.test',
  JWT_AUDIENCE: 'example-api',
  JWT_SECRET: 'test-only-secret-test-only-secret-0123',
  REPLICA_ENABLED: 'true',
  STRICT_LIMIT_ENABLED: 'true',
};

function token(scope: string): Promise<string> {
  return new SignJWT({ sub: 'u1', scope })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(vars.JWT_ISSUER)
    .setAudience(vars.JWT_AUDIENCE)
    .setExpirationTime('2m')
    .sign(new TextEncoder().encode(vars.JWT_SECRET));
}

test('the example routes run on Node with in-process adapters', async () => {
  const env = dependencies(vars);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) };
  const send = (path: string, init: RequestInit = {}) =>
    app.fetch(new Request(`https://api.example.test${path}`, init), env, ctx);

  assert.deepEqual(await (await send('/health')).json(), { status: 'ok' });
  assert.equal((await send('/v1/me')).status, 401);

  const authorization = `Bearer ${await token('files:write reports:write')}`;
  const put = await send('/v1/files/notes.txt', {
    method: 'PUT',
    headers: { authorization },
    body: 'hello',
  });
  assert.equal(put.status, 204);
  await Promise.all(pending);

  // Reads fall back to the replica when the first store has lost the file.
  env.files = { get: async () => null, put: async () => {} };
  const read = await send('/v1/files/notes.txt', { headers: { authorization } });
  assert.equal(await read.text(), 'hello');

  // With the first store down and nothing in the replica, the answer is "unavailable".
  env.files = { get: () => Promise.reject(new Error('store down')), put: async () => {} };
  assert.equal((await send('/v1/files/other.txt', { headers: { authorization } })).status, 503);

  const report = () =>
    send('/v1/reports', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Quarterly' }),
    });
  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await report()).status);
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
});

test('configuration errors name the missing variable', () => {
  assert.throws(() => dependencies({}), /JWT_ISSUER is not configured/);
  assert.throws(() => dependencies({ ...vars, REPLICA_ENABLED: 'yes' }), /"true" or "false"/);
});
