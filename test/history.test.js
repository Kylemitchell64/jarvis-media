'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHistory } = require('../src/history');
const { startApp } = require('./helpers');
const { silentLogger } = require('../src/logger');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const START = Date.parse('2026-12-20T00:00:00Z');

test('history: an average an hour, a gap for a sleep, a week kept, and a restart loses little', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = { clock: START, busy: 0, total: 0, load: 20 };
  const make = () => createHistory({
    file: path.join(dir, 'history.json'), logger: silentLogger, now: () => w.clock,
    diskUsage: async () => ({ freeGB: '50.0', totalGB: '100.0' }),
    cpu: () => ({ busy: w.busy, total: w.total }),
    memory: () => ({ free: 4 * 1024 ** 3, total: 16 * 1024 ** 3 }),
  });
  let history = make();
  const minutes = async (/** @type {number} */ n) => {
    for (let i = 0; i < n; i++) {
      w.clock += MIN;
      w.total += 100;
      w.busy += w.load;
      await history.sample();
    }
  };
  await minutes(40);
  w.load = 80;
  await minutes(19);
  let { hours } = await history.report();
  assert.equal(hours.length, 1);
  assert.ok(hours[0].cpu > 38 && hours[0].cpu < 42, String(hours[0].cpu));
  assert.equal(hours[0].cpuMax, 80);
  assert.equal(hours[0].memGB, 12);

  w.clock += 5 * HOUR; // asleep
  await minutes(30);
  hours = (await history.report()).hours;
  assert.deepEqual(hours.map((h) => (h.at - START) / HOUR), [0, 6]);
  assert.ok(hours.every((h) => h.cpu <= 100), 'time asleep is not counted as load');
  assert.ok(!hours.some((h) => h.at === START + 2 * HOUR), 'nothing is made up for the gap');

  const before = hours.length;
  history = make();
  assert.equal((await history.report()).hours.length, before, 'read back after a restart');
  await minutes(8 * 24 * 60);
  hours = (await history.report()).hours;
  assert.equal(hours.length, 168);
});

test('history: the owner only', async (t) => {
  const app = await startApp({ env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' } });
  t.after(() => app.close());
  const { data } = await app.api('/api/history');
  assert.deepEqual(data.hours, []);
  assert.ok(data.diskTotalGB > 0);
  assert.equal((await app.api('/api/history', { headers: { 'x-forwarded-for': '100.64.0.8', 'tailscale-user-login': 'kid@example.com' } })).status, 403);
});

test('history chart: the line breaks where an hour is missing', () => {
  const window = /** @type {any} */ ({});
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'history.js'), 'utf8'), { window });
  const hours = [0, 1, 4].map((h) => ({ at: h * HOUR, v: 50 }));
  assert.equal(window.JarvisHistory.linePath(hours, 0, (/** @type {any} */ h) => h.v, 100), 'M0 50.0h0L1 50.0M4 50.0h0');
});
