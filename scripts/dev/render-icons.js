#!/usr/bin/env node
// Draws the PNG app icons from the same shapes as public/icon.svg, with no
// image libraries: each pixel is supersampled against the geometry, then
// written as a PNG with node:zlib.
//
//   node scripts/dev/render-icons.js        writes public/icons/*.png
//
// Change public/icon.svg and the SHAPES below together.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SAMPLES = 4; // per axis, so 16 per pixel
const VIEW = 96; // the SVG viewBox
const OUT = path.join(__dirname, '..', '..', 'public', 'icons');

const BG_FROM = [0x1e, 0x1b, 0x4b];
const BG_TO = [0x09, 0x09, 0x0f];
const RING_FROM = [0x81, 0x8c, 0xf8];
const RING_TO = [0xc0, 0x84, 0xfc];
const WHITE = [255, 255, 255];

const RING = { cx: 48, cy: 48, r: 27, width: 5, dash: 146, rotateDeg: -20 };
const PLAY = [[42, 35.5], [61, 48], [42, 60.5]];
const PLAY_ROUND = 1.5; // half the SVG stroke width: rounds the corners

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const diagonal = (x, y) => Math.min(1, Math.max(0, (x + y) / (2 * VIEW)));

function inRoundedRect(x, y, left, top, size, radius) {
  const qx = Math.abs(x - (left + size / 2)) - (size / 2 - radius);
  const qy = Math.abs(y - (top + size / 2)) - (size / 2 - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) <= radius;
}

function distToSegment(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inTriangle(x, y, [a, b, c]) {
  const side = (p, q) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
  const d1 = side(a, b);
  const d2 = side(b, c);
  const d3 = side(c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

function inPlay(x, y) {
  if (inTriangle(x, y, PLAY)) return true;
  return PLAY.some((p, i) => distToSegment(x, y, p, PLAY[(i + 1) % 3]) <= PLAY_ROUND);
}

/** On the dashed ring, with round caps: the SVG dash starts at angle 0 after the rotation. */
function inRing(x, y) {
  const { cx, cy, r, width, dash, rotateDeg } = RING;
  const half = width / 2;
  const dist = Math.hypot(x - cx, y - cy);
  if (Math.abs(dist - r) > half + 0.01) return false;
  const sweep = dash / r; // radians covered by the dash
  const start = (rotateDeg * Math.PI) / 180;
  let angle = Math.atan2(y - cy, x - cx) - start;
  angle = ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  if (angle <= sweep) return Math.abs(dist - r) <= half;
  const capAt = (a) => [cx + r * Math.cos(start + a), cy + r * Math.sin(start + a)];
  return [capAt(0), capAt(sweep)].some(([ex, ey]) => Math.hypot(x - ex, y - ey) <= half);
}

/** RGBA for one point in viewBox units, or null when transparent. */
function colorAt(x, y, fullBleed) {
  if (inPlay(x, y)) return WHITE;
  if (inRing(x, y)) return mix(RING_FROM, RING_TO, diagonal(x, y));
  if (fullBleed || inRoundedRect(x, y, 4, 4, 88, 20)) return mix(BG_FROM, BG_TO, diagonal(x, y));
  return null;
}

/**
 * @param {number} size pixels
 * @param {{ fullBleed?: boolean, scale?: number }} options fullBleed fills
 *   the square (maskable and Apple icons); scale shrinks the artwork toward
 *   the centre (maskable icons are cropped to the middle 80%).
 */
function render(size, { fullBleed = false, scale = 1 } = {}) {
  const rows = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4); // filter byte 0, then RGBA
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const ux = ((px + (sx + 0.5) / SAMPLES) / size) * VIEW;
          const uy = ((py + (sy + 0.5) / SAMPLES) / size) * VIEW;
          const x = VIEW / 2 + (ux - VIEW / 2) / scale;
          const y = VIEW / 2 + (uy - VIEW / 2) / scale;
          const c = colorAt(x, y, fullBleed) || (fullBleed ? mix(BG_FROM, BG_TO, diagonal(ux, uy)) : null);
          if (!c) continue;
          r += c[0]; g += c[1]; b += c[2]; a += 1;
        }
      }
      const o = 1 + px * 4;
      if (a) {
        row[o] = Math.round(r / a);
        row[o + 1] = Math.round(g / a);
        row[o + 2] = Math.round(b / a);
      }
      row[o + 3] = Math.round((a / (SAMPLES * SAMPLES)) * 255);
    }
    rows.push(row);
  }
  return png(size, Buffer.concat(rows));
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

function png(size, raw) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const ICONS = [
  ['icon-192.png', 192, {}],
  ['icon-512.png', 512, {}],
  ['icon-maskable-512.png', 512, { fullBleed: true, scale: 0.8 }],
  ['apple-touch-icon.png', 180, { fullBleed: true, scale: 0.9 }],
];

fs.mkdirSync(OUT, { recursive: true });
for (const [name, size, options] of ICONS) {
  fs.writeFileSync(path.join(OUT, name), render(size, options));
  console.log(`public/icons/${name}`);
}
