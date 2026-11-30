import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backoff, firstAvailable, mapLimit, retry, writeAll } from '../src/index.ts';

test('backoff doubles from the base and stops at the cap', () => {
  assert.deepEqual(
    [1, 2, 3, 6, 20].map((n) => backoff(n)),
    [30, 60, 120, 900, 900],
  );
  assert.equal(backoff(3, { base: 1, max: 10 }), 4);
});

test('mapLimit keeps order and bounds concurrency', async () => {
  let active = 0;
  let peak = 0;
  const results = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
    return n * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapLimit([], 3, async () => 1), []);
});

test('firstAvailable falls through misses and failures, and never reports an outage as a miss', async () => {
  const errors: number[] = [];
  const onError = (_error: unknown, index: number) => void errors.push(index);
  const down = () => Promise.reject(new Error('primary down'));

  assert.equal(await firstAvailable([down, false, async () => 'replica'], { onError }), 'replica');
  assert.deepEqual(errors, [0]);
  assert.equal(await firstAvailable([async () => null, async () => 0]), 0);
  await assert.rejects(firstAvailable([down, async () => undefined]), /primary down/);
  assert.equal(await firstAvailable([async () => null, async () => undefined]), undefined);
  await assert.rejects(firstAvailable([down, undefined]), /primary down/);
  assert.equal(await firstAvailable([]), undefined);
});

test('writeAll requires the primary and tolerates replica failures', async () => {
  const calls: string[] = [];
  const ok = (name: string) => async () => void calls.push(name);
  const errors: number[] = [];
  const onError = (_error: unknown, index: number) => void errors.push(index);
  const broken = () => Promise.reject(new Error('replica down'));

  assert.equal(await writeAll([ok('primary'), false, broken, ok('second')], { onError }), 1);
  assert.deepEqual(calls, ['primary', 'second']);
  assert.deepEqual(errors, [2]);

  calls.length = 0;
  await assert.rejects(
    writeAll([() => Promise.reject(new Error('primary down')), ok('replica')]),
    /primary down/,
  );
  assert.deepEqual(calls, []);

  const pending: Promise<unknown>[] = [];
  const deferred = await writeAll([ok('primary'), broken], {
    onError,
    waitUntil: (p) => void pending.push(p),
  });
  assert.equal(deferred, 0);
  await Promise.all(pending);
  assert.deepEqual(errors, [2, 1]);
  await assert.rejects(writeAll([false]), TypeError);
});

test('retry repeats until success, honours retryable and gives up after the last attempt', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const delay = (n: number) => n * 10;
  let calls = 0;
  const flaky = async (attempt: number) => {
    calls++;
    if (attempt < 3) throw new Error(`fail ${attempt}`);
    return 'done';
  };

  assert.equal(await retry(flaky, { delay, sleep }), 'done');
  assert.deepEqual(waits, [10, 20]);

  calls = 0;
  await assert.rejects(retry(flaky, { attempts: 2, delay, sleep }), /fail 2/);
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(retry(flaky, { retryable: () => false, sleep }), /fail 1/);
  assert.equal(calls, 1);

  const controller = new AbortController();
  const waiting = retry(() => Promise.reject(new Error('down')), {
    delay: () => 60_000,
    signal: controller.signal,
  });
  controller.abort(new Error('cancelled'));
  await assert.rejects(waiting, /cancelled/);
});

test('invalid limits are refused and a failure stops further work', async () => {
  await assert.rejects(
    mapLimit([1], Number.NaN, async (n) => n),
    RangeError,
  );
  await assert.rejects(
    mapLimit([1], 0, async (n) => n),
    RangeError,
  );
  await assert.rejects(
    retry(async () => 1, { attempts: Number.NaN }),
    RangeError,
  );

  const started: number[] = [];
  await assert.rejects(
    mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 1 : 10));
      if (n === 1) throw new Error('first failed');
    }),
    /first failed/,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(started.length <= 3, `started ${started.length} items`);
});

test('retry notices an abort that happened during the operation', async () => {
  const controller = new AbortController();
  const began = Date.now();
  await assert.rejects(
    retry(
      async () => {
        controller.abort(new Error('cancelled'));
        throw new Error('down');
      },
      { delay: () => 5_000, signal: controller.signal },
    ),
    /cancelled/,
  );
  assert.ok(Date.now() - began < 1_000);
});

test('retry waits on a real timer by default', async () => {
  let calls = 0;
  const result = await retry(
    async () => {
      if (++calls < 2) throw new Error('once');
      return calls;
    },
    { delay: () => 5 },
  );
  assert.equal(result, 2);
  assert.equal(await retry(async () => 'first try'), 'first try');
});

test('failing reporters and invalid delays do not change the outcome', async () => {
  const value = await firstAvailable(
    [() => Promise.reject(new Error('primary down')), async () => 'replica'],
    {
      onError: () => {
        throw new Error('logger down');
      },
    },
  );
  assert.equal(value, 'replica');

  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  let calls = 0;
  const twice = async () => {
    if (++calls % 2 === 1) throw new Error('once');
    return 'ok';
  };
  assert.equal(await retry(twice, { delay: () => Number.NaN, sleep }), 'ok');
  assert.equal(await retry(twice, { delay: () => -5, sleep }), 'ok');
  assert.equal(await retry(twice, { delay: () => Number.POSITIVE_INFINITY, sleep }), 'ok');
  assert.deepEqual(waits, [0, 0, 0]);
  await retry(twice, {
    delay: () => {
      throw new Error('bad delay');
    },
    sleep,
  });
  assert.ok(Number.isFinite(waits[3]) && (waits[3] ?? -1) >= 0);
});
