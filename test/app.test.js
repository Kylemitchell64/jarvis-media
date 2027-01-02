'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { startApp, json, text, plexFixture, plexHandler } = require('./helpers');

const realFetchRaw = globalThis.fetch;

const isTmdb = (/** @type {{ url: URL }} */ call) => call.url.host === 'api.themoviedb.org';
const isQbt = (/** @type {{ url: URL }} */ call) => call.url.port === '8080';

// --- request guards ---

test('refuses a DNS name it does not know (DNS rebinding), accepts IPs and its own names', async (t) => {
  const app = await startApp();
  t.after(app.close);
  // fetch() will not send a forged Host header, so use a raw HTTP request.
  const get = (/** @type {string} */ host) =>
    new Promise((resolve, reject) => {
      const { hostname, port } = new URL(app.base);
      http.get({ hostname, port, path: '/api/disk', headers: { host } }, (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      }).on('error', reject);
    });
  assert.equal((await get('attacker.example:8090')).status, 403);
  assert.equal((await get('192.168.1.50:8090')).status, 200);
  assert.equal((await get('localhost:8090')).status, 200);
  assert.equal((await get('test-pc.local:8090')).status, 200);
  assert.equal((await get('[::1]:8090')).status, 200);
});

test('refuses state-changing requests sent by another website', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const put = (/** @type {Record<string, string>} */ headers) =>
    app.api('/api/watchlist/movie/1', { method: 'PUT', body: { title: 'x' }, headers });
  assert.equal((await put({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await put({ 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await put({ origin: app.base })).status, 200, 'the page itself is same-origin');
  assert.equal((await put({})).status, 200, 'non-browser clients send no Origin');
});

test('sets security headers and answers unknown API routes with JSON', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const page = await app.api('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('x-powered-by'), null);
  const missing = await app.api('/api/nope');
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.data, { error: 'No such API route' });
  assert.equal((await app.api('/api/search', { method: 'POST', body: '{bad', headers: { 'content-type': 'application/json' } })).status, 400);
});

test('the web font is served by Jarvis, and nothing on the page loads from another site', async (t) => {
  const publicDir = path.join(__dirname, '..', 'public');
  const app = await startApp();
  t.after(app.close);
  const font = await realFetchRaw(`${app.base}/fonts/inter-latin.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2');
  const csp = (await app.api('/')).headers.get('content-security-policy') || '';
  assert.match(csp, /font-src 'self'/);
  assert.doesNotMatch(csp, /googleapis|gstatic/);
  for (const file of ['index.html', 'theme.js', 'style.css', 'fonts/inter.css']) {
    assert.doesNotMatch(fs.readFileSync(path.join(publicDir, file), 'utf8'), /https?:\/\/(?!www\.youtube-nocookie\.com)[a-z0-9.-]+\.[a-z]{2,}\//i, file);
  }
});

test('the site is installable: a manifest whose icons exist at their stated sizes', async (t) => {
  const publicDir = path.join(__dirname, '..', 'public');
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.ok(manifest.icons.some((/** @type {{ purpose: string }} */ i) => i.purpose === 'maskable'));
  /** @type {Array<{ src: string, sizes: string }>} */
  const icons = [...manifest.icons, { src: '/icons/apple-touch-icon.png', sizes: '180x180' }];
  for (const icon of icons) {
    const file = fs.readFileSync(path.join(publicDir, icon.src));
    if (icon.sizes === 'any') continue;
    // A PNG's width and height are the first two fields of its IHDR chunk.
    assert.equal(`${file.readUInt32BE(16)}x${file.readUInt32BE(20)}`, icon.sizes, icon.src);
  }
  const sizes = icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'), 'browsers need 192 and 512 icons');
  assert.match(fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8'), /<link rel="manifest" href="\/manifest.webmanifest">/);

  // Served with the type browsers expect.
  const app = await startApp();
  t.after(app.close);
  fs.copyFileSync(path.join(publicDir, 'manifest.webmanifest'), path.join(app.rootDir, 'public', 'manifest.webmanifest'));
  const res = await app.api('/manifest.webmanifest');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/manifest\+json/);
});

// --- TMDB-backed routes ---

test('details: validates the path so nothing but /movie|tv/<id> can reach TMDB', async (t) => {
  const app = await startApp({ upstream: (call) => (isTmdb(call) ? json({ id: 1 }) : undefined) });
  t.after(app.close);
  for (const bad of ['/api/details/person/1', '/api/details/movie/abc', '/api/details/movie/1%2F..%2F..%2Faccount', '/api/details/tv/0']) {
    assert.equal((await app.api(bad)).status, 400, bad);
  }
  assert.equal(app.calls.length, 0, 'invalid requests never leave the server');
  assert.equal((await app.api('/api/details/tv/1438')).status, 200);
  assert.equal(app.calls[0].url.pathname, '/3/tv/1438');
  assert.match(app.calls[0].url.searchParams.get('append_to_response') || '', /videos/);
});

test('lists are cached: two page loads cost one TMDB call', async (t) => {
  const app = await startApp({ upstream: (call) => (isTmdb(call) ? json({ results: [{ id: 1 }] }) : undefined) });
  t.after(app.close);
  await app.api('/api/trending/movie');
  await app.api('/api/trending/movie');
  await app.api('/api/trending/anything-else'); // historic behaviour: not "tv" means "movie"
  assert.equal(app.calls.length, 1);
  await app.api('/api/trending/tv');
  assert.equal(app.calls.length, 2);
});

test('home: every row in one answer, sharing the cache with the single-row routes', async (t) => {
  const { HOME_ROWS } = require('../src/home');
  const app = await startApp({
    upstream: (call) => {
      if (!isTmdb(call)) return undefined;
      // One failing row must not take the others down.
      if (call.url.searchParams.get('with_genres') === '27') return text('boom', 503);
      return json({ results: [{ id: 1, poster_path: '/a.jpg' }, { id: 2 }] });
    },
  });
  t.after(app.close);
  const res = await app.api('/api/home');
  assert.equal(res.status, 200);
  assert.equal(res.data.rows.length, HOME_ROWS.length);
  const trending = res.data.rows.find((/** @type {{ key: string }} */ r) => r.key === 'trendingMovies');
  assert.deepEqual(trending.items.map((/** @type {{ id: number }} */ i) => i.id), [1], 'items without a poster are dropped');
  assert.deepEqual(res.data.rows.find((/** @type {{ title: string }} */ r) => r.title === 'Horror').items, []);
  assert.doesNotMatch(JSON.stringify(res.data), /api_key|test-key/);

  const before = app.calls.length;
  await app.api('/api/trending/movie');
  await app.api('/api/discover/movie?provider=8');
  await app.api('/api/top-rated/movie');
  assert.equal(app.calls.length, before, 'the single-row routes reuse what home fetched');
});

test('warmup: fills the home rows and their posters, and a refresh asks TMDB again', async (t) => {
  const app = await startApp({
    upstream: (call) => {
      if (call.url.host === 'image.tmdb.org') return new Response(Buffer.from('jpeg'), { headers: { 'content-type': 'image/jpeg' } });
      if (!isTmdb(call)) return undefined;
      return json({ results: [{ id: 1, poster_path: '/abcdefgh1.jpg', backdrop_path: '/abcdefgh2.jpg' }] });
    },
  });
  t.after(app.close);
  const first = await app.services.warmup.warm();
  assert.ok(first);
  assert.equal(first.images, 2, 'one poster shared by every row, plus the hero backdrop');
  const tmdbCalls = () => app.calls.filter(isTmdb).length;
  const afterWarm = tmdbCalls();
  await app.api('/api/home');
  assert.equal(tmdbCalls(), afterWarm, 'a visitor after the warm costs no TMDB call');
  await app.services.warmup.warm({ refresh: true });
  assert.equal(tmdbCalls(), afterWarm * 2 - 1, 'the timed refresh reloads every row; release dates keep their own, longer life');
});

test('warmup: does nothing without a TMDB key, and a failed refresh keeps the old rows', async (t) => {
  const off = await startApp({ env: { TMDB_API_KEY: '' } });
  t.after(off.close);
  assert.equal(await off.services.warmup.warm(), null);
  assert.equal(off.calls.length, 0);

  let down = false;
  const app = await startApp({
    upstream: (call) => {
      if (!isTmdb(call)) return undefined;
      return down ? text('boom', 503) : json({ results: [{ id: 5, poster_path: '/abcdefgh1.jpg' }] });
    },
  });
  t.after(app.close);
  await app.api('/api/home');
  down = true;
  await app.services.warmup.warm({ refresh: true });
  const res = await app.api('/api/home');
  assert.equal(res.status, 200);
  assert.equal(res.data.rows[0].items[0].id, 5);
});

test('home: a clean error when every row fails', async (t) => {
  const app = await startApp({ env: { TMDB_API_KEY: '' } });
  t.after(app.close);
  const res = await app.api('/api/home');
  assert.equal(res.status, 503);
  assert.match(res.data.error, /TMDB_API_KEY/);
});

test('TMDB outage: serves the last good answer, and reports a clean error when there is none', async (t) => {
  let time = 0;
  let down = false;
  const app = await startApp({
    now: () => time,
    upstream: (call) => {
      if (!isTmdb(call)) return undefined;
      return down ? text('boom', 503) : json({ results: [{ id: 7 }] });
    },
  });
  t.after(app.close);
  assert.equal((await app.api('/api/popular/movie')).status, 200);
  down = true;
  time = 60 * 60 * 1000; // an hour later the cached copy has expired
  const stale = await app.api('/api/popular/movie');
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.data, { results: [{ id: 7 }] });

  const cold = await app.api('/api/popular/tv');
  assert.equal(cold.status, 502);
  assert.doesNotMatch(JSON.stringify(cold.data), /api_key|test-key|themoviedb\.org/);
});

test('a TMDB 404 is a 404, not an outage, and does not trip the breaker', async (t) => {
  const app = await startApp({ upstream: (call) => (isTmdb(call) ? json({ status_code: 34 }, 404) : undefined) });
  t.after(app.close);
  for (let i = 1; i <= 8; i++) assert.equal((await app.api(`/api/details/movie/${i}`)).status, 404);
  assert.equal((await app.api('/api/health')).data.services.tmdb, 'ok');
});

test('after an outage the status finds out by itself that TMDB is back', async (t) => {
  let time = Date.now();
  let online = false;
  let asked = 0;
  const app = await startApp({
    now: () => time,
    upstream: (call) => {
      if (!isTmdb(call)) return undefined;
      asked++;
      if (!online) throw new TypeError('fetch failed');
      return json({ images: {} });
    },
  });
  t.after(app.close);
  const status = async () => (await app.api('/api/health')).data.services.tmdb;
  for (let i = 1; i <= 5; i++) await app.api(`/api/details/movie/${i}`);
  assert.equal(await status(), 'down');

  const before = asked;
  time += 16 * 1000;
  assert.equal(await status(), 'down');
  assert.equal(asked, before, 'not asked again during the pause');

  time += 60 * 1000;
  assert.equal(await status(), 'down', 'still off');
  assert.ok(asked > before, 'asked once the pause is over');

  online = true;
  time += 60 * 1000;
  assert.equal(await status(), 'ok', 'back, though nobody opened a title');
});

test('without a TMDB key the server still runs and says what is missing', async (t) => {
  const app = await startApp({ env: { TMDB_API_KEY: '' } });
  t.after(app.close);
  const res = await app.api('/api/trending/movie');
  assert.equal(res.status, 503);
  assert.match(res.data.error, /TMDB_API_KEY/);
  assert.equal((await app.api('/api/health')).data.services.tmdb, 'unconfigured');
});

test('collection: a film series in release order, unreleased parts last', async (t) => {
  const app = await startApp({
    upstream: (call) => (isTmdb(call) && call.url.pathname === '/3/collection/10'
      ? json({ name: 'Star Wars Collection', parts: [{ id: 3, release_date: '1983-05-25' }, { id: 9, release_date: '' }, { id: 1, release_date: '1977-05-25' }] })
      : undefined),
  });
  t.after(app.close);
  assert.equal((await app.api('/api/collection/abc')).status, 400);
  const res = await app.api('/api/collection/10');
  assert.equal(res.data.name, 'Star Wars Collection');
  assert.deepEqual(res.data.parts.map((/** @type {{ id: number }} */ p) => p.id), [1, 3, 9]);
});

test('search and discover validate their parameters', async (t) => {
  const app = await startApp({ upstream: (call) => (isTmdb(call) ? json({ results: [] }) : undefined) });
  t.after(app.close);
  assert.equal((await app.api('/api/search')).status, 400);
  assert.equal((await app.api(`/api/search?q=${'x'.repeat(201)}`)).status, 400);
  assert.equal((await app.api('/api/discover/movie?genre=28%26api_key%3Dx')).status, 400);
  assert.equal((await app.api('/api/discover/movie?page=9999')).status, 400);
  assert.equal((await app.api('/api/discover/movie?provider=8&genre=28,12&page=2')).status, 200);
  const sent = app.calls[0].url.searchParams;
  assert.equal(sent.get('with_watch_providers'), '8');
  assert.equal(sent.get('watch_region'), 'US');
  assert.equal(sent.get('page'), '2');
});

// --- Plex library and delete ---

test('library and owned: the Plex token is sent to Plex and never to the browser', async (t) => {
  const app = await startApp({
    upstream: (call) => {
      if (isTmdb(call)) return json({ seasons: [{ season_number: 1, episode_count: 13 }], last_episode_to_air: { season_number: 1, episode_number: 13 } });
      return plexHandler(plexFixture())(call);
    },
  });
  t.after(app.close);
  const library = await app.api('/api/plex/library');
  assert.equal(library.status, 200);
  assert.equal(library.data.movies.length, 2);
  assert.equal(library.data.canDelete, true);
  const owned = await app.api('/api/plex/owned');
  assert.deepEqual(owned.data.shows['1438'], { key: '20', have: 2, aired: 13, complete: false, seasons: { 1: [1, 2] }, slug: '' });

  const plexCalls = app.calls.filter((c) => c.url.port === '32400');
  assert.ok(plexCalls.length > 0);
  for (const call of plexCalls) {
    assert.equal(call.headers['X-Plex-Token'], 'plex-secret-token');
    assert.equal(call.url.searchParams.has('X-Plex-Token'), false, 'the token must not be put in a URL');
  }
  const sentToBrowser = JSON.stringify(library.data) + JSON.stringify(owned.data);
  assert.doesNotMatch(sentToBrowser, /plex-secret-token/);
  assert.doesNotMatch(sentToBrowser, /C:\\\\/, 'file paths stay on the server');
});

test('thumb: only poster paths are proxied', async (t) => {
  const app = await startApp({
    upstream: (call) =>
      call.url.pathname === '/photo/:/transcode' ? new Response('IMG', { headers: { 'content-type': 'image/jpeg' } }) : undefined,
  });
  t.after(app.close);
  for (const bad of ['/library/sections', '/library/metadata/1/thumb/2/../../../prefs', '/:/prefs', 'http://evil/x', '']) {
    assert.equal((await app.api(`/api/plex/thumb?path=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
  assert.equal(app.calls.length, 0);
  const ok = await app.api('/api/plex/thumb?w=99999&path=%2Flibrary%2Fmetadata%2F10%2Fthumb%2F1');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/jpeg');
  assert.equal(app.calls[0].url.searchParams.get('width'), '800', 'width is clamped');
});

test('delete: every guard refuses without touching Plex, then one clean delete goes through', async (t) => {
  const fixture = plexFixture();
  /** @type {string[]} */
  const deleted = [];
  const app = await startApp({
    upstream: (call) => {
      if (call.method === 'DELETE' && call.url.port === '32400') {
        deleted.push(call.url.pathname);
        return text('', 200);
      }
      return plexHandler(fixture)(call);
    },
  });
  t.after(app.close);
  const del = (/** @type {unknown} */ body) => app.api('/api/plex/delete', { method: 'POST', body });

  assert.equal((await del({ key: '10', title: 'Heat' })).status, 403, 'no PIN');
  assert.equal((await del({ key: '10', title: 'Heat', pin: '0000' })).status, 403, 'wrong PIN');
  assert.equal((await del({ key: '../10', pin: '4321' })).status, 400, 'malformed key');
  assert.equal((await del({ key: '999', pin: '4321' })).status, 404, 'not in the library');
  assert.equal((await del({ key: '10', title: 'Something Else', pin: '4321' })).status, 409, 'name changed');
  assert.equal((await del({ key: '3', pin: '4321' })).status, 404, 'a section id is not an item');
  assert.deepEqual(deleted, [], 'nothing was deleted by a refused request');

  const ok = await del({ key: '22', title: 'The Wire – Season 1', pin: '4321' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data, { success: true, type: 'season', title: 'The Wire – Season 1', files: 2, filesLeft: 0, freedBytes: 3000 });
  assert.deepEqual(deleted, ['/library/metadata/22'], 'exactly one delete, sent exactly once');
});

test('delete: an episode that shares its file with another says so before both go', async (t) => {
  const fixture = /** @type {any} */ (plexFixture());
  const episodes = fixture['/library/sections/2/all?type=4'].Metadata;
  episodes[0].Media = episodes[1].Media; // episodes 2 and 1 of season 1
  const app = await startApp({ upstream: (call) => (call.method === 'DELETE' ? text('', 200) : plexHandler(fixture)(call)) });
  t.after(app.close);
  const season = (await app.api('/api/plex/library')).data.shows[0].seasons.find((/** @type {any} */ s) => s.index === 1);
  assert.deepEqual(season.episodes.map((/** @type {any} */ e) => e.sameFile), [[2], [1]]);
  assert.equal(season.size, 1000, 'one file, counted once');
  const body = { key: '31', title: 'The Wire – S01E01', pin: '4321' };
  const refused = await app.api('/api/plex/delete', { method: 'POST', body });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /S01E02/);
  assert.equal((await app.api('/api/plex/delete', { method: 'POST', body: { ...body, sameFile: true } })).status, 200);
});

test('delete: a listing that Plex began before it is not handed out after it', async (t) => {
  const fixture = plexFixture();
  let held = false;
  /** @type {() => void} */
  let release = () => undefined;
  const gate = new Promise((resolve) => { release = () => resolve(undefined); });
  let listings = 0;
  /** @type {Promise<any> | undefined} */
  let before;
  const app = await startApp({
    upstream: async (call) => {
      if (call.method === 'DELETE') {
        held = true; // someone opens the library while Plex deletes
        before = app.api('/api/plex/library?fresh=1');
        while (!listings) await new Promise((resolve) => setTimeout(resolve, 5));
        return text('', 200);
      }
      if (held && /\/library\/sections\/\d+\/all/.test(call.url.pathname)) {
        listings += 1;
        await gate;
      }
      return plexHandler(fixture)(call);
    },
  });
  t.after(app.close);
  await app.api('/api/plex/library');
  assert.equal((await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', title: 'Heat', pin: '4321' } })).status, 200);
  const began = listings;
  const after = app.api('/api/plex/library');
  for (let i = 0; i < 100 && listings === began; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const askedAgain = listings > began;
  release();
  await Promise.all([before, after]);
  assert.ok(askedAgain);
});

test('delete: reports files Plex left behind instead of claiming the space was freed', async (t) => {
  const app = await startApp({
    fileExists: async () => true,
    upstream: (call) => (call.method === 'DELETE' ? text('', 200) : plexHandler(plexFixture())(call)),
  });
  t.after(app.close);
  const res = await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', title: 'Heat', pin: '4321' } });
  assert.equal(res.status, 200);
  assert.equal(res.data.filesLeft, 1);
  assert.equal(res.data.freedBytes, null);
});

test('delete: a Plex refusal is reported and the lockout survives it', async (t) => {
  const app = await startApp({
    upstream: (call) => (call.method === 'DELETE' ? text('', 403) : plexHandler(plexFixture())(call)),
  });
  t.after(app.close);
  const del = (/** @type {string} */ pin) => app.api('/api/plex/delete', { method: 'POST', body: { key: '10', title: 'Heat', pin } });
  const refused = await del('4321');
  assert.equal(refused.status, 502);
  assert.match(refused.data.error, /Allow media deletion/);
  for (let i = 0; i < 5; i++) await del('nope');
  assert.equal((await del('4321')).status, 429);
});

test('delete: a movie open on a TV is refused with where to stop it, and nothing is sent to Plex', async (t) => {
  let deletes = 0;
  const fixture = {
    ...plexFixture(),
    '/status/sessions': { Metadata: [{ ratingKey: '10', type: 'movie', Player: { title: 'Master Bedroom TV', state: 'paused' } }] },
  };
  const app = await startApp({
    upstream: (call) => {
      if (call.method === 'DELETE') { deletes += 1; return text('', 200); }
      return plexHandler(fixture)(call);
    },
  });
  t.after(app.close);
  const res = await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', title: 'Heat', pin: '4321' } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /Heat is open in Plex on Master Bedroom TV/);
  assert.equal(deletes, 0);
});

test('delete: a Plex 400 (file still open) explains what to do', async (t) => {
  const app = await startApp({
    upstream: (call) => (call.method === 'DELETE' ? text('', 400) : plexHandler(plexFixture())(call)),
  });
  t.after(app.close);
  const res = await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', title: 'Heat', pin: '4321' } });
  assert.equal(res.status, 502);
  assert.match(res.data.error, /still open/);
});

test('delete is off when no PIN is configured', async (t) => {
  const app = await startApp({ env: { DELETE_PIN: '' }, upstream: plexHandler(plexFixture()) });
  t.after(app.close);
  assert.equal((await app.api('/api/plex/library')).data.canDelete, false);
  assert.equal((await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', pin: '' } })).status, 503);
});

test('plex home: continue watching and recently added, one card per show', async (t) => {
  const app = await startApp({
    upstream: (call) => {
      if (call.url.pathname === '/library/onDeck') {
        return json({ MediaContainer: { Metadata: [{ type: 'episode', ratingKey: 31, grandparentRatingKey: 20, grandparentTitle: 'The Wire', parentIndex: 1, index: 1, viewOffset: 10, duration: 40 }] } });
      }
      if (call.url.pathname === '/library/recentlyAdded') {
        return json({ MediaContainer: { Metadata: [
          { type: 'season', ratingKey: 22, parentRatingKey: 20, parentTitle: 'The Wire', title: 'Season 1' },
          { type: 'season', ratingKey: 23, parentRatingKey: 20, parentTitle: 'The Wire', title: 'Season 2' },
          { type: 'movie', ratingKey: 10, title: 'Heat' },
        ] } });
      }
      return plexHandler({})(call);
    },
  });
  t.after(app.close);
  const home = (await app.api('/api/plex/home')).data;
  assert.equal(home.machineId, 'machine-1');
  assert.equal(home.continueWatching[0].progress, 0.25);
  assert.deepEqual(home.recentlyAdded.map((/** @type {any} */ c) => c.libraryKey), ['20', '10']);
});

test('coming up: the next episode of a show in Plex within three weeks, from the cached show details', async (t) => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 19, 12);
  const airDate = '2026-12-24';
  const app = await startApp({
    now: () => now,
    upstream: (call) => {
      if (call.url.host === 'api.themoviedb.org' && call.url.pathname === '/3/tv/1438') {
        return json({ id: 1438, poster_path: '/abcdefgh1.jpg', number_of_episodes: 60, next_episode_to_air: { air_date: airDate, season_number: 6, episode_number: 2, name: 'Back' } });
      }
      return plexHandler(plexFixture())(call);
    },
  });
  t.after(app.close);
  const res = await app.api('/api/plex/upcoming');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.items, [{ id: 1438, media_type: 'tv', title: 'The Wire', poster_path: '/abcdefgh1.jpg', season: 6, episode: 2, name: 'Back', airDate: '2026-12-24' }]);
  const tmdbCalls = () => app.calls.filter((c) => c.url.host === 'api.themoviedb.org').length;
  const before = tmdbCalls();
  await app.api('/api/plex/owned');
  assert.equal(tmdbCalls(), before, 'the aired count reuses the same TMDB answer');

  const later = await startApp({
    now: () => now + 30 * DAY,
    upstream: (call) => (call.url.host === 'api.themoviedb.org'
      ? json({ next_episode_to_air: { air_date: airDate } })
      : plexHandler(plexFixture())(call)),
  });
  t.after(later.close);
  assert.deepEqual((await later.api('/api/plex/upcoming')).data.items, [], 'an air date already past is not "coming up"');
});

test('recommended: TMDB suggestions for what was watched, ranked by agreement, without what Plex has', async (t) => {
  const app = await startApp({
    upstream: (call) => {
      if (call.url.host !== 'api.themoviedb.org') return plexHandler(plexFixture())(call);
      if (call.url.pathname === '/3/movie/949/recommendations') {
        return json({ results: [
          { id: 1, title: 'Thief', poster_path: '/abcdefgh1.jpg', popularity: 5 },
          { id: 2, title: 'Collateral', poster_path: '/abcdefgh2.jpg', popularity: 50 },
          { id: 1438, title: 'Owned already', poster_path: '/abcdefgh3.jpg' },
          { id: 3, title: 'No poster' },
        ] });
      }
      if (call.url.pathname === '/3/tv/1438/recommendations') {
        return json({ results: [{ id: 1, title: 'Thief', poster_path: '/abcdefgh1.jpg', media_type: 'movie', popularity: 5 }, { id: 7, name: 'The Shield', poster_path: '/abcdefgh4.jpg', popularity: 9 }] });
      }
      return json({ results: [] });
    },
  });
  t.after(app.close);
  const res = await app.api('/api/plex/recommendations');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.items.map((/** @type {{ id: number, media_type: string }} */ i) => `${i.media_type}:${i.id}`), ['movie:1', 'movie:2', 'tv:7']);
});

test('now playing: Plex sessions for the owner only, with whether the video is converted', async (t) => {
  const app = await startApp({
    upstream: (call) => (call.url.pathname === '/status/sessions'
      ? json({ MediaContainer: { Metadata: [
        { type: 'episode', grandparentTitle: 'The Wire', parentIndex: 1, index: 3, title: 'The Buys', grandparentThumb: '/library/metadata/20/thumb/2', viewOffset: 600, duration: 2400,
          User: { title: 'Living room' }, Player: { title: 'onn. 4K Pro', state: 'paused' }, TranscodeSession: { videoDecision: 'transcode', audioDecision: 'copy' } },
        { type: 'movie', title: 'Heat', year: 1995, thumb: 'http://elsewhere/x.jpg', Player: { product: 'Plex Web', state: 'playing' } },
      ] } })
      : plexHandler(plexFixture())(call)),
  });
  t.after(app.close);
  const res = await app.api('/api/plex/playing');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.items[0], { title: 'The Wire', subtitle: 'S1 E3 \u00b7 The Buys', thumb: '/library/metadata/20/thumb/2', user: 'Living room', player: 'onn. 4K Pro', state: 'paused', progress: 0.25, transcode: 'video' });
  assert.equal(res.data.items[1].thumb, '', 'only Plex poster paths are passed on');
  assert.equal(res.data.items[1].transcode, '');
  assert.equal(res.data.items[1].player, 'Plex Web');
});

// --- qBittorrent-backed routes ---

test('add: only a link the server returned from a search can be added', async (t) => {
  /** @type {string[]} */
  const added = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [{ fileName: 'Big Buck Bunny 1080p WEB-DL', fileSize: 1e9, nbSeeders: 5, fileUrl: 'magnet:?xt=urn:btih:known' }] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        added.push(new URLSearchParams(call.body).get('urls') || '');
        return text('Ok.');
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((_u, i) => ({ hash: `h${i + 1}` })));
      return undefined;
    },
  });
  t.after(app.close);
  const add = (/** @type {unknown} */ body) => app.api('/api/library/add', { method: 'POST', body });

  assert.equal((await add({ url: 'magnet:?xt=urn:btih:known', title: 'x' })).status, 403, 'not searched yet');
  assert.equal((await add({ url: 'file:///C:/Windows/win.ini' })).status, 403);
  assert.equal((await add({ url: 'http://127.0.0.1:32400/' })).status, 403);
  assert.equal((await add({})).status, 400);
  assert.equal((await add({ url: ['magnet:?xt=urn:btih:known'] })).status, 400);
  assert.deepEqual(added, []);

  assert.equal((await app.api('/api/library/search/abc/processed')).status, 400);
  const results = await app.api('/api/library/search/7/processed');
  assert.equal(results.data.results.length, 1);
  assert.deepEqual((await add({ url: 'magnet:?xt=urn:btih:known', title: 'Big Buck Bunny' })).data, { success: true, hash: 'h1' });
  assert.deepEqual(added, ['magnet:?xt=urn:btih:known']);
});

