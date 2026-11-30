import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flag, required } from '../src/index.ts';

test('flag accepts only true and false', () => {
  assert.equal(flag('true'), true);
  assert.equal(flag('false', true), false);
  assert.equal(flag(undefined), false);
  assert.equal(flag(undefined, true), true);
  assert.throws(() => flag('yes'), /"true" or "false"/);
  assert.equal(required({ NAME: 'x' }, 'NAME'), 'x');
  assert.throws(() => required({}, 'NAME'), /NAME is not configured/);
});
