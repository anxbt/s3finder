'use strict';

/**
 * Placeholder thumbnail generation — frontend-spec.md §8.
 *
 * Produces real PNG bytes with no dependencies, using Node's built-in zlib.
 * This matters more than it looks: the renderer receives a Uint8Array over IPC,
 * wraps it in a Blob, creates an object URL, and must revoke it on recycle —
 * exactly the path the real `sharp` pipeline will use. A data: URI or a canvas
 * drawn in the renderer would bypass that and let a leak go unnoticed.
 *
 * Dimensions match the real dataset (900x1600 portrait, scaled so the long edge
 * is 256), so decoded bitmap memory is representative: 144 x 256 x 4 = 0.14 MB
 * per tile, the figure the virtualization contract is checked against.
 */

const zlib = require('node:zlib');

const WIDTH = 144;
const HEIGHT = 256;

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (~c) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([len, typed, crc]);
}

/** Encode an RGB buffer (w*h*3) as a PNG. */
function encodePNG(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const off = y * (1 + stride);
    raw[off] = 0; // filter: none
    rgb.copy(raw, off + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // colour type: truecolour
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function hash32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

/**
 * Deterministic placeholder: a tinted page with darker "text" bands, evoking the
 * scanned exam pages this bucket actually holds. Same key always yields the same
 * image, so scrolling back looks stable rather than randomised.
 */
function render(key) {
  const h = hash32(key);
  const hue = (h % 360) / 360;
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3);

  const [br, bg, bb] = hsl(hue, 0.22, 0.86);
  const [dr, dg, db] = hsl(hue, 0.35, 0.42);

  // paper with a subtle vertical gradient
  for (let y = 0; y < HEIGHT; y++) {
    const t = y / HEIGHT;
    const r = Math.round(br * (1 - t * 0.18));
    const g = Math.round(bg * (1 - t * 0.18));
    const b = Math.round(bb * (1 - t * 0.18));
    for (let x = 0; x < WIDTH; x++) {
      const o = (y * WIDTH + x) * 3;
      rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = b;
    }
  }

  // header block + text lines, laid out deterministically from the hash
  const lines = 8 + (h % 7);
  const bands = [{ y: 24, h: 14, x0: 16, x1: WIDTH - 16 }];
  let y = 56;
  for (let i = 0; i < lines && y < HEIGHT - 24; i++) {
    const w = 40 + ((h >>> (i % 24)) % (WIDTH - 60));
    bands.push({ y, h: 5, x0: 16, x1: Math.min(WIDTH - 16, 16 + w) });
    y += 12 + ((h >>> i) % 9);
  }

  for (const band of bands) {
    for (let yy = band.y; yy < band.y + band.h && yy < HEIGHT; yy++) {
      for (let xx = band.x0; xx < band.x1; xx++) {
        const o = (yy * WIDTH + xx) * 3;
        rgb[o] = dr; rgb[o + 1] = dg; rgb[o + 2] = db;
      }
    }
  }

  return encodePNG(WIDTH, HEIGHT, rgb);
}

module.exports = { render, WIDTH, HEIGHT };