test('catch up, whole show: one complete package is added instead of a download per season', async (t) => {
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const searched = [];
  const r = (/** @type {string} */ fileName, /** @type {string} */ id, /** @type {number} */ nbSeeders) => ({ fileName, fileSize: 3e9, nbSeeders, fileUrl: `magnet:?xt=urn:btih:${id}` });
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/start') { searched.push(new URLSearchParams(call.body).get('pattern') || ''); return json({ id: 5 }); }
      if (call.url.pathname === '/api/v2/search/status') return json([{ status: 'Stopped' }]);
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          r('Smiling Friends S02 1080p AMZN WEB-DL', 's2', 600),
          r('Smiling Friends: The Return S01-S03 1080p WEB-DL', 'other', 900),
          r('Smiling Friends S01-S03 1080p WEB-DL x265', 'all', 50),
        ] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') { added.push(new URLSearchParams(call.body).get('urls') || ''); return text('Ok.'); }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((_u, i) => ({ hash: `h${i + 1}` })));
      return undefined;
    },
  });
  t.after(app.close);
  const seasons = [1, 2, 3].map((season) => ({ season, missing: [1, 2, 3, 4, 5, 6, 7, 8] }));
  const res = await app.api('/api/library/catchup', { method: 'POST', body: { tmdbId: 126506, title: 'Smiling Friends', seasons, whole: true } });
  assert.equal(res.status, 202);
  for (let i = 0; i < 50 && !added.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(searched, ['Smiling Friends'], 'one whole-show search, no per-season searches');
  assert.deepEqual(added, ['magnet:?xt=urn:btih:all']);
});

