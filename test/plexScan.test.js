'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPlexScanner } = require('../src/plexScan');

test('plex scanner: scans the folder of a download that finished after the last library scan, once', async () => {
  /** @type {string[]} */
  const refreshed = [];
  const plex = {
    json: async () => ({
      Directory: [
        { key: '1', scannedAt: 1000, Location: [{ path: 'C:\\Users\\owner\\Videos\\Movies' }] },
        { key: '2', scannedAt: 1000, Location: [{ path: 'C:\\Users\\owner\\Videos\\TV Shows' }] },
      ],
    }),
    raw: async (/** @type {string} */ endpoint) => {
      refreshed.push(endpoint);
      return new Response('', { status: 200 });
    },
  };
  const torrents = [
    { hash: 'new', name: 'Sinners', save_path: 'C:\\Users\\owner\\Videos\\Movies\\Unsorted\\Need To Watch\\', completion_on: 2000 },
    { hash: 'old', name: 'Old one', save_path: 'C:\\Users\\owner\\Videos\\Movies\\Unsorted\\Need To Watch\\', completion_on: 500 },
    { hash: 'elsewhere', name: 'Not in Plex', save_path: 'D:\\Downloads\\', completion_on: 3000 },
  ];
  const qbt = { call: async () => torrents };
  const scanner = createPlexScanner({ plex: /** @type {any} */ (plex), qbt: /** @type {any} */ (qbt), now: () => 0 });

  await scanner.checkFinished();
  assert.deepEqual(refreshed, [
    `/library/sections/1/refresh?path=${encodeURIComponent('C:\\Users\\owner\\Videos\\Movies\\Unsorted\\Need To Watch\\')}`,
  ]);
  await scanner.checkFinished(); // already handled: no second scan
  assert.equal(refreshed.length, 1);

  assert.equal(await scanner.scanFolder('D:\\Downloads', 'test'), false, 'outside every library');
  assert.equal(await scanner.scanAll(), 2);
  assert.deepEqual(refreshed.slice(1), ['/library/sections/1/refresh', '/library/sections/2/refresh']);
});

test('plex scanner: a file that lands just after a scan of its folder gets one more scan', async () => {
  let clock = 0;
  let scans = 0;
  /** @type {(() => void)[]} */
  const timers = [];
  const plex = {
    json: async () => ({ Directory: [{ key: '1', scannedAt: 1, Location: [{ path: 'C:\\TV' }] }] }),
    raw: async () => { scans += 1; return new Response('', { status: 200 }); },
  };
  const scanner = createPlexScanner({ plex: /** @type {any} */ (plex), qbt: /** @type {any} */ ({}), now: () => clock, later: (fn) => timers.push(fn) });
  await scanner.scanFolder('C:\\TV\\Show', 'first');
  await scanner.scanFolder('C:\\TV\\Show', 'second');
  await scanner.scanFolder('C:\\TV\\Show', 'third');
  assert.equal(scans, 1);
  assert.equal(timers.length, 1, 'one more scan for both');
  clock = 30_000;
  timers[0]();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(scans, 2);
});

test('plex scanner: a scan for something new is not lost among those for what was there', async () => {
  let clock = 0;
  /** @type {(() => void)[]} */
  const timers = [];
  /** @type {boolean[]} */
  const told = [];
  const plex = {
    json: async () => ({ Directory: [{ key: '1', scannedAt: 1, Location: [{ path: 'C:\\TV' }] }] }),
    raw: async () => new Response('', { status: 200 }),
  };
  const scanner = createPlexScanner({ plex: /** @type {any} */ (plex), qbt: /** @type {any} */ ({}), now: () => clock, later: (fn) => timers.push(fn), onFolder: (_folder, added) => told.push(added) });
  const later = async () => { clock += 30_000; timers.shift()?.(); await new Promise((r) => { setTimeout(r, 5); }); };
  await scanner.scanFolder('C:\\TV\\Show', 'captions', false);
  await scanner.scanFolder('C:\\TV\\Show', 'captions', false);
  await later();
  assert.deepEqual(told, [false, false]);
  await scanner.scanFolder('C:\\TV\\Show', 'captions', false);
  await scanner.scanFolder('C:\\TV\\Show', 'a new episode');
  await scanner.scanFolder('C:\\TV\\Show', 'captions', false);
  await later();
  assert.deepEqual(told, [false, false, true]);
});

