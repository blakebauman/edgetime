import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler } from '@edgetime/http';
import { Router } from '@edgetime/router';
import { randomToken, seal, timingSafeEqual, unseal } from '../src/index.ts';
import { createJwtVerifier, jwtAuth } from '../src/jwt.ts';
import { createSessionCodec } from '../src/session.ts';

const SECRET = 'k'.repeat(32);
const later = Math.floor(Date.now() / 1000) + 60;

test('missing values never compare equal', async () => {
  await assert.rejects(timingSafeEqual(undefined as never, undefined as never), TypeError);
  await assert.rejects(timingSafeEqual('', undefined as never), TypeError);
  assert.equal(await timingSafeEqual('', ''), false);
  assert.equal(await timingSafeEqual('a', 'a'), true);
  for (const bytes of [0, Number.NaN, 8, 1.5]) assert.throws(() => randomToken(bytes), RangeError);
});

test('seals need a key, an audience and real times', async () => {
  await assert.rejects(seal(undefined as never, 'aud', 1, later), TypeError);
  await assert.rejects(seal(SECRET, undefined as never, 1, later), TypeError);
  await assert.rejects(seal(SECRET, 'aud', 1, Number.NaN), RangeError);
  await assert.rejects(seal(SECRET, 'aud', 'x'.repeat(20_000), later), RangeError);
  const token = await seal(SECRET, 'aud', 1, later);
  await assert.rejects(unseal(token, 'aud', undefined as never, [SECRET]), TypeError);
  await assert.rejects(unseal(token, undefined as never, SECRET), TypeError);
  await assert.rejects(unseal(token, 'aud', SECRET, [], Number.NaN), RangeError);
});

test('a verifier or session codec that could never work is refused when built', () => {
  const base = { issuer: 'i', audience: 'a' };
  const keys = { secret: SECRET };
  const wrong: (() => unknown)[] = [
    () => createJwtVerifier({ ...base, keys: {} as never }),
    () => createJwtVerifier({ ...base, keys: { key: undefined as never } }),
    () => createJwtVerifier({ ...base, keys: { jwksUrl: 'http://idp.example/jwks' } }),
    () => createJwtVerifier({ ...base, keys: { jwksUrl: 'file:///etc/passwd' } }),
    () => createJwtVerifier({ ...base, keys, algorithms: [] }),
    () => createJwtVerifier({ ...base, keys, algorithms: 'HS256' as never }),
    () => createJwtVerifier({ ...base, keys, algorithms: ['hs256'] }),
    () => createJwtVerifier({ ...base, keys, algorithms: ['none'] }),
    () => createJwtVerifier({ ...base, keys, requiredClaims: 'sub' as never }),
    () => createJwtVerifier({ ...base, keys, typ: '' }),
    () => createJwtVerifier({ keys, issuer: ' ', audience: 'a' }),
    () => jwtAuth({} as never),
    () => createSessionCodec({ secret: SECRET, ttl: Number.NaN }),
    () => createSessionCodec({ secret: SECRET, ttl: '3600' as never }),
    () => createSessionCodec({ secret: undefined as never, ttl: 60 }),
    () => createSessionCodec({ secret: 5 as never, ttl: 60 }),
    () => createSessionCodec({ secret: SECRET, ttl: 60, cookie: { domain: 'example.com' } }),
    () => createSessionCodec({ secret: SECRET, ttl: 60, name: 'bad name' }),
  ];
  for (const [index, make] of wrong.entries()) assert.throws(make, Error, `case ${index}`);
  createJwtVerifier({ ...base, keys: { jwksUrl: 'http://localhost:8787/jwks' } });
});

test('a custom token reader that returns nothing is a missing token', async () => {
  const verifier = createJwtVerifier({ keys: { secret: SECRET }, issuer: 'i', audience: 'a' });
  const app = new Router()
    .use(jwtAuth({ verifier: () => verifier, token: (() => null) as never }))
    .get('/', (c) => c.text('ok'))
    .onError(errorHandler());
  assert.equal((await app.fetch(new Request('http://x/'))).status, 401);
});
