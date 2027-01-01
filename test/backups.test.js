'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json } = require('./helpers');
const { createBackups } = require('../src/backups');
const { copyChecked, writeChecked, mountOf } = require('../src/fileCopy');

const GB = 1024 ** 3;
const SHOW = '900';

/** What is finished from now on goes there, and leaves this computer's own disk. @param {ReturnType<typeof createBackups>} mover */
async function afterWatching(mover, to = 'drive') {
  await mover.useDrive(to);
  await mover.check();
  await mover.setOptions({ auto: true, freeUp: true });
}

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
    told: /** @type {string[]} */ ([]), busy: false, ownFree: 70 * GB, deskOn: true, deskNew: true, sent: /** @type {string[]} */ ([]), answers: /** @type {any[]} */ ([]),
    finishedAt: 1e12, clock: 1e12, away: false, watching: false, free: 50 * GB, lists: true,
    inPlex: /** @type {string[]} */ ([]), inJellyfin: /** @type {string[]} */ ([]), torrents: /** @type {any[]} */ ([]),
    deleted: /** @type {string[]} */ ([]), scans: /** @type {string[]} */ ([]), copy: copyChecked,
  };
  const make = () => createBackups({
    places: async () => [
      { id: 'this', name: 'Here (internal)', how: 'direct', online: true, receives: true, free: s.ownFree, keep: 10 * GB, movies: own, tv: own, incomplete: path.join(base, 'moving') },
      { id: 'drive', name: 'Here (external)', how: 'direct', online: !s.away, busy: s.busy, receives: true, free: s.free, keep: 5 * GB, tv, movies: path.join(ssd, 'movies'), incomplete: path.join(ssd, 'incomplete') },
      { id: 'desk', name: 'Desk', how: 'network', online: s.deskOn, receives: s.deskNew, free: 200 * GB, keep: 10 * GB },
    ],
    placeOf: (f) => (f.startsWith(ssd + path.sep) ? 'drive' : f.startsWith(other + path.sep) ? 'desk' : 'this'),
    send: async (id, file) => { s.sent.push(`${id} ${file.kind} ${file.path.join('/')} ${file.size}`); return s.answers.shift() || { state: 'done' }; },
    sleep: async () => undefined,
    now: () => s.clock, dataFile: path.join(base, 'backups.json'),
    downloads: async () => s.torrents, idle: async () => !s.watching,
    watchedElsewhere: async () => new Set(s.inJellyfin.map((f) => path.join(base, f))),
    // Plex lists every copy that is there as a version of its episode.
    libraries: async () => [{
      kind: 'tv', roots: [own, other, tv],
      items: ['e1.mkv', 'e2.mkv', 'e3.mkv'].map((name, i) => ({
        ratingKey: String(i + 1), title: name, grandparentTitle: 'Show', grandparentGuid: 'plex://show/x', grandparentRatingKey: SHOW, viewCount: s.inPlex.includes(name) ? 1 : 0, lastViewedAt: s.finishedAt / 1000,
        Media: [own, other, ...(s.lists ? [tv] : [])].map((root, m) => ({ id: 10 * (i + 1) + m, Part: [{ file: path.join(root, season, name), size: 2 * GB }] })).filter((m) => fs.existsSync(m.Part[0].file)),
      })),
    }],
    deleteItem: async (key) => {
      s.deleted.push(key);
      fs.rmSync(path.join(own, season, `e${key[0]}.mkv`));
      return new Response('');
    },
    notify: (text) => { s.told.push(text); },
    scanFolder: async (folder) => { s.scans.push(path.relative(base, folder)); },
    copy: (from, to) => s.copy(from, to), testBytes: 9 * 1024 ** 2,
  });
  const list = (/** @type {string} */ root) => (fs.existsSync(path.join(root, season)) ? fs.readdirSync(path.join(root, season)).sort() : []);
  const parts = () => (fs.existsSync(path.join(ssd, 'incomplete')) ? fs.readdirSync(path.join(ssd, 'incomplete')) : []);
  return { s, make, list, parts, own, other, tv, season };
}

