// Steganographer core library. See SPEC.md. ES module, no DOM, no dependencies.

export const MODES = { PUBLIC: 0, PASSWORD: 1, KEY: 2 };

export class StegoError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'StegoError';
    this.code = code;
    this.details = details;
  }
}

const HEADER_LEN = 10;
const GCM_TAG = 16;
const IV_LEN = 12;
const SALT_LEN = 16;
const PBKDF2_ITERS = 600000;
const MAX_ITERS = 10000000;
const MAX_DECOMPRESSED = 16 * 1024 * 1024; // public mode is forgeable by anyone: cap inflate (zip-bomb guard)
const MODE_OVERHEAD = { 0: IV_LEN, 1: 4 + SALT_LEN + IV_LEN, 2: IV_LEN };
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

// ---------------------------------------------------------------- permutation

const ROUND_KEYS = [0x9e3779b9, 0x7f4a7c15, 0xf39cc060, 0x5cb4a3e1];

function fmix32(h) {
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h;
}

function makePerm(N) {
  let k = 2;
  while (2 ** k < N) k++; // k = max(2, ceil(log2 N))
  if (k % 2 === 1) k += 1;
  const h = k / 2;
  const mask = 2 ** h - 1;
  const base = 2 ** h;
  const feistel = (x) => {
    let L = Math.floor(x / base);
    let R = x % base;
    for (let r = 0; r < 4; r++) {
      const f = fmix32((R ^ ROUND_KEYS[r]) >>> 0) & mask;
      const nr = ((L ^ f) >>> 0) & mask;
      L = R;
      R = nr;
    }
    return L * base + R;
  };
  return (i) => {
    let x = i;
    do { x = feistel(x); } while (x >= N);
    return x;
  };
}

/** Internal: permutation of [0, N). Exported for tests. */
export function _perm(i, N) {
  return makePerm(N)(i);
}

// ---------------------------------------------------------------- pixel layer

function countUsableSlots(pixels) {
  let n = 0;
  for (let p = 3; p < pixels.length; p += 4) if (pixels[p] === 255) n++;
  return n * 3;
}

/** Iterator over usable byte indices in permuted order. next() returns -1 when exhausted. */
function makeWalker(pixels) {
  const N = 3 * Math.floor(pixels.length / 4);
  const perm = N > 0 ? makePerm(N) : null;
  let i = 0;
  return () => {
    while (i < N) {
      const s = perm(i++);
      const px = (s / 3) | 0;
      if (pixels[4 * px + 3] === 255) return 4 * px + (s % 3);
    }
    return -1;
  };
}

function writeBytes(pixels, walker, bytes) {
  for (let b = 0; b < bytes.length; b++) {
    for (let bit = 7; bit >= 0; bit--) {
      const idx = walker();
      if (idx < 0) throw new StegoError('TOO_LARGE', 'Image too small');
      const want = (bytes[b] >> bit) & 1;
      let v = pixels[idx];
      if ((v & 1) !== want) {
        if (v === 0) v = 1;
        else if (v === 255) v = 254;
        else v += Math.random() < 0.5 ? 1 : -1;
        pixels[idx] = v;
      }
    }
  }
}

function readBytes(pixels, walker, n) {
  const out = new Uint8Array(n);
  for (let b = 0; b < n; b++) {
    let v = 0;
    for (let bit = 0; bit < 8; bit++) {
      const idx = walker();
      if (idx < 0) return null;
      v = (v << 1) | (pixels[idx] & 1);
    }
    out[b] = v;
  }
  return out;
}

// ---------------------------------------------------------------- helpers

function checkMode(mode) {
  if (mode !== 0 && mode !== 1 && mode !== 2) throw new StegoError('CORRUPT', 'Unknown mode');
}

