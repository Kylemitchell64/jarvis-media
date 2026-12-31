'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json, text } = require('./helpers');
const { createFirstDrive } = require('../src/firstDrive');

const GB = 1024 ** 3;
const isQbt = (/** @type {{ url: URL }} */ call) => call.url.port === '8080';

/** @param {import('node:test').TestContext} t @param {{ freeGB?: number }} [options] */
function setUp(t, { freeGB = 50 } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-first-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = path.join(base, 'ssd', 'media');
  const home = { movie: path.join(base, 'own', 'movies'), tv: path.join(base, 'own', 'tv') };
  for (const d of [path.join(folder, 'movies'), path.join(folder, 'tv'), home.movie, home.tv]) fs.mkdirSync(d, { recursive: true });
  const state = { freeGB, clock: 1e12, refuse: false, /** @type {any[]} */ list: [], /** @type {string[][]} */ moves: [], /** @type {string[]} */ other: [], changes: 0, /** @type {string[]} */ rescued: [] };
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      if (endpoint.startsWith('/api/v2/torrents/info')) return state.list;
      if (endpoint === '/api/v2/app/defaultSavePath') return home.movie;
      if (endpoint === '/api/v2/app/preferences') return { temp_path_enabled: true, temp_path: path.join(base, 'own', 'incomplete') };
      const form = new URLSearchParams(options.body);
      if (endpoint !== '/api/v2/torrents/setLocation') {
        state.other.push(`${endpoint.split('/').pop()} ${form.get('hashes') || form.get('id')}${form.get('path') ? ` ${path.relative(base, String(form.get('path')))}` : ''}`);
        return '';
      }
      const [hash, to] = [String(form.get('hashes')), String(form.get('location'))];
      state.moves.push([hash, to]);
      if (state.refuse) return 'Cannot make save path';
      state.list.find((x) => x.hash === hash).save_path = to;
      return '';
    },
  };
  const drive = createFirstDrive({
    folder, keepFreeGB: 5, qbt, tvFolder: async () => home.tv, tag: 'jarvis', notTag: 'check', now: () => state.clock,
    onChange: () => { state.changes += 1; },
    onRescued: (hash) => state.rescued.push(hash),
    statfs: async () => ({ bavail: state.freeGB * 1024, blocks: 60 * 1024, bsize: 1024 ** 2 }),
  });
  const unplug = () => fs.renameSync(folder, `${folder}-away`);
  const plugIn = () => fs.renameSync(`${folder}-away`, folder);
  /** @param {string} hash @param {string} save @param {number} gb @param {object} [more] */
  const add = (hash, save, gb, more = {}) => state.list.push({ hash, name: hash, tags: 'jarvis', save_path: save, content_path: path.join(base, 'incomplete', hash), size: gb * GB, amount_left: gb * GB, completed: 0, progress: 0, state: 'downloading', added_on: state.list.length + 1, ...more });
  return { state, drive, home, unplug, plugIn, add };
}

test('extra drive: takes what fits, and nothing when it is full or away', async (t) => {
  const { drive, state, add, unplug } = setUp(t);
  assert.equal(await drive.takes(45 * GB, []), true);
  assert.equal(await drive.takes(46 * GB, []), false, '5 GB stays free');
  add('a', drive.movies, 30);
  assert.equal(await drive.takes(20 * GB, state.list), false, 'what is on its way there counts');
  unplug();
  assert.equal(await drive.takes(1, []), false);
  assert.equal(await drive.space(), null);
});

