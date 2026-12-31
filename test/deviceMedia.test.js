'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDeviceMedia } = require('../src/deviceMedia');
const { buildLibrary } = require('../src/library');
const { buildJellyfinLibrary } = require('../src/jellyfinLibrary');

const MIN = 60 * 1000;
const OWN = '/srv/media/Movies';
const DESK = '/mnt/jarvis/desk/movies';

/** Folders like rclone's: they can still be read while the computer is off. */
const TREE = {
  '/mnt/jarvis/desk': ['movies/', 'tv/', 'notes/'],
  '/mnt/jarvis/desk/movies': ['Heat (1995)/', 'Tape/'],
  '/mnt/jarvis/desk/movies/Heat (1995)': ['Heat.mkv'],
  '/mnt/jarvis/desk/movies/Tape': ['tape.mkv'],
  '/mnt/jarvis/desk/tv': [],
};

/**
 * Plex as it behaved when tested: taking a folder out drops its titles, and
 * putting it back gives them new keys and dates. Marks come back only for
 * titles with a plex:// name.
 */
function fakePlex(/** @type {() => number} */ now, locations = [OWN]) {
  const files = { [`${OWN}/Mine.mkv`]: 'plex://movie/mine', [`${DESK}/Heat (1995)/Heat.mkv`]: 'plex://movie/heat', [`${DESK}/Tape/tape.mkv`]: 'local://1' };
  const state = { locations, /** @type {any[]} */ items: [], /** @type {string[]} */ calls: [], /** @type {Record<string, string> | undefined} */ renames: undefined, keepTrash: false, unreadable: '', emptied: 0, up: true, refuseMarks: false, next: 1, reads: 0 };
  /** @type {Record<string, any>} */
  const account = {};
  const scan = () => {
    const there = (/** @type {any} */ m) => state.locations.some((l) => m.Media[0].Part[0].file.startsWith(`${l}/`));
    if (state.keepTrash) for (const m of state.items) { if (there(m) && !state.unreadable) delete m.deletedAt; else if (!there(m) || m.Media[0].Part[0].file.startsWith(String(state.unreadable))) m.deletedAt = 1; }
    else state.items = state.items.filter(there);
    for (const [file, guid] of Object.entries(files)) {
      if (state.renames?.[path.posix.basename(file)]) continue;
      if (!state.locations.some((l) => file.startsWith(`${l}/`)) || state.items.some((m) => m.Media[0].Part[0].file === file)) continue;
      state.items.push({ ratingKey: String(state.next++), title: path.posix.basename(file), guid, addedAt: Math.floor(now() / 1000), Media: [{ Part: [{ file }] }], ...(guid.startsWith('plex') ? account[guid] : {}) });
    }
  };
  scan();
  const mark = (/** @type {string} */ file, /** @type {any} */ marks) => {
    const item = state.items.find((m) => m.Media[0].Part[0].file.endsWith(file));
    Object.assign(item, marks);
    account[item.guid] = marks;
  };
  const plex = /** @type {any} */ ({
    json: async (/** @type {string} */ p) => {
      if (!state.up) throw new Error('down');
      if (p === '/library/sections') {
        return { Directory: [{ key: '1', type: 'movie', title: 'Movies & more', agent: 'a', scanner: 'Plex Movie', language: 'en-US', Location: state.locations.map((l) => ({ path: l })) }] };
      }
      state.reads += 1;
      return { Metadata: p.startsWith('/library/sections/1/all') ? structuredClone(state.items) : [] };
    },
    raw: async (/** @type {string} */ p, { method = 'GET' } = {}) => {
      state.calls.push(`${method} ${p}`);
      const url = new URL(p, 'http://plex');
      if (state.refuseMarks && url.pathname.startsWith('/:/')) return new Response('', { status: 500 });
      const item = state.items.find((m) => m.ratingKey === (url.searchParams.get('id') || url.searchParams.get('key')));
      if (url.pathname === '/library/sections/1' && method === 'PUT') {
        assert.equal(url.searchParams.get('name'), 'Movies & more');
        state.locations = url.searchParams.getAll('location');
      }
      if (url.pathname.endsWith('/refresh')) scan();
      if (url.pathname.endsWith('/emptyTrash')) { state.emptied += 1; state.items = state.items.filter((m) => !m.deletedAt); }
      if (url.searchParams.has('addedAt.value')) item.addedAt = Number(url.searchParams.get('addedAt.value'));
      if (url.pathname === '/:/scrobble') item.viewCount = 1;
      if (url.pathname === '/:/rate') item.userRating = Number(url.searchParams.get('rating'));
      return new Response('');
    },
  });
  return { plex, state, mark };
}

