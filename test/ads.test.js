'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ads = require('../scripts/ads.json');
const { FINISHES, STYLES, music, page } = require('../scripts/ad-styles');

test('every made-up ad is complete, and has a page and a tune', () => {
  assert.equal(new Set(ads.map((a) => a.id)).size, ads.length);
  for (const ad of ads) {
    for (const key of ['id', 'kind', 'style', 'voice', 'art', 'title', 'line', 'price', 'small', 'say']) assert.ok(ad[key], `${ad.id}: ${key}`);
    assert.match(ad.id, /^[a-z0-9-]+$/);
    assert.ok(FINISHES[STYLES[ad.style].finish], ad.id);
    const html = page(ad, 15);
    assert.ok(!/undefined|NaN/.test(html), ad.id);
  }
  for (const style of Object.values(STYLES)) assert.ok(music(style.music, 2, 1).some((v) => Math.abs(v) > 0.01));
});

test('a break can be filled without two ads that sound or look the same', () => {
  for (const key of ['voice', 'style']) {
    const count = new Map();
    for (const ad of ads) count.set(ad[key], (count.get(ad[key]) || 0) + 1);
    assert.ok(count.size >= 9 && Math.max(...count.values()) <= ads.length / 5, key);
  }
});