test('extra drive: one that hangs is asked once, however often somebody wants to know', async (t) => {
  const { drive: there } = setUp(t);
  let calls = 0;
  /** @type {(value: any) => void} */
  let answer = () => undefined;
  const drive = createFirstDrive({
    folder: path.dirname(there.movies), qbt: { call: async () => [] }, tvFolder: async () => null, tag: 'jarvis', timeoutMs: 250,
    statfs: () => { calls += 1; return new Promise((resolve) => { answer = resolve; }); },
  });
  assert.deepEqual(await Promise.all([drive.look(), drive.look(), drive.space()]), [undefined, undefined, null]);
  for (let i = 0; i < 3; i++) await drive.check();
  assert.equal(await drive.space(), null);
  assert.equal(await drive.takes(1, []), false);
  assert.equal(calls, 1);
  assert.equal(drive.away(), false, 'too busy is not gone');

  const size = { bavail: 10, blocks: 20, bsize: GB };
  answer(size); // the late answer is old: the drive is asked again
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const next = drive.space();
  while (calls < 2) await new Promise((resolve) => { setImmediate(resolve); });
  answer(size);
  assert.deepEqual(await next, { free: 10 * GB, total: 20 * GB });
});

test('extra drive: off without a folder', async () => {
  const drive = createFirstDrive({ folder: '', qbt: { call: async () => assert.fail('not asked') }, tvFolder: async () => null, tag: 'jarvis' });
  assert.equal(drive.enabled, false);
  assert.equal(drive.holds('/anything'), false);
  await drive.check();
});

test('extra drive: one that turns out too big goes home, and what is made at home stays there until it is done', async (t) => {
  const { drive, state, add, home } = setUp(t);
  add('big', drive.movies, 48);
  add('show', path.join(home.tv, 'Show', 'Season 01'), 10);
  add('begun', home.movie, 2, { completed: GB });
  await drive.check();
  assert.deepEqual(state.moves, [['big', home.movie]]);
  assert.deepEqual(state.other, [`setDownloadPath big ${path.join('own', 'incomplete')}`]);
  await drive.check();
  assert.equal(state.moves.length, 1, 'nothing more to change');
});

test('extra drive: downloads together never take more than there is', async (t) => {
  const { drive, state, add, home } = setUp(t);
  add('one', drive.movies, 30);
  add('two', drive.movies, 30);
  await drive.check();
  assert.deepEqual(state.moves, [['two', home.movie]]);
});

test('extra drive: one that has begun may use the reserve, and goes on at home when the drive is full', async (t) => {
  const { drive, state, add, home } = setUp(t, { freeGB: 4 });
  add('film', drive.movies, 10, { completed: 7 * GB, amount_left: 3 * GB });
  await drive.check();
  assert.deepEqual(state.moves, []);
  state.freeGB = 0;
  state.list[0].state = 'error';
  await drive.check();
  assert.deepEqual(state.moves, [['film', home.movie]]);
  assert.ok(state.other.includes('start film'));
});

test('extra drive: pulled out, unfinished downloads start over at home, and a paused one stays paused', async (t) => {
  const { drive, state, add, home, unplug, plugIn } = setUp(t);
  const season = path.join('Show', 'Season 02');
  add('film', path.join(drive.tv, season), 4, { completed: GB, state: 'error' });
  add('paused', drive.movies, 4, { completed: GB, state: 'stoppedDL' });
  add('nosize', drive.movies, 0, { state: 'metaDL' });
  await drive.check();
  unplug();
  await drive.check();
  assert.equal(drive.away(), true);
  assert.equal(state.changes, 1);
  assert.deepEqual(state.moves, [['film', path.join(home.tv, season)], ['paused', home.movie], ['nosize', home.movie]]);
  assert.deepEqual(state.other.filter((x) => !x.startsWith('setDownloadPath')), ['recheck film', 'start film', 'recheck paused', 'start nosize']);
  plugIn();
  await drive.check();
  assert.equal(drive.away(), false);
  assert.equal(state.changes, 2);
});

test('extra drive: one that was just finished but not in its folder yet starts over, and Plex is asked again', async (t) => {
  const { drive, state, add, home, unplug } = setUp(t);
  add('done', drive.movies, 4, { progress: 1, state: 'stalledUP' });
  unplug();
  await drive.check();
  assert.equal(state.moves.length, 0, 'it may be on its way');
  await drive.check();
  assert.deepEqual(state.moves, [['done', home.movie]]);
  assert.deepEqual(state.rescued, ['done']);
});

