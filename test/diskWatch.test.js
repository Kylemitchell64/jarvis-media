'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDiskWatch, daysUntil } = require('../src/diskWatch');
const { silentLogger } = require('../src/logger');

const DAY = 24 * 60 * 60 * 1000;

test('daysUntil: a straight line through the samples, only when shrinking and with enough history', () => {
  const line = (/** @type {number} */ days, /** @type {number} */ perDay) => Array.from({ length: days + 1 }, (_, d) => ({ at: d * DAY, freeGB: 100 + perDay * d }));
  assert.equal(daysUntil(line(4, -5), 10), 14, '80 GB free, 5 a day, 10 kept: 14 days');
  assert.equal(daysUntil(line(4, 5), 10), null, 'growing');
  assert.equal(daysUntil(line(2, -5), 10), null, 'under three days of history');
  assert.equal(daysUntil([{ at: 0, freeGB: 5 }], 10), null);
});

test('disk watch: records hourly, forecasts, and keeps history across restarts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-disk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const historyFile = path.join(dir, 'disk-history.json');
  let clock = 0;
  let free = 200;
  let total = 500;
  const make = () => createDiskWatch({
    diskUsage: async () => ({ freeGB: free.toFixed(1), totalGB: total.toFixed(1), low: free < 10 }),
    logger: silentLogger, now: () => clock, lowDiskGB: () => 10, historyFile,
  });
  let watch = make();
  // 20 GB a day for four days, checked every 15 minutes.
  for (let q = 0; q <= 4 * 96; q++) {
    clock = q * 15 * 60 * 1000;
    free = 200 - (20 * clock) / DAY;
    if (q === 2 * 96) watch = make(); // a restart halfway
    await watch.check();
  }
  const samples = JSON.parse(fs.readFileSync(historyFile, 'utf8')).samples;
  assert.equal(samples.length, 4 * 24 + 1, 'one sample an hour, history kept over the restart');
  const { days, low } = await make().measure();
  assert.ok(days !== null && Math.abs(days - 5.5) < 0.1, `110 GB to go at 20 a day, not ${days}`);
  assert.equal(low, false);

  // A new, smaller drive, or this data copied to another computer.
  total = 116;
  free = 83;
  watch = make();
  assert.equal((await watch.measure()).days, null, 'nothing is known about this drive yet');
  clock += 2 * 60 * 60 * 1000;
  await watch.check();
  assert.deepEqual(JSON.parse(fs.readFileSync(historyFile, 'utf8')).samples.map((/** @type {any} */ s) => s.freeGB), [83]);
});
