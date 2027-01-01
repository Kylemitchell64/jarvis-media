'use strict';

// Jellyfin beside Plex: the client, and the "Play in Jellyfin" lookup route.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createJellyfin } = require('../src/jellyfin');
const { createRequest } = require('../src/http');
const { startApp, json } = require('./helpers');

const KEY = 'ab'.repeat(16); // a stand-in API key
const SERVER = 'f'.repeat(32);
const MOVIE = 'a'.repeat(32);
const isJellyfin = (/** @type {{ url: URL }} */ call) => call.url.port === '8096';

/**
 * A stand-in Jellyfin: one movie (TMDB 550) and its server id.
 * @param {{ method: string, url: URL, headers: Record<string, string>, body: string }} call
 */
function fakeJellyfin(call) {
  if (!String(call.headers.Authorization || '').includes(`Token="${KEY}"`)) return json({}, 401);
  if (call.url.pathname === '/System/Info') return json({ Id: SERVER, Version: '12.4.0' });
  if (call.url.pathname === '/Items') {
    // Like an older Jellyfin, ignore the filter and list everything: the client must check.
    return json({ Items: [{ Id: MOVIE, Type: 'Movie', ProviderIds: { Tmdb: '550' } }, { Id: 'b'.repeat(32), Type: 'Movie', ProviderIds: { Tmdb: '551' } }] });
  }
  if (call.method === 'POST' && ['/Library/Media/Updated', '/Library/Refresh'].includes(call.url.pathname)) return new Response(null, { status: 204 });
  return undefined;
}

/** @param {(call: any) => Response | undefined} handler */
function client(handler, apiKey = KEY) {
  /** @type {any[]} */
  const calls = [];
  const fetchImpl = /** @type {typeof fetch} */ (async (input, init = {}) => {
    const call = { method: (init.method || 'GET').toUpperCase(), url: new URL(String(input)), headers: /** @type {any} */ (init.headers || {}), body: String(init.body || '') };
    calls.push(call);
    const res = handler(call);
    if (!res) throw new TypeError('fetch failed');
    return res;
  });
  const jellyfin = createJellyfin({
    baseUrl: 'http://127.0.0.1:8096',
    apiKey,
    publicUrl: 'https://jarvis.example.ts.net:8920',
    request: createRequest({ service: 'Jellyfin', fetchImpl, sleep: async () => {} }),
  });
  return { jellyfin, calls };
}

test('jellyfin: finds a title by TMDB id and links to it on the public address', async () => {
  const { jellyfin, calls } = client(fakeJellyfin);
  assert.deepEqual(await jellyfin.findByTmdb('movie', 550), {
    id: MOVIE,
    url: `https://jarvis.example.ts.net:8920/web/#/details?id=${MOVIE}&serverId=${SERVER}`,
  });
  const items = calls.find((c) => c.url.pathname === '/Items');
  assert.equal(items.url.searchParams.get('AnyProviderIdEquals'), 'tmdb.550');
  assert.equal(items.url.searchParams.get('IncludeItemTypes'), 'Movie');
  assert.equal(await jellyfin.findByTmdb('movie', 999), null, 'an id Jellyfin does not have');
  assert.equal(await jellyfin.findByTmdb('tv', 550), null, 'the same id as a show is a different title');
  for (const c of calls) assert.ok(!c.url.href.includes(KEY), 'the key never goes in a URL');
});

test('jellyfin: folder changes and full scans; nothing at all when not set up', async () => {
  const { jellyfin, calls } = client(fakeJellyfin);
  assert.equal(await jellyfin.folderChanged('C:\\Media\\Movies\\Film (2025)'), true);
  assert.deepEqual(JSON.parse(calls[0].body), { Updates: [{ Path: 'C:\\Media\\Movies\\Film (2025)', UpdateType: 'Created' }] });
  assert.equal(await jellyfin.scanAll(), true);
  assert.equal(await jellyfin.status(), 'ok');

  const off = client(fakeJellyfin, '');
  assert.equal(off.jellyfin.configured, false);
  assert.equal(await off.jellyfin.status(), 'unconfigured');
  assert.equal(await off.jellyfin.folderChanged('C:\\x'), false);
  assert.equal(await off.jellyfin.findByTmdb('movie', 550), null);
  assert.equal(off.calls.length, 0);

  const wrongKey = client(fakeJellyfin, 'f'.repeat(32));
  assert.equal(await wrongKey.jellyfin.status(), 'down');
  await assert.rejects(wrongKey.jellyfin.folderChanged('C:\\x'), (err) => /HTTP 401/.test(String(err)) && !String(err).includes(KEY));
});

