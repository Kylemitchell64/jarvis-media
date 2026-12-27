'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFirstDrive } = require('../src/firstDrive');

const GB = 1024 ** 3;

/** @param {import('node:test').TestContext} t @param {{ freeGB?: number }} [options] */
function setUp(t, { freeGB = 50 } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-first-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = path.join(base, 'ssd', 'media');
  const home = { movie: path.join(base, 'own', 'movies'), tv: path.join(base, 'own', 'tv') };
  for (const d of [path.join(folder, 'movies'), path.join(folder, 'tv'), home.movie, home.tv]) fs.mkdirSync(d, { recursive: true });
  const state = { freeGB, clock: 1e12, refuse: false, /** @type {any[]} */ list: [], /** @type {string[][]} */ moves: [], /** @type {string[]} */ rescued: [] };
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      if (endpoint.startsWith('/api/v2/torrents/info')) return state.list;
      if (endpoint === '/api/v2/app/defaultSavePath') return home.movie;
      assert.equal(endpoint, '/api/v2/torrents/setLocation');
      const form = new URLSearchParams(options.body);
      const [hash, to] = [String(form.get('hashes')), String(form.get('location'))];
      state.moves.push([hash, to]);
      if (state.refuse) return 'Cannot make save path';
      state.list.find((x) => x.hash === hash).save_path = to;
      return '';
    },
  };
  const drive = createFirstDrive({
    folder, keepFreeGB: 5, qbt, tvFolder: async () => home.tv, tag: 'jarvis', notTag: 'check', now: () => state.clock,
    onRescued: (hash) => state.rescued.push(hash),
    statfs: async () => ({ bavail: state.freeGB * 1024, blocks: 60 * 1024, bsize: 1024 ** 2 }),
  });
  const unplug = () => fs.renameSync(folder, `${folder}-away`);
  const plugIn = () => fs.renameSync(`${folder}-away`, folder);
  /** @param {string} hash @param {string} save @param {number} gb @param {object} [more] */
  const add = (hash, save, gb, more = {}) => state.list.push({ hash, name: hash, tags: 'jarvis', save_path: save, content_path: path.join(base, 'incomplete', hash), size: gb * GB, progress: 0.1, state: 'downloading', added_on: state.list.length + 1, ...more });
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

test('extra drive: off without a folder', async () => {
  const drive = createFirstDrive({ folder: '', qbt: { call: async () => assert.fail('not asked') }, tvFolder: async () => null, tag: 'jarvis' });
  assert.equal(drive.enabled, false);
  assert.equal(drive.holds('/anything'), false);
  await drive.check();
});

test('extra drive: a download that turns out too big goes home, one that fits goes to the drive', async (t) => {
  const { drive, state, add, home } = setUp(t);
  add('big', drive.movies, 48);
  add('show', path.join(home.tv, 'Show', 'Season 01'), 10);
  await drive.check();
  assert.deepEqual(state.moves, [['big', home.movie], ['show', path.join(drive.tv, 'Show', 'Season 01')]]);
  await drive.check();
  assert.equal(state.moves.length, 2, 'nothing more to change');
});

test('extra drive: downloads together never take more than there is', async (t) => {
  const { drive, state, add, home } = setUp(t);
  add('one', home.movie, 25);
  add('two', home.movie, 25);
  await drive.check();
  assert.deepEqual(state.moves, [['one', drive.movies]]);
});

test('extra drive: unplugged sends unfinished downloads home, plugged in brings them back', async (t) => {
  const { drive, state, add, home, unplug, plugIn } = setUp(t);
  add('film', drive.movies, 4);
  add('nosize', drive.movies, 0);
  unplug();
  await drive.check();
  assert.deepEqual(state.moves, [['film', home.movie], ['nosize', home.movie]]);
  plugIn();
  await drive.check();
  assert.deepEqual(state.moves.slice(2), [['film', drive.movies]]);
});

test('extra drive: a finished download whose move failed goes home, and Plex is asked again', async (t) => {
  const { drive, state, add, home, unplug } = setUp(t);
  const season = path.join('Show', 'Season 02');
  add('done', path.join(drive.tv, season), 4, { progress: 1, state: 'stalledUP' });
  unplug();
  await drive.check();
  assert.equal(state.moves.length, 0, 'it may be about to move');
  await drive.check();
  assert.deepEqual(state.moves, [['done', path.join(home.tv, season)]]);
  await drive.check();
  assert.deepEqual(state.rescued, [], 'not there yet');
  state.list[0].content_path = path.join(home.tv, season, 'e1.mkv');
  await drive.check();
  assert.deepEqual(state.rescued, ['done']);
  await drive.check();
  assert.equal(state.moves.length, 1);
  assert.equal(state.rescued.length, 1);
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
  const { drive, state, add, home } = setUp(t);
  state.refuse = true;
  add('film', home.movie, 4);
  await drive.check();
  await drive.check();
  assert.equal(state.moves.length, 1);
  state.clock += 11 * 60 * 1000;
  await drive.check();
  assert.equal(state.moves.length, 2);
});