test('back up: what was watched, and what was on this computer leaves it', async (t) => {
  const { s, make, list, parts, own, other, tv, season } = setUp(t);
  const mover = make();
  s.inPlex = ['e1.mkv', 'e3.mkv'];
  await mover.check();
  assert.deepEqual(list(tv), [], 'not chosen');
  await afterWatching(mover);
  await mover.check();
  assert.deepEqual(list(tv), ['e1.en.srt', 'e1.mkv', 'e3.mkv']);
  assert.equal(fs.readFileSync(path.join(tv, season, 'e1.mkv'), 'utf8'), 'content of e1.mkv');
  assert.deepEqual(s.scans, [path.join('ssd', 'tv', season), path.join('ssd', 'tv', season)]);
  await mover.check();
  assert.deepEqual(s.deleted, ['1/media/10'], 'only the version here');
  assert.deepEqual([list(own), list(other), parts()], [['e2.mkv'], ['e3.mkv'], []]);
  const { drives, total, watched } = await mover.look(SHOW);
  assert.deepEqual([drives.map((d) => d.here), total, watched], [[1, 2, 1], 3, 2]);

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
  await afterWatching(make());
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
  s.copy = async (from, to) => { s.watching = true; return copyChecked(from, to); };
  const mover = make();
  await afterWatching(mover);
  await mover.check();
  assert.deepEqual([list(tv), parts()], [[], []]);

  let copies = 0;
  s.watching = false;
  s.copy = async (from, to) => {
    copies += 1;
    const sum = await copyChecked(from, to);
    void sum;
    throw new Error('the drive gave back something else than was written');
  };
  await mover.check();
  await mover.check();
  assert.equal(copies, 1, 'not again right away');
  assert.deepEqual([list(tv), parts(), list(own).length, s.deleted], [[], [], 3, []]);
});

test('back up: the copy here stays until Plex lists the other one, and it is not made twice', async (t) => {
  const { s, make, list, own } = setUp(t);
  s.inPlex = ['e1.mkv'];
  s.lists = false;
  let copies = 0;
  s.copy = (from, to) => { copies += 1; return copyChecked(from, to); };
  const mover = make();
  await afterWatching(mover);
  for (let i = 0; i < 3; i++) await mover.check();
  assert.deepEqual([copies, list(own).length, s.deleted], [2, 3, []]);
});

test('back up: never writes over a file, never takes one away for a copy Jarvis did not make, and does not bring back a deleted one', async (t) => {
  const { s, make, list, own, tv, season } = setUp(t);
  s.inPlex = ['e2.mkv', 'e3.mkv'];
  fs.mkdirSync(path.join(tv, season), { recursive: true });
  fs.writeFileSync(path.join(tv, season, 'e2.mkv'), 'older');
  const mover = make();
  await afterWatching(mover);
  await mover.check();
  await mover.check();
  assert.equal(fs.readFileSync(path.join(tv, season, 'e2.mkv'), 'utf8'), 'older');
  assert.deepEqual([list(own).includes('e2.mkv'), s.deleted], [true, []]);
  fs.rmSync(path.join(tv, season, 'e3.mkv'));
  await mover.check();
  assert.deepEqual(list(tv), ['e2.mkv']);
  await mover.choose(SHOW, 'drive', true);
  await mover.check();
  await mover.check();
  assert.equal(list(tv).includes('e3.mkv'), true, 'asked for again');
});

test('back up: a copy that reads back differently is an error', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-move-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [from, to] = [path.join(base, 'a'), path.join(base, 'b')];
  fs.writeFileSync(from, 'x'.repeat(9 * 1024 ** 2));
  assert.equal(await copyChecked(from, to), 9 * 1024 ** 2);
  assert.ok(fs.readFileSync(from).equals(fs.readFileSync(to)));
  await assert.rejects(writeChecked(to, async (write) => { await write(Buffer.from('abc')); fs.writeFileSync(to, 'abX'); }), /something else/);
});

