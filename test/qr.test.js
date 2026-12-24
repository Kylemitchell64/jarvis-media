'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { qrSvg, QUIET_ZONE } = require('../src/qr');
const { decodeQrSvg } = require('./helpers');

test('the QR code decodes to exactly the text it was given', () => {
  for (const text of [
    'https://jarvis.example.ts.net',
    'https://tailscale.com/download',
    'https://a-much-longer-name.example.ts.net:8443/some/where',
  ]) {
    assert.equal(decodeQrSvg(qrSvg(text)).data, text);
  }
});

test('the SVG has a white square with a quiet zone, and no script or outside reference', () => {
  const svg = qrSvg('https://jarvis.example.ts.net');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 (\d+) \1"/);
  assert.match(svg, /<rect width="\d+" height="\d+" fill="#fff"\/>/, 'light background, so dark mode keeps the contrast');
  assert.equal(/<script|href|url\(|http/i.test(svg.replace('http://www.w3.org/2000/svg', '')), false);
  // The quiet zone: every pixel in the outer band the QR standard asks for stays white.
  const { pixels, width, scale } = decodeQrSvg(svg);
  const band = QUIET_ZONE * scale;
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (x < band || y < band || x >= width - band || y >= width - band) {
        assert.equal(pixels[(y * width + x) * 4], 255, `pixel ${x},${y} is inside the quiet zone`);
      }
    }
  }
});