test('catch up, whole show: a complete 1st season is not a complete package, so every season is added', async (t) => {
  /** @type {string[]} */
  const added = [];
  let pattern = '';
  const r = (/** @type {string} */ fileName, /** @type {string} */ id) => ({ fileName, fileSize: 3e9, nbSeeders: 90, fileUrl: `magnet:?xt=urn:btih:${id}` });
  const app = await startApp({
    sleep: async () => undefined,
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/start') { pattern = new URLSearchParams(call.body).get('pattern') || ''; return json({ id: 5 }); }
      if (call.url.pathname === '/api/v2/search/status') return json([{ status: 'Stopped' }]);
      if (call.url.pathname === '/api/v2/search/results') {
        const first = r('Show - The Complete 1st Season - GRP', 's1');
        if (pattern === 'Show S02') return json({ results: [r('Show S02 1080p WEB-DL', 's2')] });
        if (pattern === 'Show S03') return json({ results: [r('Show S03 1080p WEB-DL', 's3')] });
        return json({ results: [first] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') { added.push(new URLSearchParams(call.body).get('urls') || ''); return text('Ok.'); }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((_u, i) => ({ hash: `h${i + 1}` })));
      return undefined;
    },
  });
  t.after(app.close);
  const seasons = [1, 2, 3].map((season) => ({ season, missing: [1, 2, 3, 4] }));
  await app.api('/api/library/catchup', { method: 'POST', body: { tmdbId: 9, title: 'Show', seasons, whole: true } });
  let status;
  for (let i = 0; i < 100; i++) {
    status = (await app.api('/api/library/catchup/9')).data;
    if (!status.active) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(added, ['s1', 's2', 's3'].map((id) => `magnet:?xt=urn:btih:${id}`), status.message);
});

test('catch up: a site that does not answer costs one episode, not the rest of the season', async (t) => {
  /** @type {string[]} */
  const added = [];
  const r = (/** @type {number} */ ep) => ({ fileName: `Show S03E0${ep} 1080p WEB-DL`, fileSize: 1e9, nbSeeders: 90, fileUrl: `magnet:?xt=urn:btih:e${ep}` });
  const app = await startApp({
    sleep: async () => undefined,
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/start') return json({ id: 5 });
      if (call.url.pathname === '/api/v2/search/status') return json([{ status: 'Stopped' }]);
      if (call.url.pathname === '/api/v2/search/results') return json({ results: [r(4), r(5)] });
      if (call.url.pathname === '/api/v2/torrents/add') {
        const url = new URLSearchParams(call.body).get('urls') || '';
        if (url.endsWith('e4')) return text('refused by the site');
        added.push(url);
        return text('Ok.');
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((_u, i) => ({ hash: `h${i + 1}` })));
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/catchup', { method: 'POST', body: { tmdbId: 9, title: 'Show', seasons: [{ season: 3, missing: [4, 5] }] } });
  let status;
  for (let i = 0; i < 100; i++) {
    status = (await app.api('/api/library/catchup/9')).data;
    if (!status.active) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(added, ['magnet:?xt=urn:btih:e5']);
  assert.equal(status.message, 'Added 1 download. Some episodes of season 3 could not be added.');
});

test('search: qBittorrent sends its whole list again only when something was found since', async (t) => {
  let lists = 0;
  let total = 1;
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/status') return json([{ id: 1, status: 'Running', total }]);
      if (call.url.pathname !== '/api/v2/search/results') return undefined;
      lists += 1;
      return json({ results: Array.from({ length: total }, (_x, i) => ({ fileName: `Film 2026 1080p WEB-DL ${i}`, fileSize: (i + 1) * 1e9, nbSeeders: 50, fileUrl: `magnet:?xt=urn:btih:f${i}` })) });
    },
  });
  t.after(app.close);
  const poll = async () => (await app.api('/api/library/search/1/processed')).data.total;
  await poll();
  assert.deepEqual([await poll(), lists], [1, 1]);
  total = 2;
  assert.deepEqual([await poll(), lists], [2, 2]);
});

test('add: understands qBittorrent 5.1+ JSON answers, and "accepted" counts only once the torrent appears', async (t) => {
  /** @type {any} */
  let answer = { success_count: 1, failure_count: 0, pending_count: 0, added_torrent_ids: ['abc'] };
  let appears = true; // false: qBittorrent accepts the link, then cannot use it
  /** @type {{ hash: string }[]} */
  const inQbt = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          { fileName: 'Sinners 2025 1080p WEB-DL', fileSize: 2e9, nbSeeders: 700, fileUrl: 'magnet:?xt=urn:btih:s' },
          { fileName: 'Sinners 2025 1080p page link', fileSize: 2e9, nbSeeders: 900, fileUrl: 'https://example.org/Sinners-torrent-1.html' },
        ] });
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(inQbt);
      if (call.url.pathname === '/api/v2/torrents/add') {
        const accepted = typeof answer === 'object' ? (answer.success_count || answer.pending_count) : /^ok/i.test(answer);
        if (accepted && appears) inQbt.push({ hash: `t${inQbt.length + 1}` });
        return typeof answer === 'string' ? text(answer) : json(answer);
      }
      return undefined;
    },
  });
  t.after(app.close);
  const found = await app.api('/api/library/search/1/processed');
  assert.equal(found.data.results.length, 2, 'page links are offered too (resolved through the site plugin on add)');
  const pageAdd = await app.api('/api/library/add', {
    method: 'POST',
    body: { url: 'https://example.org/Sinners-torrent-1.html', title: 'Sinners', engine: 'not_installed' },
  });
  assert.equal(pageAdd.status, 422, 'a page link whose plugin is not installed cannot be resolved');
  const add = () => app.api('/api/library/add', { method: 'POST', body: { url: 'magnet:?xt=urn:btih:s', title: 'Sinners' } });

  assert.deepEqual((await add()).data, { success: true, hash: 't1' });
  answer = { success_count: 0, failure_count: 0, pending_count: 1 };
  assert.deepEqual((await add()).data, { success: true, hash: 't2' });
  appears = false;
  const lost = await add();
  assert.equal(lost.status, 422);
  assert.match(lost.data.error, /didn't hand over the torrent/);
  appears = true;
  answer = { success_count: 0, failure_count: 1, pending_count: 0 };
  assert.deepEqual((await add()).data, { success: true, duplicate: true });
  answer = 'Fails.';
  assert.deepEqual((await add()).data, { success: true, duplicate: true });
  answer = { error: 'something new' };
  assert.equal((await add()).status, 400);
});