test('extra drive: finished files on the drive, moving ones and other people\'s downloads are left alone', async (t) => {
  const { drive, state, add, home, unplug } = setUp(t);
  add('there', drive.movies, 4, { progress: 1, state: 'stoppedUP', content_path: path.join(drive.movies, 'f.mkv') });
  add('moving', drive.movies, 4, { progress: 1, state: 'moving' });
  add('untagged', home.movie, 4, { tags: '' });
  add('probe', home.movie, 4, { tags: 'jarvis, check' });
  add('chosen', path.join(home.movie, 'Kids'), 4);
  add('elsewhere', path.join(path.dirname(home.movie), 'other'), 4);
  for (let i = 0; i < 3; i++) await drive.check();
  unplug();
  for (let i = 0; i < 3; i++) await drive.check();
  assert.deepEqual(state.moves, []);
});

test('extra drive: a folder qBittorrent refuses is not asked for every time', async (t) => {
  const { drive, state, add } = setUp(t);
  state.refuse = true;
  add('film', drive.movies, 48);
  await drive.check();
  await drive.check();
  assert.equal(state.moves.length, 1);
  state.clock += 11 * 60 * 1000;
  await drive.check();
  assert.equal(state.moves.length, 2);
});

test('add: downloads are made on this computer, and straight on the extra drive, in order, only without room here', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-first-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const media = path.join(base, 'media');
  const own = path.join(base, 'own-tv');
  for (const d of [path.join(media, 'movies'), path.join(media, 'tv'), own]) fs.mkdirSync(d, { recursive: true });
  /** @type {URLSearchParams[]} */
  const added = [];
  const link = (/** @type {number} */ n) => `magnet:?xt=urn:btih:${String(n).repeat(40)}`;
  let freeGB = 500;
  const app = await startApp({
    statfs: async (/** @type {any} */ dir) => ({ bavail: (String(dir).startsWith(media) ? 50 : freeGB) * 1024, blocks: 1000 * 1024, bsize: 1024 ** 2 }),
    env: { FIRST_DRIVE_FOLDER: media, TV_DOWNLOAD_FOLDER: own },
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [1, 2, 3, 4].map((n) => ({ fileName: `Show ${n} S01 1080p`, fileSize: 1e9, nbSeeders: 100, fileUrl: link(n) })) });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        added.push(new URLSearchParams(call.body));
        return json({ success_count: 1, failure_count: 0, pending_count: 0 });
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((form) => ({ hash: String(form.get('urls')).slice(-40), tags: 'jarvis' })));
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const add = async (/** @type {number} */ n, /** @type {string} */ mediaType) => {
    const res = await app.api('/api/library/add', { method: 'POST', body: { url: link(n), title: `Show ${n}`, mediaType, releaseName: `Show ${n} S01 1080p` } });
    assert.equal(res.data.success, true, JSON.stringify(res.data));
    return Object.fromEntries(added[added.length - 1]);
  };
  const here = await add(4, 'tv');
  assert.equal(here.savepath, path.join(own, 'Show 4', 'Season 01'));
  assert.equal(here.downloadPath, undefined);
  freeGB = 1;
  const film = await add(1, 'movie');
  assert.equal(film.savepath, path.join(media, 'movies'));
  assert.equal(film.downloadPath, path.join(media, 'incomplete'));
  assert.deepEqual([film.useDownloadPath, film.sequentialDownload, film.autoTMM], ['true', 'true', 'false']);
  assert.equal((await add(2, 'tv')).savepath, path.join(media, 'tv', 'Show 2', 'Season 01'));
  const { extraGB, extraTotalGB } = (await app.api('/api/disk')).data;
  assert.match(extraGB, /^\d+\.\d$/);
  assert.ok(Number(extraTotalGB) >= Number(extraGB), 'the size of the extra drive is told too');
  fs.rmSync(media, { recursive: true });
  freeGB = 500;
  const home = await add(3, 'tv');
  assert.equal(home.savepath, path.join(own, 'Show 3', 'Season 01'));
  assert.equal(home.downloadPath, undefined);
  assert.equal((await app.api('/api/disk')).data.extraGB, undefined);
});