test('back up: finds the file system a file is on', () => {
  const mounts = ['22 1 8:2 / / rw shared:1 - ext4 /dev/sda2 rw', '65 34 8:17 / /mnt/my\\040drive rw - fuseblk /dev/sdb1 rw', '66 34 0:50 / /mnt rw shared:2 - autofs systemd-1 rw', ''].join('\n');
  assert.deepEqual(['/home/a.mkv', '/mnt/my drive/tv/a.mkv', '/mnt/my drive2/a.mkv'].map((f) => mountOf(mounts, f)?.device), ['/dev/sda2', '/dev/sdb1', 'systemd-1']);
  assert.equal(mountOf('', '/a'), null);
});

test('storage: says where a title is, and which drives cannot take it', async (t) => {
  const { s, make } = setUp(t);
  s.inPlex = ['e1.mkv'];
  const mover = make();
  const problems = async () => (await mover.look(SHOW)).drives.map((d) => d.problem);
  assert.deepEqual((await mover.look(SHOW)).drives.map((d) => [d.id, d.how, d.here, d.needBytes / GB]), [['this', 'direct', 2, 2], ['drive', 'direct', 0, 6], ['desk', 'network', 1, 4]]);
  assert.deepEqual(await problems(), ['', '', '']);
  s.free = 10.9 * GB; // has room for its 6 GB, but would then keep less than 5 GB free
  s.ownFree = 3 * GB;
  s.deskNew = false;
  assert.deepEqual(await problems(), ['room', 'room', 'old']);
  await assert.rejects(mover.choose(SHOW, 'drive', true), /enough free space/);
  s.free = 11 * GB;
  s.deskOn = false;
  assert.deepEqual(await problems(), ['room', '', 'off']);
  s.away = true;
  await assert.rejects(mover.choose(SHOW, 'drive', true), /not connected/);
  await assert.rejects(mover.choose(SHOW, 'nowhere', true), /no such drive/);
});

test('storage: a drive that fills up is said once, and the backup goes on when there is room', async (t) => {
  const { s, make, list, tv } = setUp(t);
  s.inPlex = ['e1.mkv'];
  s.watching = true;
  const mover = make();
  await afterWatching(mover);
  await mover.check();
  s.watching = false;
  s.free = 4 * GB;
  for (let i = 0; i < 3; i++) await mover.check();
  await make().check();
  assert.equal(s.told.length, 1, 'also after a restart');
  assert.match(s.told[0], /Here \(external\) is full, so backing up "Show" is on hold/);
  const { drives } = await mover.look(SHOW);
  assert.deepEqual([drives[1].full, drives[1].left, list(tv)], [true, 1, []]);
  s.free = 50 * GB;
  await mover.check();
  assert.deepEqual(list(tv), ['e1.en.srt', 'e1.mkv']);
});

test('storage: counts what downloads under way will take, waits for a drive that catches up, and says why it waits', async (t) => {
  const { s, make, list, own, tv, season } = setUp(t);
  s.torrents = [{ progress: 0.5, amount_left: 60 * GB, save_path: path.join(own, 'New') }];
  const mover = make();
  const first = (await mover.look(SHOW)).drives;
  assert.deepEqual([first[0].problem, first[0].promisedBytes, first[1].problem], ['room', 60 * GB, '']);
  assert.deepEqual(first.map((d) => d.onlyCopy), [true, false, true]);
  s.inPlex = ['e3.mkv'];
  s.busy = true;
  await afterWatching(mover);
  await mover.check();
  assert.deepEqual(list(tv), []);
  s.busy = false;
  s.deskOn = false;
  assert.equal((await mover.look(SHOW)).drives[1].sourceOff, 'Desk');
  s.deskOn = true;
  s.copy = async () => { throw new Error('bad drive'); };
  await mover.check();
  assert.equal((await mover.look(SHOW)).drives[1].failed, 'bad drive');
  s.copy = copyChecked;
  s.clock += 61 * 60 * 1000;
  await mover.check();
  assert.equal((await mover.look(SHOW)).drives[1].failed, '');
  assert.equal(fs.existsSync(path.join(tv, season, 'e3.mkv')), true);
});

