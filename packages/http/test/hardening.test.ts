import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorHandler, HttpError, parseCookies, serializeCookie } from '../src/index.ts';

test('a cookie value with a literal percent escape round-trips', () => {
  const header = serializeCookie('x', 'a%20b').split(';')[0]!;
  assert.deepEqual({ ...parseCookies(header) }, { x: 'a%20b' });
  assert.throws(() => serializeCookie('x', 'v', { maxAge: Number.NaN }), RangeError);
  assert.throws(() => serializeCookie('x', 'v', { expires: new Date('nope') }), RangeError);
});

test('an error the handler cannot fully render keeps its status', async () => {
  const handle = errorHandler();
  const bigint = handle(new HttpError(422, { extensions: { n: 10n } }), undefined);
  assert.equal(bigint.status, 422);
  assert.equal((await bigint.json()).status, 422);
  const header = handle(
    new HttpError(401, { headers: { 'www-authenticate': 'Bearer é–' } }),
    undefined,
  );
  assert.equal(header.status, 401);
});
