'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json } = require('./helpers');
const { createDriveMover, copyInOrder } = require('../src/driveMover');

const GB = 1024 ** 3;
const SHOW = '900';

/** A show with two episodes on this computer (the first with subtitles) and one on another. @param {import('node:test').TestContext} t */
function setUp(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-move-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [own, other, ssd] = ['own', 'other', 'ssd'].map((d) => path.join(base, d));
  const tv = path.join(ssd, 'tv');
  const season = path.join('Show', 'Season 01');
  for (const [root, name] of [[own, 'e1.mkv'], [own, 'e1.en.srt'], [own, 'e2.mkv'], [other, 'e3.mkv']]) {
    fs.mkdirSync(path.join(root, season), { recursive: true });
    fs.writeFileSync(path.join(root, season, name), `content of ${name}`);
  }
  for (const d of [tv, path.join(ssd, 'movies')]) fs.mkdirSync(d, { recursive: true });
  const s = {
    clock: 1e12, away: false, watching: false, free: 50 * GB, lists: true,
    inPlex: /** @type {string[]} */ ([]), inJellyfin: /** @type {string[]} */ ([]), torrents: /** @type {any[]} */ ([]),
    deleted: /** @type {string[]} */ ([]), scans: /** @type {string[]} */ ([]), copy: copyInOrder,
  };
  const make = () => createDriveMover({
    drive: {
      enabled: true, tv, movies: path.join(ssd, 'movies'), incomplete: path.join(ssd, 'incomplete'), keepFreeGB: 5,
      holds: (f) => f.startsWith(ssd + path.sep), look: async () => (s.away ? null : { free: s.free, total: 60 * GB }),
    },
    now: () => s.clock, dataFile: path.join(base, 'backups.json'),
    downloads: async () => s.torrents, idle: async () => !s.watching,
    watchedElsewhere: async () => new Set(s.inJellyfin.map((f) => path.join(base, f))),
    isElsewhere: (f) => f.startsWith(other + path.sep),
    // Plex lists every copy that is there as a version of its episode.
    libraries: async () => [{
      kind: 'tv', roots: [own, other, tv],
      items: ['e1.mkv', 'e2.mkv', 'e3.mkv'].map((name, i) => ({
        ratingKey: String(i + 1), title: name, grandparentTitle: 'Show', grandparentGuid: 'plex://show/x', grandparentRatingKey: SHOW, viewCount: s.inPlex.includes(name) ? 1 : 0,
        Media: [own, other, ...(s.lists ? [tv] : [])].map((root, m) => ({ id: 10 * (i + 1) + m, Part: [{ file: path.join(root, season, name) }] })).filter((m) => fs.existsSync(m.Part[0].file)),
      })),
    }],
    deleteItem: async (key) => {
      s.deleted.push(key);
      fs.rmSync(path.join(own, season, `e${key[0]}.mkv`));
      return new Response('');
    },
    scanFolder: async (folder) => { s.scans.push(path.relative(base, folder)); },
    copy: (from, to) => s.copy(from, to),
  });
  const list = (/** @type {string} */ root) => (fs.existsSync(path.join(root, season)) ? fs.readdirSync(path.join(root, season)).sort() : []);
  const parts = () => (fs.existsSync(path.join(ssd, 'incomplete')) ? fs.readdirSync(path.join(ssd, 'incomplete')) : []);
  return { s, make, list, parts, own, other, tv, season };
}

test('back up: only what was watched of a chosen title, and what was on this computer leaves it', async (t) => {
  const { s, make, list, parts, own, other, tv, season } = setUp(t);
  const mover = make();
  s.inPlex = ['e1.mkv', 'e3.mkv'];
  await mover.check();
  assert.deepEqual(list(tv), [], 'not chosen');
  assert.equal((await mover.choose(SHOW, true)).on, true);
  await mover.check();
  assert.deepEqual(list(tv), ['e1.en.srt', 'e1.mkv', 'e3.mkv']);
  assert.equal(fs.readFileSync(path.join(tv, season, 'e1.mkv'), 'utf8'), 'content of e1.mkv');
  assert.deepEqual(s.scans, [path.join('ssd', 'tv', season), path.join('ssd', 'tv', season)]);
  await mover.check();
  assert.deepEqual(s.deleted, ['1/media/10'], 'only the version here');
  assert.deepEqual([list(own), list(other), parts()], [['e2.mkv'], ['e3.mkv'], []]);
  const { copied, total, watched } = await mover.status(SHOW);
  assert.deepEqual([copied, total, watched], [2, 3, 2]);

  s.inJellyfin = [path.join('own', season, 'e2.mkv')];
  await mover.check();
  await mover.check();
  assert.deepEqual([list(own), list(tv)], [[], ['e1.en.srt', 'e1.mkv', 'e2.mkv', 'e3.mkv']]);
  assert.equal(fs.existsSync(path.join(own, 'Show')), false, 'its empty folders go');
  assert.equal(fs.existsSync(own), true);
});