test('add: links from a search before a server restart are still accepted after it', async (t) => {
  /** @type {string[]} */
  const added = [];
  /** @type {Parameters<typeof startApp>[0]['upstream']} */
  const upstream = (call) => {
    if (!isQbt(call)) return undefined;
    if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
    if (call.url.pathname === '/api/v2/search/results') {
      return json({ results: [{ fileName: 'Sinners 2025 1080p WEB-DL', fileSize: 2e9, nbSeeders: 700, fileUrl: 'magnet:?xt=urn:btih:sinners' }] });
    }
    if (call.url.pathname === '/api/v2/torrents/add') {
      added.push(new URLSearchParams(call.body).get('urls') || '');
      return text('Ok.');
    }
    if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((_u, i) => ({ hash: `h${i + 1}` })));
    return undefined;
  };

  const first = await startApp({ upstream });
  assert.equal((await first.api('/api/library/search/7/processed')).data.results.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 1300)); // let the debounced save land
  await first.close({ keepFiles: true });

  const second = await startApp({ upstream, rootDir: first.rootDir });
  t.after(second.close);
  const add = (/** @type {unknown} */ body) => second.api('/api/library/add', { method: 'POST', body });
  assert.equal((await add({ url: 'magnet:?xt=urn:btih:never-searched' })).status, 403);
  assert.deepEqual((await add({ url: 'magnet:?xt=urn:btih:sinners', title: 'Sinners' })).data, { success: true, hash: 'h1' });
  assert.deepEqual(added, ['magnet:?xt=urn:btih:sinners']);
});

