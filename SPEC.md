# Steganographer: spec (v1)

Hide a text message inside an image. Everything runs **in the browser**: images and messages
never leave the user's machine. The server (if any) only serves static files.

## Modes

| Mode | id | Who can read it | Crypto |
|---|---|---|---|
| Public | 0 | Anyone who opens the image in this webapp | AES-256-GCM, key = SHA-256 of a constant built into the app. Not secret; it stops generic stego tools from reading it and detects corruption. |
| Password | 1 | Whoever knows the password | AES-256-GCM, key = PBKDF2-SHA256(password, random 16-byte salt, 600 000 iterations) |
| Secret key | 2 | Whoever has the generated key code | AES-256-GCM, key = HKDF-SHA256(20 random bytes, info "steganographer/key/v1") |

## Pixel layer

- Input: RGBA bytes (`Uint8ClampedArray`, length = 4·W·H), as from `getImageData`.
- Slots = the R, G, B channels of every pixel. Slot `s` is byte `4·floor(s/3) + (s % 3)`.
  N = 3·W·H. Alpha is never written.
- A slot is **usable** only if its pixel's alpha == 255 (canvas premultiplication corrupts RGB of
  semi-transparent pixels). Unusable slots are skipped on both encode and decode.
- Bit order: the stream of bits (bytes MSB-first) is written to slots in the order
  `perm(0), perm(1), perm(2), …`, skipping unusable slots.
- `perm` is a public, fixed pseudo-random bijection on `[0, N)`:
  - k = max(2, ceil(log2 N)); if k is odd, k += 1. h = k/2, mask = 2^h − 1.
  - Balanced Feistel on k-bit values, 4 rounds, `L = x >>> h`, `R = x & mask`; each round:
    `[L, R] = [R, L ^ (F(R, round) & mask)]`, result `(L << h) | R` (use unsigned arithmetic;
    N can exceed 2^31, so use Math ops / BigInt-free safe integer math, not 32-bit shifts, when k > 30).
  - `F(x, r) = fmix32((x ^ ROUND_KEYS[r]) >>> 0)` where fmix32 is the MurmurHash3 finalizer and
    `ROUND_KEYS = [0x9E3779B9, 0x7F4A7C15, 0xF39CC060, 0x5CB4A3E1]`.
  - Cycle-walking: apply Feistel repeatedly until the result is < N.
- Writing a bit uses **LSB matching**: if the channel's LSB already equals the bit, leave it;
  otherwise add or subtract 1 at random (255 → 254, 0 → 1). Reading = `value & 1`.

## Byte layout

```
header (10 bytes, plain):  "STN" (0x53 0x54 0x4E) | version=1 | mode | reserved=0 | bodyLen uint32 BE
body (bodyLen bytes):
  mode 0: iv(12) | ciphertext+tag
  mode 1: iterations uint32 BE (4) | salt(16) | iv(12) | ciphertext+tag
  mode 2: iv(12) | ciphertext+tag
```

- AES-GCM additional data (AAD) = the 10 header bytes.
- Plaintext = `flags(1) | data`. flags bit0 = data is `deflate-raw` compressed
  (use compression only if it is smaller). data = UTF-8 message.
- Public key constant: SHA-256(UTF-8 `"steganographer/public/v1"`).
- Passwords are NFC-normalized before UTF-8 encoding.

## Secret key format

20 random bytes → Crockford base32 (alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`) = 32 chars,
shown as 8 groups of 4 joined by `-`. Parsing: uppercase, drop spaces and dashes,
map `O→0`, `I→1`, `L→1`; must be exactly 32 valid chars.

## Core API: `web/stego-core.js` (ES module, no DOM, runs in browser and Node ≥ 20)

```js
export const MODES = { PUBLIC: 0, PASSWORD: 1, KEY: 2 };
export class StegoError extends Error { constructor(code, message, details) }  // .code, .details
// codes: NO_MESSAGE, NEEDS_PASSWORD, NEEDS_KEY, BAD_SECRET, CORRUPT, TOO_LARGE, EMPTY,
//        BAD_KEY_FORMAT, UNSUPPORTED_VERSION

export function capacity(pixels, mode) -> number          // max body+header bytes minus mode overhead, i.e. bytes available for flags+data plaintext; 0 if none
export async function measure(message, mode) -> number     // bytes the message needs (same unit as capacity)
export async function encode(pixels, message, { mode, password, key }) -> Uint8ClampedArray  // new array; input untouched
export function peek(pixels) -> { found: boolean, mode?: number, version?: number }        // header only, no secret needed
export async function decode(pixels, { password, key } = {}) -> { mode, message }
export function generateKey() -> string                    // "XXXX-XXXX-…" (8 groups)
export function parseKey(str) -> Uint8Array(20)            // throws BAD_KEY_FORMAT
```

Errors: empty/whitespace-only message → EMPTY. Not enough room → TOO_LARGE with
`details = { needed, available }`. No "STN" header, or bodyLen larger than the image can hold →
NO_MESSAGE. Mode 1 with no password → NEEDS_PASSWORD; mode 2 with no key → NEEDS_KEY.
GCM auth failure → BAD_SECRET for modes 1/2, CORRUPT for mode 0.

## Delivery warning (must be in the UI)

The output is a PNG. Any app that recompresses images (WhatsApp/Instagram/Facebook/X photos,
most "send as photo" options) destroys the hidden message. Send it as a **file/document**
(email attachment, Discord, Telegram "send as file", Google Drive, WhatsApp "Document").
