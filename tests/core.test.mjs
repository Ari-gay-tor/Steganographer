import test from 'node:test';
import assert from 'node:assert/strict';
import { randomFillSync } from 'node:crypto';
import {
  MODES, StegoError, capacity, measure, encode, peek, decode,
  generateKey, parseKey, _perm,
} from '../web/stego-core.js';

function noise(w, h) {
  const a = new Uint8ClampedArray(w * h * 4);
  randomFillSync(a);
  for (let i = 3; i < a.length; i += 4) a[i] = 255;
  return a;
}

async function rejectsWith(p, code) {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof StegoError, 'is StegoError');
    assert.equal(e.code, code);
    return true;
  });
}

test('round trip: public', async () => {
  const img = noise(200, 150);
  const out = await encode(img, 'hello public', { mode: MODES.PUBLIC });
  assert.deepEqual(await decode(out), { mode: 0, message: 'hello public' });
});

test('round trip: password', async () => {
  const img = noise(200, 150);
  const out = await encode(img, 'hello pw', { mode: MODES.PASSWORD, password: 'hunter2' });
  assert.deepEqual(await decode(out, { password: 'hunter2' }), { mode: 1, message: 'hello pw' });
});

test('round trip: key', async () => {
  const img = noise(200, 150);
  const key = generateKey();
  const out = await encode(img, 'hello key', { mode: MODES.KEY, key });
  assert.deepEqual(await decode(out, { key }), { mode: 2, message: 'hello key' });
  assert.equal((await decode(out, { key: key.toLowerCase().replace(/-/g, ' ') })).message, 'hello key');
});

test('unicode and emoji', async () => {
  const msg = 'Héllo wörld 你好 \u{1F600}\u{1F680} ñ';
  const out = await encode(noise(200, 150), msg, { mode: 0 });
  assert.equal((await decode(out)).message, msg);
});

test('long repetitive message uses compression', async () => {
  const msg = 'abcabcabc hello '.repeat(320); // ~5 KB
  assert.ok(msg.length > 5000);
  const m = await measure(msg, 0);
  assert.ok(m < 200, `measure ${m} should reflect compression`);
  const out = await encode(noise(200, 150), msg, { mode: 0 });
  assert.equal((await decode(out)).message, msg);
});

test('wrong password / wrong key -> BAD_SECRET', async () => {
  const img = noise(200, 150);
  const pw = await encode(img, 'x', { mode: 1, password: 'right' });
  await rejectsWith(decode(pw, { password: 'wrong' }), 'BAD_SECRET');
  const key = generateKey();
  const ky = await encode(img, 'x', { mode: 2, key });
  await rejectsWith(decode(ky, { key: generateKey() }), 'BAD_SECRET');
});

test('missing secrets', async () => {
  const img = noise(200, 150);
  const pw = await encode(img, 'x', { mode: 1, password: 'right' });
  await rejectsWith(decode(pw), 'NEEDS_PASSWORD');
  const ky = await encode(img, 'x', { mode: 2, key: generateKey() });
  await rejectsWith(decode(ky), 'NEEDS_KEY');
});

test('plain image -> NO_MESSAGE, peek not found', async () => {
  const img = noise(100, 100);
  await rejectsWith(decode(img), 'NO_MESSAGE');
  assert.equal(peek(img).found, false);
});

test('peek reports mode without secrets', async () => {
  const img = noise(200, 150);
  const a = await encode(img, 'x', { mode: 0 });
  const b = await encode(img, 'x', { mode: 1, password: 'p' });
  const c = await encode(img, 'x', { mode: 2, key: generateKey() });
  assert.deepEqual(peek(a), { found: true, mode: 0, version: 1 });
  assert.deepEqual(peek(b), { found: true, mode: 1, version: 1 });
  assert.deepEqual(peek(c), { found: true, mode: 2, version: 1 });
});

test('TOO_LARGE with details', async () => {
  const img = noise(10, 10);
  const err = await encode(img, 'hello there', { mode: 0 }).catch((e) => e);
  assert.ok(err instanceof StegoError);
  assert.equal(err.code, 'TOO_LARGE');
  assert.equal(typeof err.details.needed, 'number');
  assert.equal(typeof err.details.available, 'number');
  assert.ok(err.details.needed > err.details.available);
});