test('storage: over the network, watched episodes from here are offered until they are there, once, and stay here', async (t) => {
  const { s, make, list, own } = setUp(t);
  s.inPlex = ['e1.mkv', 'e3.mkv'];
  s.answers = [{ state: 'waiting' }, { state: 'copying' }, { state: 'done' }];
  const mover = make();
  await afterWatching(mover, 'desk');
  await mover.check();
  await mover.check();
  const film = `desk tv Show/Season 01/e1.mkv ${'content of e1.mkv'.length}`;
  assert.deepEqual(s.sent, [film, film, film, `desk tv Show/Season 01/e1.en.srt ${'content of e1.en.srt'.length}`]);
  assert.deepEqual([list(own).length, s.deleted], [3, []]);
  assert.equal((await mover.look(SHOW)).drives[2].here, 2);
});

test('storage: to this computer\'s own disk too, and then nothing leaves it', async (t) => {
  const { s, make, list, own, tv } = setUp(t);
  s.inPlex = ['e1.mkv', 'e3.mkv'];
  const mover = make();
  await mover.choose(SHOW, 'this', true);
  await mover.check();
  await afterWatching(mover);
  for (let i = 0; i < 3; i++) await mover.check();
  assert.deepEqual([list(own), list(tv), s.deleted], [['e1.en.srt', 'e1.mkv', 'e2.mkv', 'e3.mkv'], ['e1.en.srt', 'e1.mkv', 'e3.mkv'], []]);
});

test('storage: the original of a cleaned caption file goes along here, and is not offered to another computer', async (t) => {
  const { s, make, list, own, season } = setUp(t);
  const kept = 'e1.en.srt.jarvis-original';
  fs.writeFileSync(path.join(own, season, kept), 'as it was');
  s.inPlex = ['e1.mkv'];
  const mover = make();
  await afterWatching(mover, 'desk');
  await mover.check();
  assert.equal(s.sent.some((f) => f.includes(kept)), false);
  await mover.useDrive('drive');
  for (let i = 0; i < 3; i++) await mover.check();
  assert.deepEqual([list(own), list(path.join(own, '..', 'ssd', 'tv'))], [['e2.mkv'], ['e1.en.srt', kept, 'e1.mkv']]);
});

test('storage: what the first version kept still counts', async (t) => {
  const { s, make, list, own, tv } = setUp(t);
  s.inPlex = ['e1.mkv'];
  fs.writeFileSync(path.join(path.dirname(own), 'backups.json'), JSON.stringify({ chosen: { 'plex://show/x': 'Show' }, made: {} }));
  await make().check();
  assert.deepEqual(list(tv), ['e1.en.srt', 'e1.mkv']);
});

test('storage: a title backed up by hand goes there whole, and nothing leaves', async (t) => {
  const { s, make, list, own, tv } = setUp(t);
  const mover = make();
  const page = await mover.choose(SHOW, 'drive', true);
  assert.deepEqual([page.all, page.drives[1].on, page.drives[1].left], [true, true, 3]);
  for (let i = 0; i < 3; i++) await mover.check();
  assert.deepEqual([list(tv).length, list(own).length, s.deleted], [4, 3, []]);
  assert.equal((await mover.choose(SHOW, 'drive', false)).drives[1].on, false);
  assert.equal(list(tv).length, 4, 'stopping takes nothing away');
});

test('storage: only automatic backups leave this computer\'s own disk', async (t) => {
  const { s, make, list, own, tv } = setUp(t);
  s.inPlex = ['e1.mkv', 'e2.mkv'];
  s.finishedAt = s.clock - 1000;
  const mover = make();
  await mover.useDrive('drive');
  await mover.setOptions({ auto: true, freeUp: true });
  await mover.choose(SHOW, 'drive', true); // by hand, and watched before that was on
  for (let i = 0; i < 3; i++) await mover.check();
  assert.deepEqual([list(tv).length, list(own).length, s.deleted], [4, 3, []]);
  await mover.setOptions({ auto: false });
  assert.equal((await mover.overview()).freeUp, false, 'off with the other switch');
  s.finishedAt = s.clock + 1000;
  await mover.check();
  assert.deepEqual(s.deleted, []);
});

