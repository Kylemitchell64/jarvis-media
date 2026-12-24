'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSeeding, STOP_NOW } = require('../src/seeding');

/** A qBittorrent that keeps its preferences. */
function fakeQbt(initial = {}) {
  const prefs = { max_ratio_enabled: false, max_ratio: -1, max_seeding_time_enabled: false, max_seeding_time: -1, max_ratio_act: 0, ...initial };
  /** @type {any[]} */
  const sets = [];
  const qbt = {
    async call(/** @type {string} */ endpoint, /** @type {any} */ options) {
      if (endpoint === '/api/v2/app/preferences') return { ...prefs };
      if (endpoint === '/api/v2/app/setPreferences') {
        const json = JSON.parse(decodeURIComponent(String(options.body).replace(/^json=/, '')));
        sets.push(json);
        Object.assign(prefs, json);
        return '';
      }
      throw new Error(`unexpected ${endpoint}`);
    },
  };
  return { qbt, prefs, sets };
}

test('seeding: "stop when done" turns on qBittorrent\'s stop-at-once share limit, once', async () => {
  const { qbt, prefs, sets } = fakeQbt();
  const s = createSeeding({ qbt, stopWhenDone: true });
  assert.equal(await s.apply(), true);
  assert.deepEqual(sets, [STOP_NOW]);
  assert.equal(prefs.max_ratio, 0);
  assert.equal(await s.apply(), false, 'already right: nothing sent');
});

test('seeding: "keep sharing" only removes our own stop limit, never limits set by hand', async () => {
  const mine = fakeQbt({ ...STOP_NOW });
  assert.equal(await createSeeding({ qbt: mine.qbt, stopWhenDone: false }).apply(), true);
  assert.equal(mine.prefs.max_ratio_enabled, false);

  const handSet = fakeQbt({ max_ratio_enabled: true, max_ratio: 2, max_ratio_act: 0 });
  assert.equal(await createSeeding({ qbt: handSet.qbt, stopWhenDone: false }).apply(), false);
  assert.equal(handSet.prefs.max_ratio, 2);
});

test('seeding: a change from the page is saved to the config and its backup, keeping other settings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const backupDir = path.join(dir, 'backup');
  fs.mkdirSync(backupDir);
  const configFile = path.join(dir, 'jarvis-config.json');
  const original = { tmdbApiKey: 'k', backupFolder: backupDir, downloads: { seedRemoveMinutes: 30, stopSeedingWhenDone: false } };
  fs.writeFileSync(configFile, JSON.stringify(original));
  fs.writeFileSync(path.join(backupDir, 'jarvis-config.json'), JSON.stringify(original));
  const { qbt, prefs } = fakeQbt();
  const s = createSeeding({ qbt, stopWhenDone: false, configFile });
  assert.deepEqual(await s.set(true), { stopSeedingWhenDone: true, saved: true });
  assert.equal(s.stopWhenDone, true);
  assert.equal(prefs.max_ratio_enabled, true);
  for (const file of [configFile, path.join(backupDir, 'jarvis-config.json')]) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.downloads.stopSeedingWhenDone, true, file);
    assert.equal(saved.downloads.seedRemoveMinutes, 30);
    assert.equal(saved.tmdbApiKey, 'k');
  }
});