async function collect(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_DECOMPRESSED) {
      await reader.cancel().catch(() => {});
      throw new Error('too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

async function pipe(data, transform) {
  const rs = new ReadableStream({
    start(c) { c.enqueue(data); c.close(); },
  });
  return collect(rs.pipeThrough(transform));
}

const deflate = (d) => pipe(d, new CompressionStream('deflate-raw'));
const inflate = (d) => pipe(d, new DecompressionStream('deflate-raw'));

async function buildPlaintext(message) {
  if (typeof message !== 'string' || message.trim() === '') {
    throw new StegoError('EMPTY', 'Message is empty');
  }
  const raw = enc.encode(message);
  let data = raw;
  let flags = 0;
  const comp = await deflate(raw);
  if (comp.length < raw.length) { data = comp; flags = 1; }
  const pt = new Uint8Array(1 + data.length);
  pt[0] = flags;
  pt.set(data, 1);
  return pt;
}

export function capacity(pixels, mode) {
  const slots = countUsableSlots(pixels);
  const cap = Math.floor(slots / 8) - HEADER_LEN - (MODE_OVERHEAD[mode] ?? 32) - GCM_TAG;
  return Math.max(0, cap);
}

export async function measure(message, mode) {
  void mode;
  const pt = await buildPlaintext(message);
  return pt.length;
}

// ---------------------------------------------------------------- keys

export function generateKey() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(20));
  let acc = 0, bits = 0, s = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      s += CROCKFORD[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return s.match(/.{4}/g).join('-');
}

export function parseKey(str) {
  if (typeof str !== 'string') throw new StegoError('BAD_KEY_FORMAT', 'Invalid key');
  const s = str.toUpperCase().replace(/[\s-]/g, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 32) throw new StegoError('BAD_KEY_FORMAT', 'Key must be 32 characters');
  const out = new Uint8Array(20);
  let acc = 0, bits = 0, o = 0;
  for (const ch of s) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) throw new StegoError('BAD_KEY_FORMAT', 'Invalid character in key');
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[o++] = (acc >> (bits - 8)) & 255;
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

function keyBytes(key) {
  if (key instanceof Uint8Array) {
    if (key.length !== 20) throw new StegoError('BAD_KEY_FORMAT', 'Key must be 20 bytes');
    return key;
  }
  return parseKey(key);
}

// ---------------------------------------------------------------- crypto

async function aesKey(raw) {
  return subtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function deriveKey(mode, { password, key, salt, iterations }) {
  if (mode === 0) {
    return aesKey(await subtle().digest('SHA-256', enc.encode('steganographer/public/v1')));
  }
  if (mode === 1) {
    const pw = enc.encode(String(password).normalize('NFC'));
    const base = await subtle().importKey('raw', pw, 'PBKDF2', false, ['deriveKey']);
    return subtle().deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const base = await subtle().importKey('raw', keyBytes(key), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('steganographer/key/v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// ---------------------------------------------------------------- encode

export async function encode(pixels, message, { mode, password, key } = {}) {
  checkMode(mode);
  if (mode === 1 && (typeof password !== 'string' || password === '')) {
    throw new StegoError('NEEDS_PASSWORD', 'Password required');
  }
  if (mode === 2 && (key === undefined || key === null || key === '')) {
    throw new StegoError('NEEDS_KEY', 'Key required');
  }
  if (mode === 2) keyBytes(key); // validate early
  const pt = await buildPlaintext(message);
  const available = capacity(pixels, mode);
  if (pt.length > available) {
    throw new StegoError('TOO_LARGE', 'Message too large for this image',
      { needed: pt.length, available });
  }

  const bodyLen = MODE_OVERHEAD[mode] + pt.length + GCM_TAG;
  const header = new Uint8Array(HEADER_LEN);
  header.set([0x53, 0x54, 0x4e, 1, mode, 0]);
  new DataView(header.buffer).setUint32(6, bodyLen, false);

  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_LEN));
  let salt;
  let iterations = PBKDF2_ITERS;
  if (mode === 1) salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const k = await deriveKey(mode, { password, key, salt, iterations });
  const ct = new Uint8Array(await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 }, k, pt));

  const body = new Uint8Array(bodyLen);
  let o = 0;
  if (mode === 1) {
    new DataView(body.buffer).setUint32(0, iterations, false);
    body.set(salt, 4);
    o = 4 + SALT_LEN;
  }
  body.set(iv, o);
  body.set(ct, o + IV_LEN);

  const out = new Uint8ClampedArray(pixels); // copy
  const walker = makeWalker(out);
  writeBytes(out, walker, header);
  writeBytes(out, walker, body);
  return out;
}

// ---------------------------------------------------------------- peek / decode

function readHeader(pixels, walker) {
  const h = readBytes(pixels, walker, HEADER_LEN);
  if (!h || h[0] !== 0x53 || h[1] !== 0x54 || h[2] !== 0x4e) return null;
  return h;
}

export function peek(pixels) {
  const h = readHeader(pixels, makeWalker(pixels));
  if (!h) return { found: false };
  if (h[4] > 2) return { found: false };
  return { found: true, mode: h[4], version: h[3] };
}

export async function decode(pixels, { password, key } = {}) {
  const walker = makeWalker(pixels);
  const header = readHeader(pixels, walker);
  if (!header) throw new StegoError('NO_MESSAGE', 'No hidden message found');
  const version = header[3];
  const mode = header[4];
  if (version !== 1) throw new StegoError('UNSUPPORTED_VERSION', 'Unsupported version', { version });
  if (mode > 2) throw new StegoError('CORRUPT', 'Unknown mode');
  const bodyLen = new DataView(header.buffer).getUint32(6, false);
  const usableBytes = Math.floor(countUsableSlots(pixels) / 8);
  if (bodyLen > usableBytes - HEADER_LEN) throw new StegoError('NO_MESSAGE', 'No hidden message found');
  if (bodyLen < MODE_OVERHEAD[mode] + GCM_TAG + 1) throw new StegoError('CORRUPT', 'Corrupt message');

  if (mode === 1 && (typeof password !== 'string' || password === '')) {
    throw new StegoError('NEEDS_PASSWORD', 'Password required');
  }
  if (mode === 2 && (key === undefined || key === null || key === '')) {
    throw new StegoError('NEEDS_KEY', 'Key required');
  }
  if (mode === 2) keyBytes(key);

  const body = readBytes(pixels, walker, bodyLen);
  if (!body) throw new StegoError('NO_MESSAGE', 'No hidden message found');

  let o = 0, salt, iterations;
  if (mode === 1) {
    iterations = new DataView(body.buffer).getUint32(0, false);
    if (iterations < 1 || iterations > MAX_ITERS) throw new StegoError('CORRUPT', 'Corrupt message');
    salt = body.slice(4, 4 + SALT_LEN);
    o = 4 + SALT_LEN;
  }
  const iv = body.slice(o, o + IV_LEN);
  const ct = body.slice(o + IV_LEN);

  const k = await deriveKey(mode, { password, key, salt, iterations });
  let pt;
  try {
    pt = new Uint8Array(await subtle().decrypt(
      { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 }, k, ct));
  } catch {
    throw new StegoError(mode === 0 ? 'CORRUPT' : 'BAD_SECRET',
      mode === 0 ? 'Message is corrupted' : 'Wrong password or key');
  }

  try {
    let data = pt.subarray(1);
    if (pt[0] & 1) data = await inflate(data);
    const message = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return { mode, message };
  } catch {
    throw new StegoError('CORRUPT', 'Corrupt message');
  }
}