test('capacity and measure are consistent', async () => {
  const img = noise(200, 150);
  // 90000 slots*... 30000 px * 3 = 90000 bits -> 11250 bytes
  assert.equal(capacity(img, 0), 11250 - 10 - 12 - 16);
  assert.equal(capacity(img, 1), 11250 - 10 - 32 - 16);
  assert.equal(capacity(noise(10, 10), 0), 0);
  assert.equal(await measure('abc', 0), 4);
});

test('EMPTY', async () => {
  const img = noise(50, 50);
  await rejectsWith(encode(img, '', { mode: 0 }), 'EMPTY');
  await rejectsWith(encode(img, '  \n\t ', { mode: 0 }), 'EMPTY');
});

test('only RGB LSB-level changes, input untouched', async () => {
  const img = noise(200, 150);
  const copy = img.slice();
  const out = await encode(img, 'subtle change '.repeat(20), { mode: 0 });
  assert.deepEqual(img, copy);
  assert.notEqual(out, img);
  let changed = 0;
  for (let i = 0; i < img.length; i++) {
    if (i % 4 === 3) { assert.equal(out[i], img[i]); continue; }
    const d = Math.abs(out[i] - img[i]);
    assert.ok(d <= 1);
    if (d) changed++;
  }
  assert.ok(changed > 0);
});

test('extreme values 0 and 255 stay in range', async () => {
  const img = new Uint8ClampedArray(100 * 100 * 4);
  for (let i = 0; i < img.length; i++) img[i] = i % 4 === 3 ? 255 : (i % 8 < 4 ? 0 : 255);
  const out = await encode(img, 'edge '.repeat(100), { mode: 0 });
  assert.equal((await decode(out)).message, 'edge '.repeat(100));
});

test('semi-transparent pixels are untouched and skipped', async () => {
  const w = 200, h = 150;
  const img = noise(w, h);
  for (let p = 0; p < w * h; p += 2) img[4 * p + 3] = 128;
  const copy = img.slice();
  const msg = 'semi transparent test message';
  const out = await encode(img, msg, { mode: 0 });
  for (let p = 0; p < w * h; p += 2) {
    for (let c = 0; c < 4; c++) assert.equal(out[4 * p + c], copy[4 * p + c]);
  }
  assert.equal((await decode(out)).message, msg);
  assert.equal(capacity(img, 0), Math.floor(45000 / 8) - 38);
});

test('re-encoding an encoded image', async () => {
  const img = noise(200, 150);
  const first = await encode(img, 'first message that is fairly long '.repeat(10), { mode: 0 });
  const second = await encode(first, 'second', { mode: 1, password: 'pw' });
  assert.deepEqual(await decode(second, { password: 'pw' }), { mode: 1, message: 'second' });
});

test('generateKey / parseKey', () => {
  const k = generateKey();
  assert.match(k, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  const bytes = parseKey(k);
  assert.equal(bytes.length, 20);
  assert.deepEqual(parseKey(k.toLowerCase()), bytes);
  assert.deepEqual(parseKey(k.replace(/-/g, '')), bytes);
  assert.deepEqual(parseKey(k.replace(/-/g, ' ')), bytes);
  const base = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'.replace('GHJK', 'GHJK');
  assert.deepEqual(parseKey('O123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'), parseKey(base));
  assert.deepEqual(parseKey('0l23-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'), parseKey('0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'));
  assert.deepEqual(parseKey('0I23-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'), parseKey('0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'));
  assert.throws(() => parseKey('nope'), (e) => e.code === 'BAD_KEY_FORMAT');
  assert.throws(() => parseKey('U123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ'), (e) => e.code === 'BAD_KEY_FORMAT');
});

test('perm is a bijection', () => {
  for (const N of [1, 2, 3, 7, 1000, 4097]) {
    const seen = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const p = _perm(i, N);
      assert.ok(Number.isInteger(p) && p >= 0 && p < N, `N=${N} i=${i} -> ${p}`);
      assert.equal(seen[p], 0, `duplicate ${p} for N=${N}`);
      seen[p] = 1;
    }
  }
});

test('perm large-N sanity', () => {
  const N = 40_000_000;
  for (let i = 0; i < 4000; i++) {
    const p = _perm(i * 9973 % N, N);
    assert.ok(Number.isInteger(p) && p >= 0 && p < N);
  }
  const N2 = 2 ** 32 - 5; // exercises k = 32
  for (let i = 0; i < 2000; i++) {
    const p = _perm(i, N2);
    assert.ok(Number.isInteger(p) && p >= 0 && p < N2);
  }
});
