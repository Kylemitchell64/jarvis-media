'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TtlCache } = require('../src/cache');
const { loadConfig } = require('../src/config');
const { PinGuard } = require('../src/pinGuard');
const { createWatchlist, MAX_ITEMS } = require('../src/watchlist');
const { createEpisodeSkips } = require('../src/episodes');
const { createDeviceMedia } = require('../src/deviceMedia');
const { createRequests } = require('../src/requests');
const { createAccess } = require('../src/access');
const { redact } = require('../src/logger');
const { hostnameOf, intParam, textParam, mediaType } = require('../src/security');
const { AppError } = require('../src/errors');
const { isReleaseOf } = require('../src/routes/downloads');

// --- TtlCache ---

test('TtlCache: what was being loaded when it was cleared is not kept, and is asked for again', async () => {
  const cache = new TtlCache();
  /** @type {(value: string) => void} */
  let finish = () => undefined;
  const old = cache.wrap('k', { ttlMs: 1000 }, () => new Promise((resolve) => { finish = resolve; }));
  cache.clear();
  const fresh = cache.wrap('k', { ttlMs: 1000 }, async () => 'new');
  finish('old');
  assert.deepEqual(await Promise.all([old, fresh]), ['old', 'new']);
  assert.equal(await cache.wrap('k', { ttlMs: 1000 }, async () => 'unused'), 'new');
});

test('cache: serves fresh values without calling the loader again', async () => {
  let time = 0;
  let loads = 0;
  const cache = new TtlCache({ now: () => time });
  const load = async () => ++loads;
  assert.equal(await cache.wrap('k', { ttlMs: 100 }, load), 1);
  time = 99;
  assert.equal(await cache.wrap('k', { ttlMs: 100 }, load), 1);
  time = 100;
  assert.equal(await cache.wrap('k', { ttlMs: 100 }, load), 2, 'expired exactly at the TTL');
});

test('cache: falls back to the stale value when a refresh fails, until the stale window ends', async () => {
  let time = 0;
  const cache = new TtlCache({ now: () => time });
  await cache.wrap('k', { ttlMs: 100, staleMs: 1000 }, async () => 'good');
  const fail = async () => { throw new Error('upstream down'); };
  time = 500;
  assert.equal(await cache.wrap('k', { ttlMs: 100, staleMs: 1000 }, fail), 'good');
  time = 1100;
  await assert.rejects(cache.wrap('k', { ttlMs: 100, staleMs: 1000 }, fail), /upstream down/);
});

test('cache: concurrent callers share one loader call', async () => {
  const cache = new TtlCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return 'v';
  };
  const results = await Promise.all([1, 2, 3].map(() => cache.wrap('k', { ttlMs: 1000 }, load)));
  assert.deepEqual(results, ['v', 'v', 'v']);
  assert.equal(loads, 1);
});

test('cache: a failed load is not cached and the next call tries again', async () => {
  const cache = new TtlCache();
  await assert.rejects(cache.wrap('k', { ttlMs: 1000 }, async () => { throw new Error('once'); }));
  assert.equal(await cache.wrap('k', { ttlMs: 1000 }, async () => 'recovered'), 'recovered');
});

test('cache: evicts the least recently used entry at capacity', () => {
  const cache = new TtlCache({ maxEntries: 2 });
  cache.set('a', 1, 1000);
  cache.set('b', 2, 1000);
  cache.peek('a'); // a is now the most recently used
  cache.set('c', 3, 1000);
  assert.equal(cache.size, 2);
  assert.equal(cache.peek('b'), undefined);
  assert.equal(cache.peek('a')?.value, 1);
});

// --- config ---

test('config: sensible defaults, and missing optional settings become warnings', () => {
  const config = loadConfig({}, { rootDir: '/srv/jarvis' });
  assert.equal(config.port, 8090);
  assert.equal(config.qbtBaseUrl, 'http://localhost:8080');
  assert.equal(config.plexBaseUrl, 'http://127.0.0.1:32400');
  assert.equal(config.tmdbApiKey, '');
  assert.equal(config.warnings.length, 2, 'TMDB key and delete PIN');
  assert.equal(config.accessMode, 'lan', 'the home network stays trusted until Tailscale is set up');
  assert.equal(config.listenHost, '');
  assert.ok(Object.isFrozen(config));
});

test('config: the template placeholder does not count as a TMDB key', () => {
  assert.equal(loadConfig({ TMDB_API_KEY: 'your_tmdb_api_key_here' }).tmdbApiKey, '');
});

test('config: rejects values that would misbehave, listing every problem at once', () => {
  assert.throws(
    () => loadConfig({ PORT: '80a', QBT_HOST: 'evil.com/path?', DELETE_PIN: '12', ACCESS_MODE: 'vpn' }),
    (err) => {
      assert.equal(err.name, 'ConfigError');
      for (const name of ['PORT', 'QBT_HOST', 'DELETE_PIN', 'ACCESS_MODE']) assert.match(err.message, new RegExp(name));
      return true;
    }
  );
  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
});

