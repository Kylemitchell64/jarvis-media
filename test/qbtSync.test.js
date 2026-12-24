'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTorrentSync } = require('../src/qbtSync');

/** A qBittorrent stand-in that answers each sync with the next scripted reply. */
function scripted(/** @type {any[]} */ replies) {
  /** @type {string[]} */
  const calls = [];
  return {
    calls,
    qbt: { call: async (/** @type {string} */ endpoint) => { calls.push(endpoint); return replies.shift(); } },
  };
}

test('torrent sync: a full list first, then only the changes merged in', async () => {
  let time = 0;
  const fake = scripted([
    { rid: 1, full_update: true, torrents: { aa: { name: 'Old', added_on: 1, progress: 1, state: 'stalledUP' }, bb: { name: 'New', added_on: 2, progress: 0.2, state: 'downloading' } } },
    { rid: 2, torrents: { bb: { progress: 0.5 } } },
    { rid: 3, torrents: { cc: { name: 'Newest', added_on: 3, progress: 0, state: 'metaDL' } }, torrents_removed: ['aa'] },
  ]);
  const sync = createTorrentSync({ qbt: fake.qbt, now: () => time });

  const first = await sync.list();
  assert.deepEqual(first.map((t) => t.hash), ['bb', 'aa'], 'newest first, hash filled in from the key');
  assert.deepEqual((await sync.completed()).map((t) => t.hash), ['aa']);
  assert.equal(fake.calls.length, 1, 'callers within a second share one sync');

  time = 1000;
  const second = await sync.list();
  assert.equal(second.find((t) => t.hash === 'bb')?.progress, 0.5);
  assert.equal(second.find((t) => t.hash === 'bb')?.name, 'New', 'fields not in the change are kept');

  time = 2000;
  assert.deepEqual((await sync.list()).map((t) => t.hash), ['cc', 'bb']);
  assert.deepEqual(fake.calls, ['/api/v2/sync/maindata?rid=0', '/api/v2/sync/maindata?rid=1', '/api/v2/sync/maindata?rid=2']);
});

test('torrent sync: a full update replaces the list, markStale forces a sync, a bad answer starts over', async () => {
  const fake = scripted([
    { rid: 5, full_update: true, torrents: { aa: { added_on: 1 } } },
    { rid: 9, full_update: true, torrents: { dd: { added_on: 4 } } },
    'Forbidden',
    { rid: 1, full_update: true, torrents: {} },
  ]);
  const sync = createTorrentSync({ qbt: fake.qbt, now: () => 0 });
  await sync.list();
  sync.markStale();
  assert.deepEqual((await sync.list()).map((t) => t.hash), ['dd'], 'qBittorrent restarted: nothing old lingers');
  sync.markStale();
  await assert.rejects(sync.list(), /did not return/);
  await sync.list();
  assert.equal(fake.calls.at(-1), '/api/v2/sync/maindata?rid=0');
});
