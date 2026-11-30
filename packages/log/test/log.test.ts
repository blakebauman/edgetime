import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, type LogRecord } from '../src/index.ts';

function capture(options: Parameters<typeof createLogger>[0] = {}) {
  const records: LogRecord[] = [];
  const logger = createLogger({ ...options, sink: (record) => records.push(record) });
  return { logger, records };
}

test('writes structured records at or above the level', () => {
  const { logger, records } = capture({ level: 'warn', base: { service: 'api' } });
  logger.info('ignored');
  logger.warn('careful', { attempt: 2 });
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record?.level, 'warn');
  assert.equal(record?.message, 'careful');
  assert.equal(record?.service, 'api');
  assert.equal(record?.attempt, 2);
  assert.match(String(record?.time), /^\d{4}-\d{2}-\d{2}T/);
});

test('child loggers add fields without touching the parent', () => {
  const { logger, records } = capture();
  logger.child({ requestId: 'r1' }).info('child');
  logger.info('parent');
  assert.equal(records[0]?.requestId, 'r1');
  assert.equal(records[1]?.requestId, undefined);
});

test('redacts sensitive fields at any depth and serializes errors', () => {
  const { logger, records } = capture();
  const cause = new Error('socket closed');
  logger.error('failed', {
    headers: { Authorization: 'Bearer abc', accept: '*/*' },
    token: 'abc',
    error: new Error('upstream failed', { cause }),
    big: 10n,
  });
  const record = records[0] as Record<string, unknown>;
  assert.deepEqual(record.headers, { Authorization: '[redacted]', accept: '*/*' });
  assert.equal(record.token, '[redacted]');
  assert.equal(record.big, '10');
  const error = record.error as { message: string; cause: { message: string } };
  assert.equal(error.message, 'upstream failed');
  assert.equal(error.cause.message, 'socket closed');
});

test('redaction matches by word, and a field that cannot be read does not throw', () => {
  const { logger, records } = capture();
  logger.info('auth', {
    accessToken: 'a',
    refresh_token: 'b',
    client_secret: 'c',
    'x-api-key': 'd',
    'Proxy-Authorization': 'e',
    jwt: 'f',
    tokens: 3,
    username: 'kept',
  });
  const record = records[0] as Record<string, unknown>;
  for (const name of ['accessToken', 'refresh_token', 'client_secret', 'x-api-key', 'jwt']) {
    assert.equal(record[name], '[redacted]', name);
  }
  assert.equal(record['Proxy-Authorization'], '[redacted]');
  assert.equal(record.username, 'kept');

  const hostile = {
    get boom(): string {
      throw new Error('getter failed');
    },
  };
  assert.doesNotThrow(() => logger.info('still logged', { hostile, userId: 'u1' }));
  assert.equal(records[1]?.message, 'still logged');
  // Only the unreadable value is lost, not the record.
  assert.deepEqual(records[1]?.hostile, { boom: '[unreadable]' });
  assert.equal(records[1]?.userId, 'u1');
});

test('reserved fields cannot be overwritten by caller fields', () => {
  const { logger, records } = capture();
  logger.info('real', { level: 'error', message: 'spoofed' });
  assert.equal(records[0]?.level, 'info');
  assert.equal(records[0]?.message, 'real');
});

test('the default sink writes one JSON line per record and survives unserializable data', (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (line: string) => void lines.push(line));
  const logger = createLogger({ base: { service: 'svc' } });
  logger.warn('careful', { n: 1 });
  const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(record.service, 'svc');
  assert.equal(record.level, 'warn');
  assert.equal(record.n, 1);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  logger.warn('loop', { circular });
  assert.equal(JSON.parse(lines[1] ?? '{}').message, 'loop');
});

test('records are bounded against cycles, size and unusual values', () => {
  const { logger, records } = capture();
  const node: Record<string, unknown> = { name: 'root' };
  for (let i = 0; i < 40; i++) node[`ref${i}`] = node;
  const shared = { ok: true };
  logger.info('graph', {
    node,
    twice: [shared, shared],
    when: new Date(Number.NaN),
    list: Array.from({ length: 150 }, (_, i) => i),
    text: 'x'.repeat(9000),
    headers: [
      ['Authorization', 'Bearer abc'],
      ['accept', '*/*'],
    ],
    map: new Map([['api key', 'k']]),
    set: new Set([1, 2]),
    url: new URL('https://example.test/a'),
    bytes: new Uint8Array(16),
    sessionId: 's',
    'api.key': 'k',
  });
  const record = records[0] as Record<string, unknown>;
  assert.ok(JSON.stringify(record).length < 20_000);
  assert.equal((record.node as Record<string, unknown>).ref0, '[circular]');
  assert.deepEqual(record.twice, [{ ok: true }, { ok: true }]);
  assert.equal(record.when, '[invalid date]');
  assert.equal((record.list as unknown[]).length, 101);
  assert.equal((record.list as unknown[])[100], '[50 more]');
  assert.ok((record.text as string).endsWith('[truncated]'));
  assert.deepEqual(record.headers, [
    ['Authorization', '[redacted]'],
    ['accept', '*/*'],
  ]);
  assert.deepEqual(record.map, { 'api key': '[redacted]' });
  assert.deepEqual(record.set, [1, 2]);
  assert.equal(record.url, 'https://example.test/a');
  assert.equal(record.bytes, '[16 bytes]');
  assert.equal(record.sessionId, '[redacted]');
  assert.equal(record['api.key'], '[redacted]');

  const wide: Record<string, unknown> = {};
  for (let i = 0; i < 5000; i++) wide[`k${i}`] = { i };
  logger.info('wide', { wide });
  assert.ok(JSON.stringify(records[1]).includes('[truncated]'));
});
