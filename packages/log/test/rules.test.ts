import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, type LogRecord } from '../src/index.ts';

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

test('a logging call survives hostile messages and an async sink that rejects', async () => {
  const records: LogRecord[] = [];
  const log = createLogger({ sink: (record) => records.push(record) });
  log.info(Object.create(null) as never);
  assert.equal(records[0]!.message, '[unreadable]');
  assert.throws(() => createLogger({ sink: 'x' as never }), TypeError);
  await noUnhandled(() => createLogger({ sink: rejects as never }).info('x'));
});

test('long names, big integers and huge collections stay within the record bound', () => {
  const records: LogRecord[] = [];
  const log = createLogger({ sink: (record) => records.push(record) });
  const map = new Map<string, number>();
  for (let i = 0; i < 500_000; i++) map.set(`k${i}`, i);
  const started = performance.now();
  log.info('x', {
    ['k'.repeat(1_000_000)]: 1,
    big: 10n ** 100_000n,
    map,
    set: new Set(map.keys()),
    grid: Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => [1, 2, 3])),
  });
  assert.ok(performance.now() - started < 500);
  assert.ok(JSON.stringify(records[0]).length < 100_000, String(JSON.stringify(records[0]).length));
  assert.equal((records[0]!.map as Record<string, unknown>)['[truncated]'], '499800 more');
});
