import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstAvailable, retry, TimeoutError, withTimeout, writeAll } from '../src/index.ts';

test('a retryable predicate that throws does not replace the original failure', async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      async () => {
        calls++;
        throw new Error('original');
      },
      {
        retryable: () => {
          throw new Error('from retryable');
        },
        sleep: async () => {},
      },
    ),
    /original/,
  );
  assert.equal(calls, 1);
});

const never = (signal?: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('stopped by the signal')));
  });

test('withTimeout settles a call that hangs and aborts its signal', async () => {
  let seen: AbortSignal | undefined;
  await assert.rejects(
    withTimeout((signal) => {
      seen = signal;
      return never();
    }, 10),
    (error: TimeoutError) => error instanceof TimeoutError && error.timeout === 10,
  );
  assert.ok(seen?.aborted);
  assert.equal(await withTimeout(async () => 'fast', 1000), 'fast');
  await assert.rejects(
    withTimeout(() => Promise.reject(new Error('own')), 1000),
    /own/,
  );
  const outer = new AbortController();
  const pending = withTimeout(() => never(), 1000, { signal: outer.signal });
  outer.abort(new Error('caller gave up'));
  await assert.rejects(pending, /caller gave up/);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 86_400_001]) {
    assert.throws(() => withTimeout(async () => 1, bad), RangeError);
  }
});

test('retry, firstAvailable and writeAll bound each step with a timeout', async () => {
  const attempts: number[] = [];
  const value = await retry(
    async (attempt, signal) => {
      attempts.push(attempt);
      return attempt < 2 ? never(signal) : 'second';
    },
    { timeout: 10, sleep: async () => {} },
  );
  assert.equal(value, 'second');
  assert.deepEqual(attempts, [1, 2]);
  await assert.rejects(
    retry(() => never(), { attempts: 1, timeout: 5 }),
    TimeoutError,
  );
  await assert.rejects(
    retry(async () => 1, { timeout: 0 }),
    RangeError,
  );

  assert.equal(await firstAvailable([never, async () => 'replica'], { timeout: 10 }), 'replica');
  await assert.rejects(firstAvailable([never], { timeout: 10 }), TimeoutError);

  const failures: unknown[] = [];
  const failed = await writeAll([async () => {}, never], {
    timeout: 10,
    onError: (error) => void failures.push(error),
  });
  assert.equal(failed, 1);
  assert.ok(failures[0] instanceof TimeoutError);
  await assert.rejects(writeAll([never], { timeout: 10 }), TimeoutError);
});