function setup(/** @type {import('node:test').TestContext} */ t, { locations = [OWN], jellyfinPaths = [OWN], drive = /** @type {any} */ (undefined) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { t: 1e12 };
  const desk = { online: true, paired: true };
  /** @type {Record<string, string[]>} */
  const tree = structuredClone(TREE);
  const { plex, state, mark } = fakePlex(() => clock.t, locations);
  const jelly = { paths: jellyfinPaths, scans: 0 };
  /** @type {string[]} */
  const scans = [];
  const media = createDeviceMedia({
    plex, drive, now: () => clock.t, dataFile: path.join(dir, 'titles.json'), onChange: () => undefined,
    computers: { get enabled() { return desk.paired; }, list: async () => (desk.paired ? [{ id: 'desk', name: 'Desk', online: desk.online }] : []) },
    jellyfin: /** @type {any} */ ({
      configured: true, scanAll: async () => { jelly.scans += 1; },
      folders: async () => [{ name: 'Films', type: 'movies', paths: [...jelly.paths] }],
      addFolder: async (/** @type {string} */ _n, /** @type {string} */ f) => { jelly.paths.push(f); },
      removeFolder: async (/** @type {string} */ _n, /** @type {string} */ f) => { jelly.paths = jelly.paths.filter((p) => p !== f); },
    }),
    scanFolder: async (folder) => { scans.push(folder); return true; },
    read: async (d) => {
      if (!tree[d]) throw new Error('ENOENT');
      return tree[d].map((n) => ({ name: n.replace('/', ''), folder: n.endsWith('/') }));
    },
  });
  const pass = async (/** @type {number} */ ms) => {
    for (let gone = 0; gone < ms; gone += MIN / 2) { clock.t += MIN / 2; await media.check(); }
  };
  return { media, state, mark, desk, jelly, clock, tree, scans, pass };
}

test('device media: joins the libraries, leaves when its computer has been off for ten minutes, and returns as it was', async (t) => {
  const { media, state, mark, desk, jelly, pass } = setup(t);
  await media.check();
  assert.deepEqual(state.locations, [OWN, DESK], 'the empty tv folder and the unknown one are left out');
  assert.deepEqual(jelly.paths, [OWN, DESK]);
  mark('Heat.mkv', { viewCount: 2 });
  mark('tape.mkv', { viewCount: 1, userRating: 8 });
  const added = state.items.map((m) => m.addedAt);

  desk.online = false;
  await media.check();
  assert.equal(media.hidden([`${DESK}/x.mkv`]), false, 'one lost request hides nothing');
  await pass(MIN);
  assert.equal(media.hidden([`${DESK}/x.mkv`]), true);
  assert.equal(media.hidden([`${DESK}/x.mkv`, `${OWN}/x.mkv`]), false, 'a copy here can still be played');
  assert.equal(media.hidden([]), false);
  assert.deepEqual(state.locations, [OWN, DESK], 'a restart does not empty the libraries');

  await pass(10 * MIN);
  assert.deepEqual(state.locations, [OWN]);
  assert.deepEqual(jelly.paths, [OWN]);
  assert.deepEqual(state.items.map((m) => m.title), ['Mine.mkv']);

  desk.online = true;
  await pass(2 * MIN);
  assert.deepEqual(state.locations, [OWN, DESK]);
  assert.deepEqual(state.items.map((m) => m.addedAt), added, 'nothing jumps to Recently Added');
  assert.deepEqual(state.items.map((m) => [m.title, m.viewCount, m.userRating]), [['Mine.mkv', undefined, undefined], ['Heat.mkv', 2, undefined], ['tape.mkv', 1, 8]]);
  assert.equal(state.calls.filter((c) => c.includes('scrobble')).length, 1, 'only the title Plex could not identify');
  const calls = state.calls.length;
  await pass(20 * MIN);
  assert.equal(state.calls.length, calls, 'and then it is quiet');
});

test('device media: a title that never comes back does not make it read the library all day', async (t) => {
  const { media, state, mark, desk, pass } = setup(t);
  await media.check();
  mark('tape.mkv', { viewCount: 1 });
  desk.online = false;
  await pass(12 * MIN);
  desk.online = true;
  await pass(2 * MIN);
  // As if tape.mkv was renamed while its computer was off: its mark matches nothing.
  const file = state.items.find((m) => m.title === 'tape.mkv');
  assert.ok(file, 'the folder is back');
  desk.online = false;
  await pass(12 * MIN);
  desk.online = true;
  state.renames = { 'tape.mkv': 'other.mkv' };
  await pass(2 * MIN);
  const reads = state.reads;
  await pass(24 * 60 * MIN);
  assert.ok(state.reads - reads < 40, `${state.reads - reads} reads of the whole library in a day`);
});

test('device media: marks are written down before anything is removed, or nothing is removed', async (t) => {
  const { media, state, desk, pass } = setup(t);
  await media.check();
  desk.online = false;
  await pass(9 * MIN);
  state.up = false;
  await pass(5 * MIN);
  assert.deepEqual(state.locations, [OWN, DESK]);
  state.up = true;
  await media.check();
  assert.deepEqual(state.locations, [OWN]);
});

test('device media: a mount that broke or reads empty changes nothing', async (t) => {
  const { media, state, tree, scans, pass } = setup(t);
  await media.check();
  tree[DESK] = [];
  await pass(30 * MIN);
  delete tree['/mnt/jarvis/desk'];
  await pass(30 * MIN);
  assert.deepEqual(state.locations, [OWN, DESK]);
  assert.deepEqual(scans, []);
});

test('device media: new files on the other computer are scanned, and a half-read folder is not', async (t) => {
  const { media, tree, scans, pass } = setup(t);
  await media.check();
  await pass(5 * MIN);
  assert.deepEqual(scans, []);
  tree[DESK].push('New/');
  await pass(5 * MIN);
  assert.deepEqual(scans, [], 'New cannot be read yet');
  tree[`${DESK}/New`] = ['new.mkv'];
  await pass(5 * MIN);
  assert.deepEqual(scans, [DESK]);
});

test('device media: a removed computer leaves at once, also when Plex was down at that moment', async (t) => {
  const { media, state, desk } = setup(t);
  await media.check();
  desk.paired = false;
  state.up = false;
  await media.check();
  assert.equal(media.hidden([`${DESK}/x.mkv`]), true);
  state.up = true;
  await media.check();
  assert.deepEqual(state.locations, [OWN]);
});

test('device media: the folder mounted by hand makes way in one step, and other folders are never touched', async (t) => {
  const others = ['/mnt/usb/movies', '/mnt/desk/films'];
  const { media, state, jelly, desk, pass } = setup(t, { locations: [OWN, '/mnt/desk/movies', ...others], jellyfinPaths: [OWN, '/mnt/desk/movies', ...others] });
  desk.online = false;
  await pass(20 * MIN);
  assert.deepEqual(state.locations, [OWN, '/mnt/desk/movies', ...others], 'nothing to replace it with yet');
  desk.online = true;
  await media.check();
  assert.deepEqual(state.locations, [OWN, ...others, DESK]);
  assert.equal(state.calls.filter((c) => c.startsWith('PUT /library/sections/1?')).length, 1);
  assert.deepEqual(jelly.paths, [OWN, ...others, DESK]);
});

test('library: titles that cannot be played are left out, and shows without an episode left', async () => {
  const media = (/** @type {string} */ file) => [{ Part: [{ file, size: 1 }] }];
  /** @type {Record<string, any>} */
  const answers = {
    '/library/sections': { Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'show' }] },
    '/library/sections/1/all?includeGuids=1': { Metadata: [{ ratingKey: '1', title: 'Here', Media: media('/own/a.mkv') }, { ratingKey: '2', title: 'Away', Media: media('/off/b.mkv') }] },
    '/library/sections/2/all?includeGuids=1': { Metadata: [{ ratingKey: '10', title: 'Both' }, { ratingKey: '20', title: 'Away' }, { ratingKey: '30', title: 'Empty' }] },
    '/library/sections/2/all?type=3': { Metadata: [{ ratingKey: '11', parentRatingKey: '10', index: 1 }, { ratingKey: '12', parentRatingKey: '10', index: 2 }, { ratingKey: '21', parentRatingKey: '20', index: 1 }] },
    '/library/sections/2/all?type=4': { Metadata: [['100', '11', '10', '/own/1.mkv'], ['101', '12', '10', '/off/2.mkv'], ['200', '21', '20', '/off/3.mkv']]
      .map(([ratingKey, parentRatingKey, grandparentRatingKey, file]) => ({ ratingKey, parentRatingKey, grandparentRatingKey, index: 1, Media: media(file) })) },
  };
  const off = (/** @type {string[]} */ files) => files.every((f) => f.startsWith('/off/')) && files.length > 0;
  const lib = await buildLibrary(async (p) => answers[p], Date.now, off);
  assert.deepEqual(lib.movies.map((m) => m.title), ['Here']);
  assert.deepEqual(lib.shows.map((s) => [s.title, s.seasons.length]), [['Both', 1], ['Empty', 0]]);
  assert.deepEqual([...lib.hidden].sort(), ['101', '12', '2', '20', '200', '21']);
  assert.ok(!lib.index.has('20') && !lib.index.has('2'), 'and cannot be deleted from here');

  const id = (/** @type {number} */ n) => String(n).padStart(32, '0');
  const jf = buildJellyfinLibrary({
    movies: [{ Id: id(1), Name: 'Here', MediaSources: [{ Path: '/own/a.mkv' }] }, { Id: id(2), Name: 'Away', MediaSources: [{ Path: '/off/b.mkv' }] }],
    series: [{ Id: id(3), Name: 'Away' }],
    episodes: [{ Id: id(4), SeriesId: id(3), MediaSources: [{ Path: '/off/3.mkv' }] }],
  }, off);
  assert.deepEqual([jf.movies.map((m) => m.title), jf.shows], [['Here'], []]);
});