// --- PinGuard ---

test('pin guard: locks after five wrong guesses and refuses even the right PIN until the window passes', () => {
  let time = 0;
  const guard = new PinGuard({ pin: '4321', now: () => time });
  assert.deepEqual(guard.check('4321'), { ok: true });

  const errors = [];
  for (let i = 0; i < 5; i++) errors.push(guard.check('0000'));
  assert.equal(errors[0].status, 403);
  assert.match(errors[0].error, /4 tries left/);
  assert.match(errors[3].error, /1 try left/);
  assert.match(errors[4].error, /locked/);

  const locked = guard.check('4321');
  assert.equal(locked.ok, false);
  assert.equal(locked.status, 429);

  time = 15 * 60 * 1000 + 1;
  assert.deepEqual(guard.check('4321'), { ok: true });
});

test('pin guard: missing, empty and non-string guesses are wrong, not errors', () => {
  const guard = new PinGuard({ pin: '4321' });
  for (const guess of [undefined, null, '', {}, ['4321'], true]) {
    assert.equal(guard.check(guess).ok, false);
  }
  assert.equal(new PinGuard({ pin: '4321' }).check(4321).ok, true, 'a JSON number is accepted');
});

test('pin guard: with no PIN configured, deleting is off', () => {
  const guard = new PinGuard({ pin: '' });
  assert.equal(guard.enabled, false);
  assert.equal(guard.check('').status, 503);
});

// --- watchlist ---

test('watchlist: add is idempotent, survives a restart, and keeps only known fields', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-wl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'data', 'watchlist.json');
  let time = 1000;
  const list = createWatchlist({ file, now: () => time });

  await list.add('movie', 949, { title: ' Heat ', poster_path: '/abc.jpg', backdrop_path: 'javascript:alert(1)', year: '1995', vote_average: 8.3, extra: '<script>' });
  time = 2000;
  await list.add('tv', 1438, { title: 'The Wire', vote_average: 'high' });
  await list.add('movie', 949, { title: 'Heat', poster_path: '/abc.jpg' });

  const items = await createWatchlist({ file }).list();
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => i.id), [1438, 949], 'newest first');
  const heat = items[1];
  assert.equal(heat.title, 'Heat');
  assert.equal(heat.addedAt, 1000, 're-adding keeps the original date');
  assert.equal(heat.backdrop_path, '', 'a non-TMDB image path is dropped');
  assert.equal('extra' in heat, false);
  assert.equal(items[0].vote_average, 0);
});

test('watchlist: concurrent changes are all kept', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-wl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const list = createWatchlist({ file: path.join(dir, 'watchlist.json') });
  await Promise.all(Array.from({ length: 25 }, (_, i) => list.add('movie', i + 1, { title: `Movie ${i + 1}` })));
  assert.equal((await list.list()).length, 25);
  assert.deepEqual(await list.remove('movie', 3), { removed: 1 });
  assert.deepEqual(await list.remove('movie', 3), { removed: 0 }, 'removing twice is fine');
});

test('watchlist: rejects an item with no title, and stops at the size limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-wl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'watchlist.json');
  const full = Array.from({ length: MAX_ITEMS }, (_, i) => ({ id: i + 1, media_type: 'movie', title: 'x', addedAt: i }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: full }));
  const list = createWatchlist({ file });
  await assert.rejects(list.add('movie', 99999, {}), (err) => err instanceof AppError && err.status === 400);
  await assert.rejects(list.add('movie', 99999, { title: 'One more' }), (err) => err instanceof AppError && err.status === 409);
  await list.add('movie', 1, { title: 'Updated' }); // updating an existing entry still works when full
});

test('watchlist: a corrupt file is set aside, not overwritten', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-wl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'watchlist.json');
  fs.writeFileSync(file, '{ not json');
  const list = createWatchlist({ file, now: () => 42 });
  assert.deepEqual(await list.list(), []);
  assert.ok(fs.existsSync(`${file}.corrupt-42`));
});

// --- small helpers ---

test('state files: one that cannot be read is set aside, not overwritten', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-aside-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broken = (/** @type {string} */ name) => { fs.writeFileSync(path.join(dir, name), '{half'); return path.join(dir, name); };
  const now = () => 42;
  const none = /** @type {any} */ ({});
  createEpisodeSkips({ qbt: none, file: broken('skips.json'), now });
  createDeviceMedia(/** @type {any} */ ({ computers: none, plex: none, jellyfin: none, dataFile: broken('marks.json'), now }));
  await createRequests(/** @type {any} */ ({ file: broken('requests.json'), now })).list().catch(() => undefined);
  await createAccess(/** @type {any} */ ({ mode: 'lan', owners: [], members: [], tokenFile: broken('tokens.json'), now })).revokeToken('x');
  for (const name of ['skips', 'marks', 'requests', 'tokens']) assert.equal(fs.readFileSync(path.join(dir, `${name}.json.corrupt-42`), 'utf8'), '{half', name);
});

