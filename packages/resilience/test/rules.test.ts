import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backoff, firstAvailable, retry, writeAll } from '../src/index.ts';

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

test('backoff always returns a usable delay', () => {
  assert.equal(backoff(Number.NaN), 30);
  assert.equal(backoff(undefined as never), 30);
  assert.equal(backoff(1.5), 30);
  assert.equal(backoff(5000), 900);
  assert.throws(() => backoff(1, { base: 0 }), RangeError);
  assert.throws(() => backoff(1, { base: -30 }), RangeError);
});

test('retry checks its options, and an async predicate does not mean yes', async () => {
  await assert.rejects(
    retry(async () => 1, { retryable: 'nope' as never }),
    TypeError,
  );
  await assert.rejects(
    retry(async () => 1, { attempts: Number.POSITIVE_INFINITY }),
    RangeError,
  );
  let calls = 0;
  await noUnhandled(() =>
    assert.rejects(
      retry(
        async () => {
          calls++;
          throw new Error('original');
        },
        { retryable: rejects as never, sleep: async () => {} },
      ),
      /original/,
    ),
  );
  assert.equal(calls, 1);
});

test('async reporters and a failing waitUntil do not change the outcome', async () => {
  await noUnhandled(async () => {
    const value = await firstAvailable(
      [
        async () => {
          throw new Error('down');
        },
        async () => 'replica',
      ],
      { onError: rejects as never },
    );
    assert.equal(value, 'replica');
    const done: string[] = [];
    const failures = await writeAll(
      [
        async () => void done.push('primary'),
        async () => {
          throw new Error('replica down');
        },
      ],
      {
        onError: rejects as never,
        waitUntil: () => {
          throw new TypeError('Illegal invocation');
        },
      },
    );
    assert.deepEqual([done, failures], [['primary'], 1]);
  });
});

test('a timer that fails does not replace the failure being retried', async () => {
  await assert.rejects(
    retry(
      async () => {
        throw new Error('original');
      },
      {
        sleep: async () => {
          throw new Error('sleep broke');
        },
      },
    ),
    /original/,
  );
});
