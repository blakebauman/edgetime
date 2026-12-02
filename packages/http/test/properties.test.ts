import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCookies, parseRange, serializeCookie } from '../src/index.ts';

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

const PIECES = [
  'a',
  'Z',
  '0',
  ' ',
  ';',
  '=',
  '"',
  ',',
  '%',
  '%41',
  '\\',
  'é',
  '__proto__',
  'constructor',
  '\t',
  '-',
  '=',
];

function text(next: () => number, max: number): string {
  let out = '';
  const length = Math.floor(next() * max);
  for (let i = 0; i < length; i++) out += PIECES[Math.floor(next() * PIECES.length)];
  return out;
}

const RUNS = 3000;

test('parseCookies never throws and never touches a prototype', () => {
  const next = random(3);
  for (let run = 0; run < RUNS; run++) {
    const cookies = parseCookies(text(next, 20));
    assert.equal(Object.getPrototypeOf(cookies), null);
    for (const value of Object.values(cookies)) assert.equal(typeof value, 'string');
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('a serialized cookie value parses back to itself', () => {
  const next = random(4);
  for (let run = 0; run < RUNS; run++) {
    const value = text(next, 12);
    const header = serializeCookie('k', value).split(';', 1)[0]!;
    assert.equal(parseCookies(header).k, value, JSON.stringify(value));
    assert.equal(parseCookies(`other=1; ${header}`).k, value, JSON.stringify(value));
  }
});

test('parseRange only ever returns a range inside the representation', () => {
  const next = random(5);
  const digits = () => (next() < 0.2 ? '' : String(Math.floor(next() * 2000)));
  for (let run = 0; run < RUNS; run++) {
    const size = Math.floor(next() * 1500);
    const header = next() < 0.1 ? text(next, 6) : `bytes=${digits()}-${digits()}`;
    const range = parseRange(header, size);
    if (range === undefined || range === 'unsatisfiable') continue;
    assert.ok(range.offset >= 0 && range.length >= 1, header);
    assert.ok(range.offset + range.length <= size, `${header} of ${size}`);
  }
});
