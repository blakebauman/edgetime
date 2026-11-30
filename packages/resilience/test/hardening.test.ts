import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retry } from '../src/index.ts';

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