test('storage: after watching: only what is finished from then on, and nothing leaves unless that is on', async (t) => {
  const { s, make, list, own, tv, season } = setUp(t);
  const mover = make();
  await assert.rejects(mover.setOptions({ auto: true }), /Choose a backup drive first/);
  await assert.rejects(mover.setOptions({ freeUp: 'yes' }), /should be on/);
  await assert.rejects(mover.useDrive('nowhere'), /no such drive/);
  s.inPlex = ['e1.mkv'];
  s.inJellyfin = [path.join('own', season, 'e2.mkv')];
  s.finishedAt = s.clock - 1000;
  await mover.useDrive('drive');
  await mover.check();
  await mover.setOptions({ auto: true });
  await mover.check();
  await mover.check();
  assert.deepEqual(list(tv), [], 'watched before');
  s.finishedAt = s.clock + 1000;
  s.inJellyfin.push(path.join('other', season, 'e3.mkv'));
  assert.deepEqual([(await mover.overview()).left, (await mover.overview()).leftBytes], [2, 4 * GB]);
  const later = make(); // also after a restart
  for (let i = 0; i < 3; i++) await later.check();
  assert.deepEqual([list(tv), list(own).length, s.deleted], [['e1.en.srt', 'e1.mkv', 'e3.mkv'], 3, []]);
});

test('storage: the drives, and testing one', async (t) => {
  const { s, make, parts } = setUp(t);
  const mover = make();
  s.free = 4 * GB;
  s.deskNew = false;
  assert.deepEqual((await mover.overview()).drives.map((d) => [d.id, d.problem, d.full]), [['this', '', false], ['drive', 'room', true], ['desk', 'old', false]]);
  const { done } = await mover.testDrive('drive');
  await assert.rejects(mover.testDrive('this'), /tested already/);
  assert.notEqual((await mover.overview()).drives[1].testing, '');
  await done;
  const { test: result, testing } = (await make().overview()).drives[1];
  assert.deepEqual([result?.ok, Number(result?.writeMBs) > 0, Number(result?.readMBs) > 0 || result?.fromMemory, testing, parts()], [true, true, true, '', []]);
  await assert.rejects(mover.testDrive('desk'), /on its own computer/);
  await assert.rejects(mover.testDrive('nowhere'), /no such drive/);
  s.free = GB;
  await assert.rejects(mover.testDrive('drive'), /no room/);
  s.free = 50 * GB;
  s.watching = true;
  await assert.rejects(mover.testDrive('drive'), /watching/);
  s.watching = false;
  s.away = true;
  await assert.rejects(mover.testDrive('drive'), /not connected/);
});

