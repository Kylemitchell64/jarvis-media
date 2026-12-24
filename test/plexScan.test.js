'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