test('plex scanner: a download added again is scanned again', async () => {
  let clock = 0;
  let scans = 0;
  const plex = {
    json: async () => ({ Directory: [{ key: '1', scannedAt: 1, Location: [{ path: 'C:\\TV' }] }] }),
    raw: async () => { scans += 1; return new Response('', { status: 200 }); },
  };
  const qbt = { call: async () => [{ hash: 'h', name: 'x', save_path: 'C:\\TV\\x', completion_on: 5 }] };
  const scanner = createPlexScanner({ plex: /** @type {any} */ (plex), qbt: /** @type {any} */ (qbt), now: () => clock });
  await scanner.checkFinished();
  clock = 60_000;
  await scanner.checkFinished();
  assert.equal(scans, 1);
  scanner.forget('h');
  await scanner.checkFinished();
  assert.equal(scans, 2);
});

/** A scanner over C:\\TV, with a clock to move. @param {any[]} torrents @param {object} [more] */
function overTv(torrents, more = {}) {
  const state = { clock: 1_000_000, scannedAt: 1, up: true, /** @type {string[]} */ scans: [] };
  const plex = {
    json: async () => ({ Directory: [{ key: '1', scannedAt: state.scannedAt, Location: [{ path: 'C:\\TV' }] }] }),
    raw: async (/** @type {string} */ p) => {
      if (!state.up) throw new Error('down');
      state.scans.push(decodeURIComponent(p.split('path=')[1]));
      return new Response('', { status: 200 });
    },
  };
  const make = () => createPlexScanner({ plex: /** @type {any} */ (plex), qbt: /** @type {any} */ ({ call: async () => torrents }), now: () => state.clock, later: () => undefined, ...more });
  return { state, make };
}

test('plex scanner: a download that waits for a second scan of its folder is not written off', async () => {
  const torrents = [1, 2].map((n) => ({ hash: `h${n}`, name: `E0${n}`, save_path: 'C:\\TV\\Show\\Season 01', completion_on: 5 }));
  const { state, make } = overTv(torrents);
  const scanner = make();
  await scanner.checkFinished();
  assert.equal(scanner.isHandled('h1'), true);
  assert.equal(scanner.isHandled('h2'), false, 'a restart now must not lose it');
  state.clock += 60_000;
  await scanner.checkFinished();
  assert.equal(scanner.isHandled('h2'), true);
  assert.equal(state.scans.length, 2);
});

test('plex scanner: a scan of one folder does not make a download in another look done', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const handledFile = path.join(dir, 'scanned.json');
  fs.writeFileSync(handledFile, '["earlier"]');
  const { state, make } = overTv([{ hash: 'b', name: 'B', save_path: 'C:\\TV\\B', completion_on: 100 }], { handledFile });
  state.scannedAt = 200; // Plex scanned another folder of this library since
  await make().checkFinished();
  assert.deepEqual(state.scans, ['C:\\TV\\B']);
});

test('plex scanner: a release folder that ends like a file is scanned itself', async () => {
  const root = 'C:\\TV';
  const { state, make } = overTv([
    { hash: 'a', name: 'a', save_path: root, content_path: `${root}\\Film.2019.1080p.BluRay.x264`, completion_on: 5 },
    { hash: 'b', name: 'b', save_path: `${root}\\Sub`, content_path: `${root}\\Sub\\Film.mkv`, completion_on: 5 },
  ]);
  await make().checkFinished();
  assert.deepEqual(state.scans, [`${root}\\Film.2019.1080p.BluRay.x264`, `${root}\\Sub`]);
});