test('jellyfin route: validates, answers found/not found, and health reports it', async (t) => {
  const app = await startApp({
    env: { JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' },
    upstream: (call) => (isJellyfin(call) ? fakeJellyfin(call) : undefined),
  });
  t.after(app.close);
  for (const bad of ['/api/jellyfin/person/1', '/api/jellyfin/movie/abc', '/api/jellyfin/movie/0']) {
    assert.equal((await app.api(bad)).status, 400, bad);
  }
  const found = await app.api('/api/jellyfin/movie/550');
  assert.equal(found.status, 200);
  assert.deepEqual(found.data, { found: true, url: `https://jarvis.example.ts.net:8920/web/#/details?id=${MOVIE}&serverId=${SERVER}` });
  assert.deepEqual((await app.api('/api/jellyfin/movie/12')).data, { found: false });
  assert.equal((await app.api('/api/health')).data.services.jellyfin, 'ok');
  assert.equal((await app.api('/api/health')).data.connect.jellyfin, 'https://jarvis.example.ts.net:8920', 'the Connect panel gets the address');
});

test('jellyfin route: off when no key is set', async (t) => {
  const app = await startApp({ upstream: () => undefined });
  t.after(app.close);
  assert.deepEqual((await app.api('/api/jellyfin/movie/550')).data, { found: false });
  assert.equal((await app.api('/api/health')).data.connect.jellyfin, '', 'no Jellyfin card without a key');
  assert.equal(app.calls.filter(isJellyfin).length, 0);
});

test('jellyfin match: pairs titles by their files and identifies them as Plex has them, once', async () => {
  const { createJellyfinMatcher, plexIdFor } = require('../src/jellyfinMatch');
  const plex = [
    { type: /** @type {const} */ ('movie'), tmdbId: 489, files: ['C:\\Media\\Movies\\Good Will Hunting 1997 1080p\\gwh.mkv'] },
    { type: /** @type {const} */ ('tv'), tmdbId: 1400, files: ['C:\\Media\\TV\\Show\\Season 01\\e1.mkv'] },
  ];
  assert.equal(plexIdFor({ type: 'movie', path: 'c:/media/movies/good will hunting 1997 1080p/GWH.mkv' }, plex), 489, 'same file, any case or slash');
  assert.equal(plexIdFor({ type: 'tv', path: 'C:\\Media\\TV\\Show\\' }, plex), 1400, 'a show by its folder');
  assert.equal(plexIdFor({ type: 'tv', path: 'C:\\Media\\TV\\Sho' }, plex), 0, 'a folder name that only starts the same is not a match');
  assert.equal(plexIdFor({ type: 'movie', path: 'C:\\Media\\TV\\Show' }, plex), 0, 'a movie never takes a show id');

  /** @type {any[]} */
  const identified = [];
  const jellyfin = /** @type {any} */ ({
    configured: true,
    listTitles: async () => [
      { id: 'a'.repeat(32), type: 'movie', path: plex[0].files[0], tmdbId: '' }, // not identified
      { id: 'b'.repeat(32), type: 'tv', path: 'C:\\Media\\TV\\Show', tmdbId: '1400' }, // already right
      { id: 'c'.repeat(32), type: 'movie', path: 'C:\\Elsewhere\\x.mkv', tmdbId: '' }, // not in Plex
    ],
    identify: async (/** @type {string} */ id, /** @type {number} */ tmdb) => { identified.push([id, tmdb]); return true; },
  });
  const lib = {
    ts: 0,
    movies: [{ key: '1', tmdbId: 489 }],
    shows: [{ key: '2', tmdbId: 1400 }],
    index: new Map([['1', { files: plex[0].files }], ['2', { files: plex[1].files }]]),
  };
  const matcher = createJellyfinMatcher({ jellyfin, getLibrary: async () => /** @type {any} */ (lib) });
  assert.equal(await matcher.check(), 1);
  assert.deepEqual(identified, [['a'.repeat(32), 489]]);
  assert.equal(await matcher.check(), 0, 'not asked twice');
});

test('jellyfin matching: a slow answer is looked at again before it counts as a failure', async () => {
  const { createJellyfinMatcher } = require('../src/jellyfinMatch');
  const file = 'C:\\Movies\\Film 2011\\film.mkv';
  const lib = { movies: [{ key: '1', tmdbId: 489 }], shows: [], index: new Map([['1', { files: [file] }]]) };
  /** @param {boolean} applied whether Jellyfin does it although no answer came */
  const setUp = (applied) => {
    const title = { id: 'a'.repeat(32), type: 'movie', path: file, tmdbId: '7' };
    const seen = { asked: 0, warnings: 0 };
    const jellyfin = {
      configured: true,
      listTitles: async () => [{ ...title }],
      identify: async () => {
        seen.asked += 1;
        if (applied) title.tmdbId = '489';
        throw new Error('Jellyfin did not answer in time');
      },
    };
    const logger = { info() {}, error() {}, debug() {}, warn() { seen.warnings += 1; } };
    const matcher = createJellyfinMatcher(/** @type {any} */ ({ jellyfin, getLibrary: async () => lib, logger }));
    return { matcher, seen };
  };

  const slow = setUp(true);
  for (let i = 0; i < 3; i++) await slow.matcher.check();
  assert.deepEqual(slow.seen, { asked: 1, warnings: 0 }, 'it was done, so nothing is reported or asked again');

  const refused = setUp(false);
  for (let i = 0; i < 4; i++) await refused.matcher.check();
  assert.deepEqual(refused.seen, { asked: 2, warnings: 1 }, 'asked once more, then reported once');
});

// --- The Library tab from Jellyfin -----------------------------------------

const { buildJellyfinLibrary } = require('../src/jellyfinLibrary');
const { isAllowed } = require('../src/access');

const FIGHT_CLUB = 'a'.repeat(32); // a movie with a poster and TMDB 550
const BARE_MOVIE = 'b'.repeat(32); // a movie with no TMDB id and no poster
const THE_WIRE = 'c'.repeat(32); // a show with a poster and TMDB 1400
const NO_SHOW = 'd'.repeat(32); // an episode whose show is not in the library
const EPISODE_COUNT = 1203; // in the library, paged 500 at a time
const TAILNET = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*', PUBLIC_URL: 'https://jarvis.example.ts.net' };
const WRITE = { 'x-requested-with': 'jarvis' };
const viaServe = (/** @type {string} */ login) => ({ 'x-forwarded-for': '100.101.102.103', 'tailscale-user-login': login, 'tailscale-user-name': 'Someone' });

/** @param {number} n a 32-character hex id */
const hexId = (n) => `e${n.toString(16).padStart(31, '0')}`;

/** The fake library: two movies, two shows' worth of episodes (one orphan), and posters. */
function libraryItems() {
  const episodes = [];
  for (let n = 1; n <= 600; n++) episodes.push({ Id: hexId(n), Name: `Episode ${n}`, SeriesId: THE_WIRE, ParentIndexNumber: 1, IndexNumber: n, MediaSources: [{ Size: 1000 }] });
  for (let n = 1; n <= 603; n++) episodes.push({ Id: hexId(1000 + n), Name: `Season two ${n}`, SeriesId: THE_WIRE, ParentIndexNumber: 2, IndexNumber: n, MediaSources: [{ Size: 1000 }] });
  episodes.push({ Id: hexId(9999), Name: 'Orphan', SeriesId: NO_SHOW, ParentIndexNumber: 1, IndexNumber: 1, MediaSources: [{ Size: 1 }] });
  return {
    Movie: [
      {
        Id: FIGHT_CLUB, Name: 'Fight Club', ProductionYear: 1999, ProviderIds: { Tmdb: '550' }, DateCreated: '2024-01-02T03:04:05.0000000Z',
        ImageTags: { Primary: 'tag' }, MediaSources: [{ Size: 2_000_000_000, MediaStreams: [{ Type: 'Video', Height: 1080 }] }],
      },
      { Id: BARE_MOVIE, Name: 'Home Video', MediaSources: [{ Size: 500, MediaStreams: [{ Type: 'Video', Height: 2160 }] }] },
    ],
    Series: [{ Id: THE_WIRE, Name: 'The Wire', ProductionYear: 2002, ProviderIds: { Tmdb: '1400' }, ImageTags: { Primary: 'tag' }, DateCreated: '2023-05-01T00:00:00Z' }],
    Episode: episodes,
  };
}

/**
 * A stand-in Jellyfin for the library: pages its items, serves posters, and
 * answers 404 for a title with no poster.
 * @param {{ method: string, url: URL, headers: Record<string, string> }} call
 */
function libraryFake(call) {
  if (!String(call.headers.Authorization || '').includes(`Token="${KEY}"`)) return json({}, 401);
  if (call.url.pathname === '/System/Info') return json({ Id: SERVER, Version: '12.4.0' });
  if (call.url.pathname === '/Items') {
    const type = String(call.url.searchParams.get('IncludeItemTypes'));
    const all = libraryItems()[/** @type {'Movie' | 'Series' | 'Episode'} */ (type)] || [];
    const start = Number(call.url.searchParams.get('StartIndex') || 0);
    const limit = Number(call.url.searchParams.get('Limit') || 100);
    return json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length, StartIndex: start });
  }
  const image = /^\/Items\/([0-9a-f]{32})\/Images\/Primary$/.exec(call.url.pathname);
  if (image) {
    if (image[1] !== THE_WIRE && image[1] !== FIGHT_CLUB) return new Response('', { status: 404 });
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { 'content-type': 'image/jpeg' } });
  }
  return undefined;
}