test('device media: a computer that goes off again before its marks were put back loses none', async (t) => {
  const { state, mark, desk, media, pass } = setup(t);
  await media.check();
  mark('tape.mkv', { viewCount: 1, userRating: 8 });
  desk.online = false;
  await pass(12 * MIN);
  desk.online = true;
  state.refuseMarks = true;
  await pass(3 * MIN);
  assert.equal(state.items.find((m) => m.title === 'tape.mkv').viewCount, undefined, 'back, without its marks yet');
  desk.online = false;
  await pass(12 * MIN);
  assert.deepEqual(state.locations, [OWN]);
  state.refuseMarks = false;
  desk.online = true;
  await pass(5 * MIN);
  const tape = state.items.find((m) => m.title === 'tape.mkv');
  assert.deepEqual([tape.viewCount, tape.userRating], [1, 8]);
});

test('device media: an extra drive leaves the libraries the moment it is pulled out, and comes back with its marks', async (t) => {
  const SSD = '/mnt/extra/media/movies';
  let away = false;
  const drive = { enabled: true, movies: SSD, tv: '/mnt/extra/media/tv', holds: (/** @type {string} */ f) => f.startsWith('/mnt/extra/media'), away: () => away, look: async () => undefined };
  const { media, state, jelly, desk, pass } = setup(t, { locations: [SSD, OWN], drive });
  desk.paired = false;
  await media.check();
  assert.deepEqual(state.locations, [SSD, OWN]);
  assert.deepEqual(jelly.paths, [OWN, SSD], 'added where it was missing');
  away = true;
  await media.check();
  assert.deepEqual(state.locations, [OWN]);
  assert.deepEqual(jelly.paths, [OWN]);
  assert.equal(media.hidden([`${SSD}/x.mkv`]), true);
  assert.equal(media.hidden([`${SSD}/x.mkv`, `${OWN}/x.mkv`]), false);
  away = false;
  await media.check();
  assert.deepEqual(state.locations, [OWN, SSD]);
  assert.deepEqual(jelly.paths, [OWN, SSD]);
  await pass(2 * MIN);
  assert.equal(media.hidden([`${SSD}/x.mkv`]), false);
});

test('device media: with Plex\'s trash kept, titles of a folder that left still go, and nothing else does', async (t) => {
  const { media, state, desk, mark, pass } = setup(t);
  state.keepTrash = true;
  await media.check();
  mark('tape.mkv', { viewCount: 1 });
  desk.online = false;
  await pass(12 * MIN);
  assert.deepEqual(state.items.map((m) => m.title), ['Mine.mkv']);
  assert.equal(state.emptied, 1);
  assert.equal(state.calls.some((c) => c.includes('scrobble')), false, 'marks wait until the title is back');
  desk.online = true;
  await pass(3 * MIN);
  assert.equal(state.items.find((m) => m.title === 'tape.mkv').viewCount, 1);

  // A folder of this computer cannot be read just now: its titles are in the trash too.
  state.unreadable = OWN;
  desk.online = false;
  await pass(12 * MIN);
  assert.equal(state.emptied, 1);
  assert.ok(state.items.some((m) => m.title === 'Mine.mkv'));
});
