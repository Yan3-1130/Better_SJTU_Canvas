"use strict";
// Pure Node.js PNG icon rasterizer matching app/mark.svg geometry (solid #086758 background for iOS Home Screen).
// Zero external dependencies and zero binary assets committed to Git.

const zlib = require("node:zlib");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function distSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

// Colors matching app/mark.svg
const BG = [8, 103, 88];      // #086758
const LINE = [161, 226, 204]; // #a1e2cc
const WHITE = [255, 255, 255];
const MINT = [157, 231, 189]; // #9de7bd
const PEACH = [255, 187, 156];// #ffbb9c

function sampleColor(u, v) {
  // u, v in [0, 64] coordinate system of app/mark.svg
  // Paint layers from bottom to top: BG -> vertical line -> circles -> horizontal bars
  let color = BG;

  // Vertical timeline path: M20 16v32 stroke-width=3.5
  if (Math.abs(u - 20) <= 1.75 && v >= 16 && v <= 48) {
    color = LINE;
  }

  // Three milestone circles (r = 5.5)
  if (Math.hypot(u - 20, v - 18) <= 5.5) color = WHITE;
  else if (Math.hypot(u - 20, v - 32) <= 5.5) color = MINT;
  else if (Math.hypot(u - 20, v - 46) <= 5.5) color = PEACH;

  // Three rounded-cap bars (stroke-width = 4 => radius = 2)
  if (
    distSegment(u, v, 33, 18, 48, 18) <= 2.0 ||
    distSegment(u, v, 33, 32, 43, 32) <= 2.0 ||
    distSegment(u, v, 33, 46, 48, 46) <= 2.0
  ) {
    color = WHITE;
  }

  return color;
}

function generateIconPng(size = 192) {
  const s = Math.max(32, Math.min(1024, Math.floor(size)));
  const stride = 1 + s * 3;
  const raw = Buffer.alloc(stride * s);

  // 2x2 supersampling for crisp anti-aliased edges on Retina displays.
  const offsets = [0.25, 0.75];

  for (let y = 0; y < s; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < s; x++) {
      let r = 0, g = 0, b = 0;
      for (let oy = 0; oy < 2; oy++) {
        const v = ((y + offsets[oy]) / s) * 64;
        for (let ox = 0; ox < 2; ox++) {
          const u = ((x + offsets[ox]) / s) * 64;
          const c = sampleColor(u, v);
          r += c[0];
          g += c[1];
          b += c[2];
        }
      }
      const p = rowOff + 1 + x * 3;
      raw[p] = (r + 2) >> 2;
      raw[p + 1] = (g + 2) >> 2;
      raw[p + 2] = (b + 2) >> 2;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(s, 0);
  ihdr.writeUInt32BE(s, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB (solid opaque, ideal for apple-touch-icon)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

module.exports = {
  generateIconPng
};