test('jellyfin library: pages through every item and asks only for the fields the Library needs', async () => {
  const { jellyfin, calls } = client(libraryFake);
  const lib = await jellyfin.listLibrary();
  assert.equal(lib.movies.length, 2);
  assert.equal(lib.series.length, 1);
  assert.equal(lib.episodes.length, EPISODE_COUNT + 1, 'every episode is read, the orphan included');
  const episodeCalls = calls.filter((c) => c.url.searchParams.get('IncludeItemTypes') === 'Episode');
  assert.deepEqual(episodeCalls.map((c) => c.url.searchParams.get('StartIndex')), ['0', '500', '1000'], 'three pages of 500');
  for (const c of calls.filter((x) => x.url.pathname === '/Items')) {
    const fields = String(c.url.searchParams.get('Fields'));
    assert.ok(!/MediaStreams|Overview|People|Genres|Path/.test(fields), `no heavy fields: ${fields}`);
    assert.equal(c.url.searchParams.get('IsVirtualItem'), 'false', 'placeholders for missing episodes are skipped');
  }
  assert.equal(calls.filter((c) => c.url.pathname === '/Items').length, 5, 'movies (1 page), shows (1), episodes (3)');
});

test('jellyfin library: the shapes are the Plex library\'s, with no Jellyfin address or key in them', async (t) => {
  const app = await startApp({
    env: { JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' },
    upstream: (call) => (isJellyfin(call) ? libraryFake(call) : undefined),
  });
  t.after(app.close);
  const res = await app.api('/api/jellyfin/library');
  assert.equal(res.status, 200);
  assert.equal(res.data.canDelete, false, 'Jellyfin titles are never deleted from here');
  const movie = res.data.movies.find((/** @type {any} */ m) => m.key === FIGHT_CLUB);
  assert.deepEqual(Object.keys(movie).sort(), ['addedAt', 'key', 'lastViewedAt', 'resolution', 'size', 'slug', 'thumb', 'tmdbId', 'title', 'watched', 'year'].sort());
  assert.equal(movie.tmdbId, 550);
  assert.equal(movie.size, 2_000_000_000);
  assert.equal(movie.resolution, '1080');
  assert.equal(movie.thumb, FIGHT_CLUB, 'a poster is named by id; the page asks Jarvis for it');
  assert.equal(movie.addedAt, Date.parse('2024-01-02T03:04:05Z') / 1000, 'added in seconds, as Plex gives it');
  const bare = res.data.movies.find((/** @type {any} */ m) => m.key === BARE_MOVIE);
  assert.equal(bare.tmdbId, null);
  assert.equal(bare.thumb, '', 'no poster means no poster name');
  assert.equal(bare.resolution, '4k');
  const show = res.data.shows.find((/** @type {any} */ s) => s.key === THE_WIRE);
  assert.equal(show.episodeCount, EPISODE_COUNT, 'the orphan is not counted');
  assert.equal(show.watchedCount, 0);
  assert.deepEqual(show.seasons.map((/** @type {any} */ s) => [s.index, s.title, s.episodes.length]), [[1, 'Season 1', 600], [2, 'Season 2', 603]]);
  assert.deepEqual(Object.keys(show.seasons[0].episodes[0]).sort(), ['index', 'key', 'size', 'title', 'watched']);
  assert.equal(show.seasons[0].episodes[0].index, 1, 'episodes in order');
  const text = JSON.stringify(res.data);
  assert.ok(!text.includes(KEY) && !text.includes('8096') && !text.includes('127.0.0.1'), 'nothing Jellyfin-side in the answer');
});

test('jellyfin library: a fresh read goes to Jellyfin, and an outage keeps the last answer (then says so)', async (t) => {
  let down = false;
  const app = await startApp({
    env: { JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' },
    upstream: (call) => (isJellyfin(call) && !down ? libraryFake(call) : undefined),
  });
  t.after(app.close);
  assert.equal((await app.api('/api/jellyfin/library')).status, 200);
  const before = app.calls.filter(isJellyfin).length;
  assert.equal((await app.api('/api/jellyfin/library')).status, 200);
  assert.equal(app.calls.filter(isJellyfin).length, before, 'the second read is from the cache');
  down = true;
  assert.equal((await app.api('/api/jellyfin/library?fresh=1')).status, 200, 'a failed fresh read keeps the last answer');
});

test('jellyfin library: an outage with nothing kept answers 502 with a Jellyfin sentence and no address', async (t) => {
  const app = await startApp({
    env: { JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' },
    upstream: () => undefined,
  });
  t.after(app.close);
  const res = await app.api('/api/jellyfin/library');
  assert.equal(res.status, 502);
  assert.match(res.data.error, /Jellyfin/);
  assert.ok(!JSON.stringify(res.data).includes(KEY) && !JSON.stringify(res.data).includes('127.0.0.1'));
});

test('jellyfin posters and the Play link: validated, sized, and never the Jellyfin address', async (t) => {
  const app = await startApp({
    env: { JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' },
    upstream: (call) => (isJellyfin(call) ? libraryFake(call) : undefined),
  });
  t.after(app.close);
  for (const bad of ['/api/jellyfin/thumb', '/api/jellyfin/thumb?id=../../x', `/api/jellyfin/thumb?id=${'a'.repeat(31)}`, '/api/jellyfin/item/nope']) {
    assert.equal((await app.api(bad)).status, 400, bad);
  }
  const poster = await app.api(`/api/jellyfin/thumb?id=${THE_WIRE}&w=5000`);
  assert.equal(poster.status, 200);
  assert.equal(poster.headers.get('content-type'), 'image/jpeg');
  assert.match(String(poster.headers.get('cache-control')), /max-age=86400/);
  const sized = app.calls.filter(isJellyfin).find((c) => c.url.pathname === `/Items/${THE_WIRE}/Images/Primary`);
  assert.equal(sized.url.searchParams.get('maxWidth'), '800', 'a width is capped');
  assert.equal((await app.api(`/api/jellyfin/thumb?id=${BARE_MOVIE}`)).status, 404, 'no poster is a 404, not an outage');
  const item = await app.api(`/api/jellyfin/item/${FIGHT_CLUB}`);
  assert.equal(item.status, 200);
  assert.equal(item.data.url, `https://jarvis.example.ts.net:8920/web/#/details?id=${FIGHT_CLUB}&serverId=${SERVER}`);
});

test('jellyfin library: when Jellyfin is not set up every Jellyfin route says so', async (t) => {
  const app = await startApp({ upstream: () => undefined });
  t.after(app.close);
  assert.equal((await app.api('/api/jellyfin/library')).status, 409);
  assert.equal((await app.api(`/api/jellyfin/thumb?id=${THE_WIRE}`)).status, 409);
  assert.equal((await app.api(`/api/jellyfin/item/${THE_WIRE}`)).status, 409);
  assert.equal(app.calls.filter(isJellyfin).length, 0);
});

test('jellyfin: the Plex delete never takes a Jellyfin id', async (t) => {
  const app = await startApp({
    env: { JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' },
    upstream: (call) => (isJellyfin(call) ? libraryFake(call) : undefined),
  });
  t.after(app.close);
  // Jellyfin ids are 32 hex characters; the delete takes digits only and checks the Plex library.
  const bad = await app.api('/api/plex/delete', { method: 'POST', body: { pin: '4321', key: FIGHT_CLUB, title: 'Fight Club' }, headers: WRITE });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error, 'Missing item key');
  const wrongPin = await app.api('/api/plex/delete', { method: 'POST', body: { pin: '0000', key: FIGHT_CLUB, title: 'Fight Club' }, headers: WRITE });
  assert.equal(wrongPin.status, 403);
  assert.equal(app.calls.filter((c) => c.method === 'DELETE').length, 0, 'nothing is deleted anywhere');
});

test('jellyfin access: members read the Jellyfin library like the Plex one, and no more', () => {
  const plexLibrary = isAllowed('member', 'GET', '/plex/library');
  assert.equal(isAllowed('member', 'GET', '/jellyfin/library'), plexLibrary, 'same as the Plex library');
  assert.equal(isAllowed('agent', 'GET', '/jellyfin/library'), isAllowed('agent', 'GET', '/plex/library'));
  assert.equal(isAllowed('member', 'GET', '/jellyfin/thumb'), true);
  assert.equal(isAllowed('member', 'GET', `/jellyfin/item/${FIGHT_CLUB}`), true, 'Play in Jellyfin, as Plex\'s playable');
  assert.equal(isAllowed('agent', 'GET', `/jellyfin/item/${FIGHT_CLUB}`), false);
  assert.equal(isAllowed('member', 'DELETE', `/jellyfin/library/${FIGHT_CLUB}`), false);
  assert.equal(isAllowed('member', 'POST', '/plex/delete'), false, 'deleting stays the owner\'s');
  assert.equal(isAllowed('member', 'GET', '/jellyfin/movie/550'), false, 'the title lookup stays owner-only');
  assert.equal(isAllowed('member', 'PUT', '/me/library'), true, 'each person picks their own library');
  assert.equal(isAllowed('agent', 'PUT', '/me/library'), false, 'read-only tokens cannot change anything');
});

test('library choice: Plex by default, Jellyfin only where it is set up, and kept per person', async (t) => {
  const plain = await startApp({ upstream: () => undefined });
  t.after(plain.close);
  assert.equal((await plain.api('/api/me')).data.library, 'plex');
  assert.equal((await plain.api('/api/me/library', { method: 'PUT', body: { library: 'jellyfin' }, headers: WRITE })).status, 409, 'not set up');
  assert.equal((await plain.api('/api/me/library', { method: 'PUT', body: { library: 'tv' }, headers: WRITE })).status, 400);
  assert.deepEqual((await plain.api('/api/me/library', { method: 'PUT', body: { library: 'plex' }, headers: WRITE })).data, { library: 'plex' });
});

test('library choice: saved across a restart, and each Tailscale person has their own', async (t) => {
  const env = { ...TAILNET, JELLYFIN_API_KEY: KEY, JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' };
  const app = await startApp({ env, upstream: (call) => (isJellyfin(call) ? libraryFake(call) : undefined) });
  const owner = viaServe('owner@example.com');
  const kid = viaServe('kid@example.com');
  assert.equal((await app.api('/api/me/library', { method: 'PUT', body: { library: 'jellyfin' }, headers: { ...kid, ...WRITE } })).status, 200);
  assert.equal((await app.api('/api/me', { headers: kid })).data.library, 'jellyfin');
  assert.equal((await app.api('/api/me', { headers: owner })).data.library, 'plex', 'the owner keeps Plex');
  assert.equal((await app.api('/api/jellyfin/library', { headers: kid })).status, 200, 'a member reads the Jellyfin library');

  const token = (await app.api('/api/access/tokens', { method: 'POST', body: { label: 'Dashboard script' }, headers: { ...owner, ...WRITE } })).data.token;
  const agent = { authorization: `Bearer ${token}` };
  assert.equal((await app.api('/api/jellyfin/library', { headers: agent })).status, 200, 'a read-only token reads it');
  const change = await app.api('/api/me/library', { method: 'PUT', body: { library: 'plex' }, headers: { ...agent, ...WRITE } });
  assert.equal(change.status, 403, 'and cannot change it');
  await app.close({ keepFiles: true });

  const again = await startApp({ env, rootDir: app.rootDir, upstream: (call) => (isJellyfin(call) ? libraryFake(call) : undefined) });
  t.after(again.close);
  assert.equal((await again.api('/api/me', { headers: kid })).data.library, 'jellyfin', 'still Jellyfin after a restart');
});

test('jellyfin library model: an empty library is an empty answer', () => {
  assert.deepEqual(buildJellyfinLibrary({ movies: [], series: [], episodes: [] }), { movies: [], shows: [] });
});

test('jellyfin library: resolutions are named as Plex names them', () => {
  const nameOf = (/** @type {object} */ size) => buildJellyfinLibrary({
    movies: [{ Id: FIGHT_CLUB, Name: 'Film', MediaSources: [{ MediaStreams: [{ Type: 'Video', ...size }] }] }], series: [], episodes: [],
  }).movies[0].resolution;
  assert.equal(nameOf({ Width: 1920, Height: 800 }), '1080', 'a wide film');
  assert.equal(nameOf({ Width: 1440, Height: 1080 }), '1080', 'an old show');
  assert.equal(nameOf({ Width: 3840, Height: 1600 }), '4k');
  assert.equal(nameOf({ Width: 1280, Height: 536 }), '720');
  assert.equal(nameOf({ Width: 720, Height: 576 }), '576');
  assert.equal(nameOf({ Width: 640, Height: 480 }), '480');
  assert.equal(nameOf({}), '', 'a file Jellyfin has not read');
});

test('jellyfin: what a title page says about the copy on disk, without a path', async () => {
  const media = [{ Path: '/media/film.mkv', MediaStreams: [{ Type: 'Video', Codec: 'h264' }, { Type: 'Audio', Codec: 'aac', Channels: 2 }, { Type: 'Subtitle', Language: 'eng' }] }];
  const { jellyfin } = client((call) => (call.url.pathname === '/Items' ? json({ Items: [{ Id: MOVIE, Overview: 'A home film.', MediaSources: media }] }) : fakeJellyfin(call)));
  assert.deepEqual(await jellyfin.titleInfo(MOVIE), { summary: 'A home film.', video: 'H264', audio: 'AAC 2ch', subtitles: ['eng'] });
  assert.deepEqual(await jellyfin.titleInfo('nonsense'), { summary: '', video: '', audio: '', subtitles: [] });
});