test('add: a link with the info-hash in it is added as a magnet, not fetched from the site', async (t) => {
  const HASH = 'E3CB3FFCDF47253174F256363C793E6F16967CE4';
  /** @type {string[]} */
  const added = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [{ fileName: 'Borat (2006) [1080p] [SomeSite]', fileSize: 1.3e9, nbSeeders: 100, fileUrl: `https://example.org/torrent/download/${HASH}` }] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        added.push(new URLSearchParams(call.body).get('urls') || '');
        return json({ success_count: 1, failure_count: 0, pending_count: 0 });
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.length ? [{ hash: HASH.toLowerCase() }] : []);
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const res = await app.api('/api/library/add', { method: 'POST', body: { url: `https://example.org/torrent/download/${HASH}`, title: 'Borat' } });
  assert.deepEqual(res.data, { success: true, hash: HASH.toLowerCase() });
  assert.match(added[0], new RegExp(`^magnet:\\?xt=urn:btih:${HASH.toLowerCase()}&dn=Borat&tr=`));
});

test('add: trackers other sites list for the exact same file are added to the download', async (t) => {
  const HASH = 'ab'.repeat(20);
  const OTHER = 'cd'.repeat(20);
  const tr = (/** @type {string} */ u) => `&tr=${encodeURIComponent(u)}`;
  const kept = `magnet:?xt=urn:btih:${HASH}&dn=Funny${tr('http://a.example/announce')}`;
  const sameFile = `magnet:?xt=urn:btih:${HASH.toUpperCase()}&dn=Funny.Games${tr('http://b.example:6969/announce')}${tr('udp://c.example:1337/announce')}${tr('javascript:alert(1)')}`;
  const otherFile = `magnet:?xt=urn:btih:${OTHER}&dn=Funny${tr('http://other.example/announce')}`;
  /** @type {string[]} */
  const added = [];
  /** @type {URLSearchParams[]} */
  const trackerCalls = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          { fileName: 'Funny Games (1997) 1080p BluRay x265', fileSize: 8.4e9, nbSeeders: 30, fileUrl: kept },
          { fileName: 'Funny.Games.1997.1080p.BluRay.x265', fileSize: 8.4e9, nbSeeders: 20, fileUrl: sameFile },
          { fileName: 'Funny Games 1997 1080p WEB', fileSize: 3e9, nbSeeders: 10, fileUrl: otherFile },
        ] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        added.push(new URLSearchParams(call.body).get('urls') || '');
        return json({ success_count: 1, failure_count: 0, pending_count: 0 });
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.length ? [{ hash: HASH }] : []);
      if (call.url.pathname === '/api/v2/torrents/addTrackers') {
        trackerCalls.push(new URLSearchParams(call.body));
        return text('');
      }
      return undefined;
    },
  });
  t.after(app.close);
  const found = await app.api('/api/library/search/1/processed');
  assert.equal(found.data.results.filter((/** @type {any} */ r) => r.fileUrl === sameFile).length, 0, 'the second copy is still listed once only');
  const res = await app.api('/api/library/add', { method: 'POST', body: { url: kept, title: 'Funny Games' } });
  assert.deepEqual(res.data, { success: true, hash: HASH });
  assert.equal(trackerCalls.length, 1);
  assert.equal(trackerCalls[0].get('hash'), HASH);
  assert.deepEqual(trackerCalls[0].get('urls')?.split('\n'), ['http://b.example:6969/announce', 'udp://c.example:1337/announce'],
    "only the same file's trackers, not ones it already has, another release's, or junk");

  // Tapping Add on the other site's copy while it downloads: the trackers are offered again (qBittorrent skips known ones).
  const again = await app.api('/api/library/add', { method: 'POST', body: { url: kept, title: 'Funny Games' } });
  assert.equal(again.data.duplicate, true);
  assert.equal(trackerCalls.length, 2);
});

test('processed: the same release from several sites is listed once, cams never', async (t) => {
  const r = (/** @type {string} */ fileName, /** @type {number} */ nbSeeders, /** @type {string} */ site) =>
    ({ fileName, fileSize: 1.63 * 1024 ** 3, nbSeeders, fileUrl: `magnet:?xt=urn:btih:${site}`, siteUrl: site });
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          r('Corporate Retreat 2026 WEB H264-CinemaCity', 133, 'a'),
          r('Corporate Retreat 2026 WEB H264 CinemaCity', 106, 'b'),
          r('Corporate Retreat 2026 WEB H264-CinemaCity.mp4', 27, 'c'),
          r('Corporate Retreat 2026 HDCAM x264', 500, 'd'),
        ] });
      }
      return undefined;
    },
  });
  t.after(app.close);
  const res = await app.api('/api/library/search/1/processed');
  assert.deepEqual(res.data.results.map((/** @type {any} */ x) => x.nbSeeders), [133]);
});

test('processed: results for other titles and other years are dropped', async (t) => {
  const r = (/** @type {string} */ fileName, /** @type {string} */ id) => ({ fileName, fileSize: 2e9, nbSeeders: 50, fileUrl: `magnet:?xt=urn:btih:${id}` });
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          r('Corporate.Retreat.2026.1080p.WEB-DL [SomeSite]', 'a'),
          r('Corporate Love Story (2026) S01 1080p WEB-DL', 'b'),
          r('Corporate Retreat 1998 DVDRip', 'c'),
          r('Corporate Retreat 1080p WEB-DL', 'd'),
        ] });
      }
      return undefined;
    },
  });
  t.after(app.close);
  const res = await app.api('/api/library/search/2/processed?title=Corporate%20Retreat&year=2026');
  assert.deepEqual(res.data.results.map((/** @type {any} */ x) => x.fileUrl.slice(-1)).sort(), ['a', 'd']);
});

test('processed: a season search keeps that season, packs first, even when episodes have more seeds', async (t) => {
  const r = (/** @type {string} */ fileName, /** @type {string} */ id, /** @type {number} */ nbSeeders) => ({ fileName, fileSize: 1e9, nbSeeders, fileUrl: `magnet:?xt=urn:btih:${id}` });
  const episodes = Array.from({ length: 12 }, (_, i) => r(`Its Always Sunny in Philadelphia S18E${String(i + 1).padStart(2, '0')} 1080p WEB`, `e${i}`, 900));
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          ...episodes,
          r('Its.Always.Sunny.in.Philadelphia.S18.1080p.WEB-DL', 'pack', 40),
          r('Its Always Sunny in Philadelphia Season 18 720p', 'pack2', 20),
          r('Its Always Sunny in Philadelphia S01-S18 Complete', 'all', 500),
          r('Its Always Sunny in Philadelphia S17 1080p', 's17', 300),
        ] });
      }
      return undefined;
    },
  });
  t.after(app.close);
  const res = await app.api('/api/library/search/3/processed?title=It%27s%20Always%20Sunny%20in%20Philadelphia&season=18');
  const ids = res.data.results.map((/** @type {any} */ x) => x.fileUrl.split(':').pop());
  assert.deepEqual(ids.slice(0, 2).sort(), ['pack', 'pack2'], 'both packs first');
  assert.equal(ids.length, 14, 'and every episode, nothing from other seasons');
  assert.deepEqual(res.data.results[0].eps.episodes, [], 'each result says which episodes it holds');
  assert.equal((await app.api('/api/library/search/3/processed?season=abc')).status, 400);
});