test('back up: waits for the drive, for room, for qBittorrent and while somebody watches, also after a restart', async (t) => {
  const { s, make, list, own, tv, season } = setUp(t);
  s.inPlex = ['e1.mkv'];
  s.watching = true;
  await make().choose(SHOW, true);
  const mover = make();
  await mover.check();
  s.watching = false;
  s.away = true;
  await mover.check();
  s.away = false;
  s.free = 5 * GB;
  await mover.check();
  s.free = 50 * GB;
  s.torrents = [{ content_path: path.join(own, season) }];
  await mover.check();
  assert.deepEqual(list(tv), []);
  s.torrents = [];
  await mover.check();
  assert.deepEqual(list(tv), ['e1.en.srt', 'e1.mkv']);
});

test('back up: somebody starts watching halfway, or the copy differs: nothing is left there', async (t) => {
  const { s, make, list, parts, own, tv } = setUp(t);
  s.inPlex = ['e1.mkv'];
  s.copy = async (from, to) => { s.watching = true; return copyInOrder(from, to); };
  const mover = make();
  await mover.choose(SHOW, true);
  await mover.check();
  assert.deepEqual([list(tv), parts()], [[], []]);

  let copies = 0;
  s.watching = false;
  s.copy = async (from, to) => {
    copies += 1;
    const sum = await copyInOrder(from, to);
    fs.writeFileSync(to, 'content of e1.mkX');
    return sum;
  };
  await mover.check();
  await mover.check();
  assert.equal(copies, 2, 'the film and its subtitles once, not again right away');
  assert.deepEqual([list(tv), parts(), list(own).length, s.deleted], [[], [], 3, []]);
});

test('back up: the copy here stays until Plex lists the other one, and it is not made twice', async (t) => {
  const { s, make, list, own } = setUp(t);
  s.inPlex = ['e1.mkv'];
  s.lists = false;
  let copies = 0;
  s.copy = (from, to) => { copies += 1; return copyInOrder(from, to); };
  const mover = make();
  await mover.choose(SHOW, true);
  for (let i = 0; i < 3; i++) await mover.check();
  assert.deepEqual([copies, list(own).length, s.deleted], [2, 3, []]);
});

test('back up: never writes over a file, never takes one away for a copy Jarvis did not make, and does not bring back a deleted one', async (t) => {
  const { s, make, list, own, tv, season } = setUp(t);
  s.inPlex = ['e2.mkv', 'e3.mkv'];
  fs.mkdirSync(path.join(tv, season), { recursive: true });
  fs.writeFileSync(path.join(tv, season, 'e2.mkv'), 'older');
  const mover = make();
  await mover.choose(SHOW, true);
  await mover.check();
  await mover.check();
  assert.equal(fs.readFileSync(path.join(tv, season, 'e2.mkv'), 'utf8'), 'older');
  assert.deepEqual([list(own).includes('e2.mkv'), s.deleted], [true, []]);
  fs.rmSync(path.join(tv, season, 'e3.mkv'));
  await mover.check();
  assert.deepEqual(list(tv), ['e2.mkv']);
  await mover.choose(SHOW, false);
  await mover.choose(SHOW, true);
  await mover.check();
  assert.deepEqual(list(tv), ['e2.mkv', 'e3.mkv'], 'asked for again');
});

test('back up: the page can ask and choose, and there is no button without a drive', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-move-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const d of ['movies', 'tv']) fs.mkdirSync(path.join(base, d));
  const upstream = (/** @type {{ url: URL }} */ call) => {
    if (call.url.port !== '32400') return undefined;
    if (call.url.pathname === '/library/sections') return json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', Location: [{ path: '/own' }] }] } });
    if (call.url.pathname === '/library/sections/1/all') return json({ MediaContainer: { Metadata: [{ ratingKey: '5', guid: 'plex://movie/a', title: 'Heat', viewCount: 1, Media: [{ id: 1, Part: [{ file: '/own/heat.mkv' }] }] }] } });
    return json({ MediaContainer: { size: 1, Metadata: [{}] } });
  };
  const app = await startApp({ env: { FIRST_DRIVE_FOLDER: base }, upstream });
  t.after(app.close);
  assert.deepEqual((await app.api('/api/drive/backup/5')).data, { enabled: true, title: 'Heat', on: false, total: 1, copied: 0, watched: 1, copying: '', connected: true, note: '' });
  assert.equal((await app.api('/api/drive/backup/5', { method: 'POST', body: { on: true } })).data.note, 'copied while nobody is watching');
  assert.equal((await app.api('/api/drive/backup/5')).data.on, true);
  assert.equal((await app.api('/api/drive/backup/6')).status, 404);
  assert.equal((await app.api('/api/drive/backup/5', { method: 'POST', body: {} })).status, 400);
  const without = await startApp({ upstream });
  t.after(without.close);
  assert.deepEqual((await without.api('/api/drive/backup/5')).data, { enabled: false });
});