test('redact: keys, tokens, topics and PINs never reach a log line', () => {
  const line = redact('GET https://api.themoviedb.org/3/x?api_key=abc123&page=2 X-Plex-Token: zzz999 https://ntfy.sh/my-topic {"pin":"6246"}');
  for (const secret of ['abc123', 'zzz999', 'my-topic', '6246']) assert.doesNotMatch(line, new RegExp(secret));
  assert.match(line, /page=2/);
});

test('hostnameOf: strips ports and brackets', () => {
  assert.equal(hostnameOf('192.168.1.5:8090'), '192.168.1.5');
  assert.equal(hostnameOf('[::1]:8090'), '::1');
  assert.equal(hostnameOf('Example.COM'), 'example.com');
  assert.equal(hostnameOf(undefined), '');
  assert.equal(hostnameOf('[broken'), '');
});

test('validators: accept clean input and answer 400 otherwise', () => {
  assert.equal(intParam('42', 'id'), 42);
  assert.equal(intParam(undefined, 'page', { fallback: 1 }), 1);
  for (const bad of ['0', '-1', '1.5', '1e3', ' 7', '../1', '99999999999999999']) {
    assert.throws(() => intParam(bad, 'id'), (err) => err instanceof AppError && err.status === 400, `"${bad}"`);
  }
  assert.throws(() => intParam('501', 'page', { max: 500 }), AppError);
  assert.equal(textParam('  hi  ', 'q', { max: 5 }), 'hi');
  assert.throws(() => textParam('   ', 'q', { max: 5 }), AppError);
  assert.throws(() => textParam('toolong', 'q', { max: 5 }), AppError);
  assert.throws(() => textParam({ $gt: '' }, 'q', { max: 5 }), AppError);
  assert.equal(mediaType('tv'), 'tv');
  assert.throws(() => mediaType('../configuration'), AppError);
});

test('catch up: takes the usual release names of a show, not another show that starts the same', () => {
  const yes = /** @type {[string, string, object?][]} */ ([
    ['House', 'House.M.D.S01.1080p.BluRay.x265'], ['Star Trek', 'Star.Trek.The.Original.Series.S01.1080p'],
    ['Attack on Titan', '[Judas] Attack on Titan (Shingeki no Kyojin) (Season 1)'], ['Fargo', 'Fargo.iTA.ENG.S01'],
    ['Chernobyl', 'Chernobyl.MINISERIES.S01'], ['The Punisher', 'Marvels.The.Punisher.S01'], ['Friends', 'Friends.All.Seasons.1-10'],
    ['Pokémon', 'Pokemon.S01.720p'], ['9-1-1', '9-1-1.S02E03'], ['Law & Order', 'Law.and.Order.S01'], ['Smiling Friends', 'www.site.org - Smiling Friends S02'],
    ['The Office', 'The.Office.US.S01', { year: 2005, country: 'US' }], ['The Office', 'The.Office.UK.S01', { year: 2001, country: 'GB' }],
    ['Fargo', 'Fargo (2014) Season 2', { year: 2014 }], ['Breaking Bad', 'Breaking Bad (2008-2013) Season 1-5 Complete 1080p', { year: 2008 }],
    ['Breaking Bad', 'Breaking.Bad.2008-2013.Complete.Series', { year: 2008 }], ['Fargo', 'Fargo.EXTENDED.HEVC.S01'], ['Doctor Who', 'Doctor.Who.S10.2017.1080p', { year: 2005 }],
  ]);
  for (const [title, name, show] of yes) assert.equal(isReleaseOf(name, title, show), true, name);
  const no = /** @type {[string, string, object?][]} */ ([
    ['The Walking Dead', 'The.Walking.Dead.Daryl.Dixon.S01'], ['The Walking Dead', 'Fear.The.Walking.Dead.S01'],
    ['Star Trek', 'Star.Trek.The.Next.Generation.S01'], ['Lost', 'Lost.in.Space.S01'],
    ['The Office', 'The.Office.UK.S01', { country: 'US' }], ['Battlestar Galactica', 'Battlestar.Galactica.1978.S01', { year: 2004 }],
    ['Battlestar Galactica', 'Battlestar Galactica (1978-1979) Complete', { year: 2004 }],
  ]);
  for (const [title, name, show] of no) assert.equal(isReleaseOf(name, title, show), false, name);
});