test('processed: a season search shows the bitrate of each result from the episode runtime, without reranking', async (t) => {
  const r = (/** @type {string} */ fileName, /** @type {string} */ id, /** @type {number} */ fileSize, /** @type {number} */ nbSeeders) => ({ fileName, fileSize, nbSeeders, fileUrl: `magnet:?xt=urn:btih:${id}` });
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          r('Community S02 1080p BluRay x265', 'small', 3e9, 200),
          r('Community S02 1080p BluRay x264', 'big', 12e9, 10),
          r('Community S02E03 1080p WEB', 'ep', 0.5e9, 50),
        ] });
      }
      return undefined;
    },
  });
  t.after(app.close);
  const res = await app.api('/api/library/search/4/processed?title=Community&season=2&epRuntime=25&episodes=24');
  const by = Object.fromEntries(res.data.results.map((/** @type {any} */ x) => [x.fileUrl.split(':').pop(), x]));
  // 3 GB over 24 x 25 minutes: 3e9 * 8 / 36000 s = 0.67 Mbps.
  assert.equal(by.small.bitrateMbps, 0.7);
  assert.equal(by.ep.bitrateMbps, 2.7, 'one episode: 25 minutes');
  assert.equal(res.data.results[0].fileUrl.split(':').pop(), 'small', 'a low bitrate does not sink a well-seeded pack');
  const plain = await app.api('/api/library/search/4/processed?title=Community&season=2');
  assert.equal(plain.data.results[0].bitrateMbps, null, 'no runtime, no bitrate');
  assert.equal((await app.api('/api/library/search/4/processed?season=2&epRuntime=abc')).status, 400);
});

test('processed: a whole-show search puts complete packages first, then bundles, seasons, episodes', async (t) => {
  const r = (/** @type {string} */ fileName, /** @type {string} */ id, /** @type {number} */ nbSeeders) => ({ fileName, fileSize: 3e9, nbSeeders, fileUrl: `magnet:?xt=urn:btih:${id}` });
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          r('Smiling Friends S01E05 1080p WEB-DL', 'ep', 900),
          r('Smiling Friends S02 1080p AMZN WEB-DL', 's2', 600),
          r('Smiling Friends S01-S02 1080p WEB-DL', 'some', 300),
          r('Smiling Friends S01-S03 1080p WEB-DL', 'all', 50),
        ] });
      }
      return undefined;
    },
  });
  t.after(app.close);
  const res = await app.api('/api/library/search/4/processed?title=Smiling%20Friends&seasons=3');
  assert.deepEqual(res.data.results.map((/** @type {any} */ x) => x.fileUrl.split(':').pop()), ['all', 'some', 's2', 'ep']);
  assert.deepEqual(res.data.results.map((/** @type {any} */ x) => x.scope.label), ['All seasons', 'S1–S2', 'S2', 'S1 E5']);
});

test('add: a TV season is saved in the TV library as <Show>\\Season NN, reusing the show folder', async (t) => {
  const HASH = 'B'.repeat(40);
  const tvRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'jarvis-tv-'));
  fs.mkdirSync(path.join(tvRoot, 'The Office'));
  t.after(() => fs.rmSync(tvRoot, { recursive: true, force: true }));
  /** @type {URLSearchParams[]} */
  const added = [];
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port === '32400' && call.url.pathname === '/library/sections') {
        return json({ MediaContainer: { Directory: [
          { key: '1', type: 'movie', Location: [{ path: 'C:\\Movies' }] },
          // Another computer's folder can come first; it is read-only, so nothing is saved there.
          { key: '2', type: 'show', Location: [{ path: '/mnt/jarvis/other/tv' }, { path: tvRoot }] },
        ] } });
      }
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [{ fileName: 'The.Office.US.S04.1080p.WEB', fileSize: 1e9, nbSeeders: 100, fileUrl: `https://example.org/torrent/download/${HASH}` }] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        added.push(new URLSearchParams(call.body));
        return json({ success_count: 1, failure_count: 0, pending_count: 0 });
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.length ? [{ hash: HASH.toLowerCase() }] : []);
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const res = await app.api('/api/library/add', {
    method: 'POST',
    body: { url: `https://example.org/torrent/download/${HASH}`, title: 'The Office', mediaType: 'tv', releaseName: 'The.Office.US.S04.1080p.WEB', season: 4, wantEpisodes: [10] },
  });
  assert.equal(res.data.success, true);
  assert.equal(added[0].get('savepath'), path.join(tvRoot, 'The Office', 'Season 04'));
  assert.equal(added[0].get('contentLayout'), 'NoSubfolder');
  assert.equal(added[0].get('autoTMM'), 'false');
  assert.equal(added[0].get('stopCondition'), 'MetadataReceived', 'held until the other episodes are off');
});

test('delete a download: PIN required, only a torrent qBittorrent has, files deleted too', async (t) => {
  const HASH = 'a'.repeat(40);
  /** @type {string[]} */
  const deleted = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/torrents/info') {
        return json(call.url.searchParams.get('hashes') === HASH ? [{ hash: HASH, name: 'Sinners.2025.1080p', size: 2e9, save_path: 'C:\\Movies\\' }] : []);
      }
      if (call.url.pathname === '/api/v2/torrents/delete') {
        deleted.push(call.body);
        return text('');
      }
      return undefined;
    },
  });
  t.after(app.close);
  const del = (/** @type {unknown} */ body) => app.api('/api/qbt/delete', { method: 'POST', body });

  assert.equal((await del({ hash: HASH, pin: '0000' })).status, 403);
  assert.equal((await del({ hash: 'not-a-hash', pin: '4321' })).status, 400);
  assert.equal((await del({ hash: 'b'.repeat(40), pin: '4321' })).status, 404);
  assert.deepEqual(deleted, []);
  const ok = await del({ hash: HASH, pin: '4321' });
  assert.deepEqual(ok.data, { success: true, name: 'Sinners.2025.1080p', freedBytes: 2e9 });
  assert.deepEqual(deleted, [`hashes=${HASH}&deleteFiles=true`]);
});

test('remove from qBittorrent: finished keeps the file; unfinished needs confirming and deletes the partial file', async (t) => {
  const DONE = 'd'.repeat(40);
  const PARTIAL = 'e'.repeat(40);
  let partialState = 'downloading';
  /** @type {{ name: string, progress: number }[]} */
  let files = [];
  /** @type {string[]} */
  const deletes = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/torrents/info') {
        const h = call.url.searchParams.get('hashes');
        if (h === DONE) return json([{ hash: DONE, name: 'Done', progress: 1 }]);
        if (h === PARTIAL) return json([{ hash: PARTIAL, name: 'Half', progress: 0.11, state: partialState }]);
        return json([]);
      }
      if (call.url.pathname === '/api/v2/torrents/files') return json(files);
      if (call.url.pathname === '/api/v2/torrents/delete') {
        deletes.push(call.body);
        return text('');
      }
      return undefined;
    },
  });
  t.after(app.close);
  const remove = (/** @type {unknown} */ body) => app.api('/api/qbt/remove', { method: 'POST', body });

  assert.deepEqual((await remove({ hash: DONE })).data, { success: true, name: 'Done', partialDeleted: false });
  assert.equal((await remove({ hash: PARTIAL })).status, 409, 'unfinished: refused without the confirmation');
  assert.deepEqual((await remove({ hash: PARTIAL, confirmPartial: true })).data, { success: true, name: 'Half', partialDeleted: true });
  files = [{ name: 'Show/s01e01.mkv', progress: 1 }, { name: 'Show/s01e02.mkv', progress: 0.2 }];
  assert.equal((await remove({ hash: PARTIAL, confirmPartial: true })).status, 409, 'an episode in it is finished: that needs the PIN');
  files = [{ name: 'Show/Sample/sample.mkv', progress: 1 }];
  partialState = 'checkingResumeData';
  assert.equal((await remove({ hash: PARTIAL, confirmPartial: true })).status, 409, 'still checking: its progress says nothing yet');
  assert.deepEqual(deletes, [`hashes=${DONE}&deleteFiles=false`, `hashes=${PARTIAL}&deleteFiles=true`]);
});

