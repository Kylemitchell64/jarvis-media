'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSeedCleanup } = require('../src/seedCleanup');

test('seed cleanup: removes torrents finished 30+ minutes ago, keeps their files, leaves the rest', async () => {
  const nowMs = 10_000_000 * 1000;
  const nowSec = nowMs / 1000;
  /** @type {string[]} */
  const deletes = [];
  const list = [
    { hash: 'old', name: 'Done an hour ago', progress: 1, completion_on: nowSec - 3600 },
    { hash: 'edge', name: 'Done exactly 30 min ago', progress: 1, completion_on: nowSec - 1800 },
    { hash: 'fresh', name: 'Done 10 min ago', progress: 1, completion_on: nowSec - 600 },
    { hash: 'partial', name: 'Not finished', progress: 0.5, completion_on: 0 },
  ];
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      if (endpoint.startsWith('/api/v2/torrents/info')) return list;
      deletes.push(options.body);
      return '';
    },
  };
  const cleanup = createSeedCleanup({ qbt: /** @type {any} */ (qbt), afterMinutes: 30, now: () => nowMs });
  assert.deepEqual(await cleanup.run(), ['Done an hour ago', 'Done exactly 30 min ago']);
  assert.deepEqual(deletes, ['hashes=old|edge&deleteFiles=false']);

  const off = createSeedCleanup({ qbt: /** @type {any} */ (qbt), afterMinutes: 0, now: () => nowMs });
  assert.deepEqual(await off.run(), []);
  assert.equal(deletes.length, 1);
});

test('seed cleanup: only Jarvis-tagged torrents Plex knows about; dead magnets removed; stalled ones reported once', async () => {
  const nowMs = 20_000_000 * 1000;
  const nowSec = nowMs / 1000;
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const pushes = [];
  const list = [
    { hash: 'scanned', name: 'Done and in Plex', progress: 1, completion_on: nowSec - 7200, state: 'stalledUP' },
    { hash: 'unscanned', name: 'Done, Plex not told yet', progress: 1, completion_on: nowSec - 7200, state: 'stalledUP' },
    { hash: 'nometa', name: 'Magnet with no peers', progress: 0, added_on: nowSec - 7200, state: 'metaDL' },
    { hash: 'stalled', name: 'No seeds', progress: 0.4, added_on: nowSec - 8 * 3600, state: 'stalledDL', num_seeds: 0 },
  ];
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      calls.push(endpoint + (options?.body ? ` ${options.body}` : ''));
      return endpoint.startsWith('/api/v2/torrents/info') ? list : '';
    },
  };
  const cleanup = createSeedCleanup({
    qbt: /** @type {any} */ (qbt), afterMinutes: 30, now: () => nowMs,
    isScannedIn: (hash) => hash === 'scanned',
    notifier: { send: async (m) => { pushes.push(m); return true; } },
  });
  assert.deepEqual(await cleanup.run(), ['Done and in Plex']);
  assert.equal(calls[0], '/api/v2/torrents/info?tag=jarvis', 'only tagged torrents are looked at');
  assert.ok(calls.includes('/api/v2/torrents/delete hashes=scanned&deleteFiles=false'));
  assert.ok(calls.includes('/api/v2/torrents/delete hashes=nometa&deleteFiles=true'));
  assert.equal(pushes.length, 2);
  await cleanup.run();
  assert.equal(pushes.filter((m) => m.includes('No seeds')).length, 1, 'stalled download reported once');
});

test('seed cleanup: a stalled download is reported once, also across a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const noticedFile = path.join(dir, 'data', 'stalled.json');
  let list = [{ hash: 'h', name: 'x', progress: 0.4, state: 'stalledDL', num_seeds: 0, added_on: 1, time_active: 90000 }];
  let sent = 0;
  const run = () => createSeedCleanup({
    qbt: /** @type {any} */ ({ call: async () => list }), afterMinutes: 0, noticedFile,
    notifier: { send: async () => { sent += 1; return true; } },
  }).run();
  await run();
  await run();
  assert.equal(sent, 1);
  list = [];
  await run();
  assert.equal(fs.readFileSync(noticedFile, 'utf8'), '["h"]', 'an empty list may be a qBittorrent that is still starting');
  list = [{ hash: 'i', name: 'y', progress: 0.4, state: 'downloading', num_seeds: 3, added_on: 1, time_active: 60 }];
  await run();
  assert.equal(fs.readFileSync(noticedFile, 'utf8'), '[]', 'forgotten once it is gone');
});

test('seed cleanup: the hours the computer was off do not count against a waiting magnet', async () => {
  const nowSec = 1_000_000;
  /** @type {string[]} */
  const deletes = [];
  const list = [
    { hash: 'waited', name: 'a', progress: 0, state: 'metaDL', added_on: nowSec - 36000, time_active: 7200 },
    { hash: 'asleep', name: 'b', progress: 0, state: 'metaDL', added_on: nowSec - 36000, time_active: 60 },
  ];
  const qbt = { call: async (/** @type {string} */ e, /** @type {any} */ o) => (e.includes('/info') ? list : (deletes.push(o.body), '')) };
  await createSeedCleanup({ qbt: /** @type {any} */ (qbt), afterMinutes: 0, now: () => nowSec * 1000 }).run();
  assert.deepEqual(deletes, ['hashes=waited&deleteFiles=true']);
});
