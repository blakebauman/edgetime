import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCanonicalCompact } from '../src/encoding.ts';
import { base64urlDecode, base64urlEncode } from '../src/index.ts';

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/=.';
const RUNS = 5000;

test('base64url round-trips bytes and accepts exactly one spelling of each', () => {
  const next = random(6);
  for (let run = 0; run < RUNS; run++) {
    const bytes = new Uint8Array(Math.floor(next() * 40)).map(() => Math.floor(next() * 256));
    assert.deepEqual(base64urlDecode(base64urlEncode(bytes)), bytes);

    let text = '';
    const length = Math.floor(next() * 12);
    for (let i = 0; i < length; i++) text += ALPHABET[Math.floor(next() * ALPHABET.length)];
    const decoded = base64urlDecode(text);
    if (decoded !== undefined) assert.equal(base64urlEncode(decoded), text, text);
    // The compact-token check and the decoder agree on every part.
    if (!text.includes('.')) assert.equal(isCanonicalCompact(text), decoded !== undefined, text);
  }
});