test('search: an unknown search id does not log in again (which would drop every running search)', async (t) => {
  let logins = 0;
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') {
        logins += 1;
        return text('Ok.', 200, { 'set-cookie': `SID=s${logins}; HttpOnly` });
      }
      if (call.url.pathname === '/api/v2/search/status') {
        return call.url.searchParams.get('id') === '7' ? json([{ id: 7, status: 'Running', total: 3 }]) : text('Not Found', 404);
      }
      if (call.url.pathname === '/api/v2/search/results') return text('Not Found', 404);
      return undefined;
    },
  });
  t.after(app.close);
  assert.equal((await app.api('/api/library/search/7/status')).status, 200);
  const gone = await app.api('/api/library/search/999/status');
  assert.equal(gone.status, 410);
  assert.match(gone.data.error, /search expired/);
  assert.equal((await app.api('/api/library/search/999/processed')).status, 410);
  assert.equal((await app.api('/api/library/search/7/status')).status, 200);
  assert.equal(logins, 1, 'one login for the whole test');
});

test('qbt status: a refusal or an outage reads as disconnected, never as a version', async (t) => {
  let mode = 'ok';
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (mode === 'down') return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc' });
      return mode === 'ok' ? text('v5.2.3') : text('Forbidden', 403);
    },
  });
  t.after(app.close);
  assert.deepEqual((await app.api('/api/qbt/status')).data, { connected: true, version: 'v5.2.3' });
  mode = 'forbidden';
  assert.deepEqual((await app.api('/api/qbt/status')).data, { connected: false });
  mode = 'down';
  assert.deepEqual((await app.api('/api/qbt/status')).data, { connected: false });
  assert.equal((await app.api('/api/qbt/torrents')).status, 502);
});

// --- system routes ---

test('health, disk and notifications', async (t) => {
  const app = await startApp({
    upstream: (call) => {
      if (isQbt(call)) return call.url.pathname.endsWith('/login') ? text('Ok.', 200, { 'set-cookie': 'SID=1' }) : text('v5.2.3');
      return plexHandler({})(call);
    },
  });
  t.after(app.close);

  const health = (await app.api('/api/health')).data;
  assert.deepEqual(health.services, { tmdb: 'ok', plex: 'ok', qbt: 'ok', jellyfin: 'unconfigured' });
  assert.deepEqual(health.features, { delete: true, notifications: true, tvApp: false, plexEvents: false });
  assert.equal(health.plexMachineId, 'machine-1');

  assert.deepEqual((await app.api('/api/disk')).data, { freeGB: '22.9', usedGB: '930.8', totalGB: '953.7', percentUsed: '98', low: false, receives: true });

  const sent = await app.api('/api/notifications/test', { method: 'POST', headers: { 'x-requested-with': 'jarvis' } });
  assert.deepEqual(sent.data, { sent: true });
  const feed = (await app.api('/api/notifications')).data;
  assert.equal(feed.unread, 1);
  assert.match(feed.items[0].message, /Test notification/);
  assert.deepEqual((await app.api('/api/notifications/read', { method: 'POST', headers: { 'x-requested-with': 'jarvis' } })).data, { unread: 0 });
  assert.equal((await app.api('/api/notifications')).data.unread, 0);
  await app.api('/api/notifications/test', { method: 'POST', headers: { 'x-requested-with': 'jarvis' } });
  await app.api('/api/notifications/test', { method: 'POST', headers: { 'x-requested-with': 'jarvis' } });
  assert.equal((await app.api('/api/notifications/test', { method: 'POST', headers: { 'x-requested-with': 'jarvis' } })).status, 429, 'cannot be used to flood the feed');
});

test('watchlist API round trip', async (t) => {
  const app = await startApp();
  t.after(app.close);
  assert.deepEqual((await app.api('/api/watchlist')).data, { items: [] });
  assert.equal((await app.api('/api/watchlist/movie/949', { method: 'PUT', body: { title: 'Heat', year: '1995' } })).status, 200);
  assert.equal((await app.api('/api/watchlist/person/1', { method: 'PUT', body: { title: 'x' } })).status, 400);
  assert.equal((await app.api('/api/watchlist/movie/1', { method: 'PUT', body: {} })).status, 400);
  const list = (await app.api('/api/watchlist')).data.items;
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Heat');
  assert.ok(fs.existsSync(path.join(app.rootDir, 'data', 'watchlist.json')));
  assert.deepEqual((await app.api('/api/watchlist/movie/949', { method: 'DELETE', headers: { 'x-requested-with': 'jarvis' } })).data, { removed: 1 });
  assert.deepEqual((await app.api('/api/watchlist')).data, { items: [] });
});

test('tv app download: 404 with instructions until the APK exists, then served as an Android package', async (t) => {
  const app = await startApp();
  t.after(app.close);
  assert.equal((await app.api('/tv.apk')).status, 404);
  assert.deepEqual((await app.api('/api/tv')).data, { available: false });
  fs.mkdirSync(path.join(app.rootDir, 'tv'));
  fs.writeFileSync(path.join(app.rootDir, 'tv', 'jarvis-tv.apk'), 'PK-fake-apk');
  const apk = await app.api('/tv.apk');
  assert.equal(apk.status, 200);
  assert.equal(apk.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.equal((await app.api('/api/tv')).data.sizeBytes, 11);
  assert.equal((await app.api('/api/tv')).data.version, '', 'no version file: no version');
  fs.writeFileSync(path.join(app.rootDir, 'tv', 'jarvis-tv.version'), '1.57\n');
  assert.equal((await app.api('/api/tv')).data.version, '1.57');
  fs.writeFileSync(path.join(app.rootDir, 'tv', 'jarvis-tv.version'), '<script>');
  assert.equal((await app.api('/api/tv')).data.version, '', 'only a plain version number is passed on');
});

test('origin guard: changes need the page header, a JSON body, or a matching Origin; "null" is refused', async (t) => {
  const app = await startApp({});
  t.after(app.close);
  const del = (/** @type {Record<string, string>} */ headers) => app.api('/api/watchlist/movie/1', { method: 'DELETE', headers });
  assert.equal((await del({})).status, 403, 'no Origin and no header: refused');
  assert.equal((await del({ origin: 'null' })).status, 403, 'Origin null: refused');
  assert.equal((await del({ origin: 'http://evil.example' })).status, 403);
  assert.notEqual((await del({ 'x-requested-with': 'jarvis' })).status, 403);
});

test('add: refuses a search result that points at the home network, and one that would overfill the disk', async (t) => {
  /** @type {string[]} */
  const added = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          { fileName: 'Movie 2026 1080p WEB-DL', fileSize: 2e9, nbSeeders: 50, fileUrl: 'http://192.168.1.1/x.torrent' },
          { fileName: 'Huge 2026 1080p BluRay', fileSize: 19 * 1024 ** 3, nbSeeders: 50, fileUrl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        ] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') { added.push(call.body); return text('Ok.'); }
      if (call.url.pathname === '/api/v2/torrents/info') return json([]);
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const add = (/** @type {string} */ url) => app.api('/api/library/add', { method: 'POST', body: { url, title: 'x' } });
  const lan = await add('http://192.168.1.1/x.torrent');
  assert.equal(lan.status, 422);
  assert.match(lan.data.error, /unsafe/);
  // The test disk has about 23 GB free and 10 GB must stay free: a 19 GB file does not fit.
  const big = await add('magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(big.status, 507);
  assert.match(big.data.error, /Not enough free space/);
  assert.deepEqual(added, [], 'nothing reached qBittorrent');
});

test('add: what earlier downloads still need counts too, and a finished one that lost its files is added again', async (t) => {
  const hashOf = (/** @type {number} */ n) => String(n).repeat(40);
  /** @type {any[]} */
  let list = [];
  /** @type {string[]} */
  const removed = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      const { pathname } = call.url;
      if (pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (pathname === '/api/v2/search/results') {
        return json({ results: [1, 2, 3].map((n) => ({ fileName: `Movie ${n} 2026 1080p WEB-DL`, fileSize: 5 * 1024 ** 3, nbSeeders: 50, fileUrl: `magnet:?xt=urn:btih:${hashOf(n)}` })) });
      }
      if (pathname === '/api/v2/torrents/add') {
        list.push({ hash: hashOf(list.length + 1), progress: 0, size: -1, amount_left: 0 }); // a magnet: no size yet
        return text('Ok.');
      }
      if (pathname === '/api/v2/torrents/delete') {
        removed.push(call.body);
        list = [];
        return text('');
      }
      if (pathname === '/api/v2/torrents/info') return json(list);
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const add = (/** @type {number} */ n) => app.api('/api/library/add', { method: 'POST', body: { url: `magnet:?xt=urn:btih:${hashOf(n)}`, title: 'x' } });
  // About 23 GB is free and 10 GB must stay free: two of 5 GB fit, three do not.
  assert.equal((await add(1)).status, 200);
  assert.equal((await add(2)).status, 200);
  const third = await add(3);
  assert.equal(third.status, 507);
  assert.match(third.data.error, /under way still need 10\.0 GB/);

  const here = path.join(app.rootDir, 'data');
  list = [{ hash: hashOf(1), progress: 1, size: 5, amount_left: 0, content_path: here }];
  assert.equal((await add(1)).data.duplicate, true, 'its files are there');
  assert.deepEqual(removed, []);
  list[0].content_path = path.join(here, 'deleted.mkv');
  assert.deepEqual((await add(1)).data, { success: true, hash: hashOf(1) });
  assert.deepEqual(removed, [`hashes=${hashOf(1)}&deleteFiles=false`]);
});

test("add: Jarvis fetches Jackett's links itself (qBittorrent's proxy can't reach 127.0.0.1); other local addresses are refused", async (t) => {
  /** @type {(string | FormData)[]} what reached qBittorrent */
  const added = [];
  const jackettLink = (/** @type {string} */ file) => `http://127.0.0.1:9117/dl/somesite/?jackett_apikey=k&path=abc&file=${file}`;
  const MAGNET = `magnet:?xt=urn:btih:${'b'.repeat(40)}&dn=Movie`;
  const TORRENT = 'd8:announce3:url4:infod4:name5:Moviee';
  const TORRENT_HASH = createHash('sha1').update('d4:name5:Moviee').digest('hex');
  /** @type {Record<string, () => Response>} what Jackett answers for each file */
  const jackettAnswers = {
    Redirect: () => new Response(null, { status: 302, headers: { location: MAGNET } }),
    File: () => new Response(TORRENT, { status: 200, headers: { 'content-type': 'application/x-bittorrent' } }),
    Broken: () => text('<html>Cloudflare</html>', 200),
  };
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port === '9117' && call.url.pathname === '/dl/somesite/') return jackettAnswers[call.url.searchParams.get('file') || '']?.();
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: [
          ...Object.keys(jackettAnswers).map((f, i) => ({ fileName: `Movie${i} 2026 1080p WEB-DL [SomeSite]`, fileSize: 2e9, nbSeeders: 50, fileUrl: jackettLink(f) })),
          { fileName: 'Other 2026 1080p WEB-DL', fileSize: 2e9, nbSeeders: 50, fileUrl: 'http://127.0.0.1:8080/api/v2/app/shutdown' },
          { fileName: 'Third 2026 1080p WEB-DL', fileSize: 2e9, nbSeeders: 50, fileUrl: 'http://127.0.0.1:9117/api/v2.0/server/config' },
        ] });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        added.push(call.form || new URLSearchParams(call.body).get('urls') || '');
        return json({ success_count: 1, failure_count: 0, pending_count: 0 });
      }
      if (call.url.pathname === '/api/v2/torrents/info') return json(added.map((_, i) => ({ hash: ['b'.repeat(40), TORRENT_HASH][i] })));
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const add = (/** @type {string} */ url) => app.api('/api/library/add', { method: 'POST', body: { url, title: 'x' } });
  assert.equal((await add('http://127.0.0.1:8080/api/v2/app/shutdown')).status, 422);
  assert.equal((await add('http://127.0.0.1:9117/api/v2.0/server/config')).status, 422);
  assert.deepEqual(added, [], 'no other local address reached qBittorrent');

  assert.equal((await add(jackettLink('Redirect'))).data.success, true);
  assert.equal(added[0], MAGNET, 'qBittorrent gets the magnet Jackett redirected to, not the 127.0.0.1 link');

  assert.equal((await add(jackettLink('File'))).data.success, true);
  const form = /** @type {FormData} */ (added[1]);
  assert.ok(form instanceof FormData, 'a .torrent from Jackett is uploaded as a file');
  assert.equal(await /** @type {Blob} */ (form.get('torrents')).text(), TORRENT);
  assert.equal(form.get('tags'), 'jarvis');
  assert.deepEqual((await add(jackettLink('File'))).data, { success: true, duplicate: true, hash: TORRENT_HASH }, 'the same file again is known by its hash');

  const broken = await add(jackettLink('Broken'));
  assert.equal(broken.status, 422);
  assert.match(broken.data.error, /didn't hand over the torrent/);
  assert.equal(added.length, 2, 'a web page instead of a torrent never reaches qBittorrent');
});