test('storage: the page can ask and choose', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-move-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const d of ['movies', 'tv']) fs.mkdirSync(path.join(base, d));
  const app = await startApp({
    env: { FIRST_DRIVE_FOLDER: base, COMPUTER_NAME: 'Den' },
    upstream: (call) => {
      if (call.url.port !== '32400') return undefined;
      if (call.url.pathname === '/library/sections') return json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', Location: [{ path: '/own' }] }, { key: '2', type: 'show', Location: [{ path: '/own-tv' }] }] } });
      if (call.url.pathname === '/library/sections/1/all') return json({ MediaContainer: { Metadata: [{ ratingKey: '5', guid: 'plex://movie/a', title: 'Heat', viewCount: 1, Media: [{ id: 1, Part: [{ file: '/own/heat.mkv', size: GB }] }] }] } });
      if (call.url.pathname === '/library/sections/2/all') return json({ MediaContainer: {} });
      return json({ MediaContainer: { size: 1, Metadata: [{}] } });
    },
  });
  t.after(app.close);
  const { data } = await app.api('/api/storage/5');
  assert.deepEqual([data.title, data.kind, data.total, data.watched], ['Heat', 'movie', 1, 1]);
  assert.deepEqual(data.drives.map((/** @type {any} */ d) => [d.id, d.problem, d.here, d.on]), [['this', 'here', 1, false], ['drive', '', 0, false]]);
  assert.equal((await app.api('/api/storage/5', { method: 'POST', body: { to: 'drive', on: true } })).data.drives[1].on, true);
  assert.equal((await app.api('/api/storage/5', { method: 'POST', body: { to: 'this', on: true } })).status, 409);
  assert.equal(data.backupDrive, '', 'nobody chose one yet');
  assert.equal((await app.api('/api/storage/backup-drive', { method: 'POST', body: { to: 'nowhere' } })).status, 404);
  assert.equal((await app.api('/api/storage/backup-drive', { method: 'POST', body: { to: 'drive' } })).status, 200);
  assert.equal((await app.api('/api/storage/5')).data.backupDrive, 'drive');
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.config.dataDir, 'drive-backups.json'), 'utf8')).backupDrive, 'drive');
  const all = await app.api('/api/storage/options', { method: 'POST', body: { auto: true } });
  assert.deepEqual([all.data.auto, all.data.freeUp, all.data.canFreeUp, all.data.drives.length], [true, false, true, 2]);
  assert.equal((await app.api('/api/storage')).data.auto, true);
  assert.equal((await app.api('/api/storage/test', { method: 'POST', body: { id: 'nowhere' } })).status, 404);
  assert.equal((await app.api('/api/storage/6')).status, 404);
  assert.equal((await app.api('/api/storage/5', { method: 'POST', body: {} })).status, 400);
});

test('places: each computer, then its drives, with what each title has on them and no path', async (t) => {
  const { s, make } = setUp(t);
  const mover = make();
  const { choices, titles } = await mover.spread('plex');
  assert.deepEqual(choices.map((c) => [c.value, c.label, c.part, c.off]), [
    ['this', 'Here (internal)', false, false], ['drive', 'Here (external)', false, false], ['desk', 'Desk', false, false],
  ]);
  assert.deepEqual(titles, { [SHOW]: { this: 2, desk: 1 } });
  s.away = true;
  assert.equal((await mover.spread('plex')).choices[1].off, true);
});

test('places: a computer with two drives counts an episode once, and members may ask', async (t) => {
  let listings = 0;
  const mover = createBackups({
    places: async () => [
      { id: 'this', name: 'Den (internal)', computer: 'Den', how: 'direct', online: true, receives: true, free: 1, keep: 0 },
      { id: 'drive', name: 'Den (external)', computer: 'Den', how: 'direct', online: true, receives: true, free: 1, keep: 0 },
    ],
    placeOf: (f) => (f.startsWith('/ssd/') ? 'drive' : 'this'),
    jellyfinFiles: async () => { listings += 1; return [{ title: 'show', files: ['/own/1.mkv', '/ssd/1.mkv'] }, { title: 'show', files: ['/ssd/2.mkv'] }]; },
    libraries: async () => [], downloads: async () => [], idle: async () => true, watchedElsewhere: async () => null,
    send: async () => ({ state: 'done' }), deleteItem: async () => new Response(''), scanFolder: async () => undefined,
    dataFile: path.join(os.tmpdir(), `jarvis-places-${process.pid}.json`),
  });
  const { choices, titles } = await mover.spread('jellyfin');
  assert.deepEqual(choices.map((c) => [c.value, c.label, c.part]), [['this+drive', 'Den', false], ['this', 'Den (internal)', true], ['drive', 'Den (external)', true]]);
  assert.deepEqual(titles, { show: { 'this+drive': 2, this: 1, drive: 2 } });
  await mover.spread('jellyfin');
  assert.equal(listings, 1, 'the listing is not read for every title opened');
  await mover.spread('jellyfin', { fresh: true });
  mover.forgetListings();
  await mover.spread('jellyfin');
  assert.equal(listings, 3, 'Refresh, a delete or a scan reads it again');

  const app = await startApp({ env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' } });
  t.after(() => app.close());
  const res = await app.api('/api/places', { headers: { 'tailscale-user-login': 'member@example.com', 'x-forwarded-for': '100.64.0.2' } });
  assert.notEqual(res.status, 403);
});