test('add: two at once each get their own torrent, and a new one that is not theirs is not taken', async (t) => {
  const HASHES = ['a'.repeat(40), 'c'.repeat(40)];
  const links = HASHES.map((h) => `magnet:?xt=urn:btih:${h}`);
  /** @type {string[]} */
  const listed = [];
  let polls = 0;
  const app = await startApp({
    sleep: async () => undefined,
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/search/results') {
        return json({ results: links.map((fileUrl, i) => ({ fileName: `Film${i} 2026 1080p WEB-DL`, fileSize: 2e9, nbSeeders: 50, fileUrl })) });
      }
      if (call.url.pathname === '/api/v2/torrents/add') {
        const hash = String(new URLSearchParams(call.body).get('urls')).slice(-40);
        polls = 0;
        listed.push(`other${listed.length}`); // someone else's arrives first
        setTimeout(() => listed.push(hash), 5);
        return text('Ok.');
      }
      if (call.url.pathname === '/api/v2/torrents/info') {
        polls += 1;
        return new Promise((r) => setTimeout(() => r(json(listed.map((hash) => ({ hash })))), polls * 2));
      }
      return undefined;
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const answers = await Promise.all(links.map((url, i) => app.api('/api/library/add', { method: 'POST', body: { url, title: `Film${i}` } })));
  assert.deepEqual(answers.map((a) => a.data.hash), HASHES);
});

test('playable: a movie plays itself; a show plays its Continue Watching episode, else the first unwatched', async (t) => {
  const meta = (/** @type {any} */ m) => json({ MediaContainer: { Metadata: [m] } });
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port !== '32400') return undefined;
      const p = call.url.pathname;
      if (p === '/library/metadata/10') return meta({ ratingKey: '10', type: 'movie' });
      if (p === '/library/metadata/20') return meta({ ratingKey: '20', type: 'show', OnDeck: { Metadata: { ratingKey: '25', title: 'Next one' } } }); // a single object, as Plex sends it
      if (p === '/library/metadata/30') return meta({ ratingKey: '30', type: 'show' });
      if (p === '/library/metadata/30/allLeaves') return json({ MediaContainer: { Metadata: [{ ratingKey: '30', parentIndex: 0 }, { ratingKey: '31', parentIndex: 1, viewCount: 1 }, { ratingKey: '32', parentIndex: 1 }, { ratingKey: '33', parentIndex: 1 }] } });
      return undefined;
    },
  });
  t.after(app.close);
  assert.equal((await app.api('/api/plex/playable/10')).data.key, '10');
  assert.equal((await app.api('/api/plex/playable/20')).data.key, '25');
  assert.equal((await app.api('/api/plex/playable/30')).data.key, '32');
  assert.equal((await app.api('/api/plex/playable/..%2F1')).status, 400);
});

test('seeding setting: the page can read and change it; bad values are refused', async (t) => {
  /** @type {any[]} */
  const sets = [];
  const app = await startApp({
    upstream: (call) => {
      if (!isQbt(call)) return undefined;
      if (call.url.pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (call.url.pathname === '/api/v2/app/preferences') return json({ max_ratio_enabled: false, max_ratio: -1, max_seeding_time_enabled: false, max_seeding_time: -1, max_ratio_act: 0 });
      if (call.url.pathname === '/api/v2/app/setPreferences') { sets.push(decodeURIComponent(String(call.body))); return text(''); }
      return undefined;
    },
  });
  t.after(app.close);
  assert.equal((await app.api('/api/settings/seeding')).data.stopSeedingWhenDone, false);
  assert.equal((await app.api('/api/settings/seeding', { method: 'PUT', body: { stopSeedingWhenDone: 'yes' } })).status, 400);
  const res = await app.api('/api/settings/seeding', { method: 'PUT', body: { stopSeedingWhenDone: true } });
  assert.equal(res.data.stopSeedingWhenDone, true);
  assert.match(sets[0], /"max_ratio":0/);
  assert.equal((await app.api('/api/health')).data.stopSeedingWhenDone, true);
});

test('an address with a broken %-code is a bad request, not a server error', async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const { status, data } = await app.api('/api/details/movie/%E0%A4%A');
  assert.equal(status, 400);
  assert.equal(data.error, 'That address is not valid');
});

test('a title page: what Plex says about the copy on disk, without a path; nothing for a title that is gone', async (t) => {
  const item = { ratingKey: '11', summary: 'Our holiday.', Media: [{ videoCodec: 'hevc', audioCodec: 'eac3', audioChannels: 6, Part: [{ file: 'C:\\m\\home.mp4', Stream: [{ streamType: 1 }, { streamType: 3, language: 'English' }, { streamType: 3, language: 'English' }] }] }] };
  const app = await startApp({ upstream: plexHandler({ '/library/metadata/11': { Metadata: [item] }, '/library/metadata/12': { Metadata: [] } }) });
  t.after(() => app.close());
  assert.deepEqual((await app.api('/api/plex/info/11')).data, { summary: 'Our holiday.', video: 'HEVC', audio: 'EAC3 6ch', subtitles: ['English'] });
  assert.deepEqual((await app.api('/api/plex/info/12')).data, { summary: '', video: '', audio: '', subtitles: [] });
  assert.equal((await app.api('/api/plex/info/abc')).status, 400);
});
