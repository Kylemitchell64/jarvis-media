'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRatings } = require('../src/taste');
const { createPlexRatings } = require('../src/plexRatings');
const { startApp, plexFixture, plexHandler, json } = require('./helpers');

const OWNER = /** @type {any} */ ({ login: '', role: 'owner' });
const HEAT = { title: 'Heat', year: '1995' };

/** One film in a Plex that remembers what it is told. @param {import('node:test').TestContext} t */
function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ratings-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const film = { rating: /** @type {number | null} */ (null), down: false };
  /** @type {number[]} */
  const written = [];
  let clock = 0;
  const check = () => { if (film.down) throw new Error('Plex is off'); };
  const plex = {
    json: async () => { check(); return { Metadata: [film.rating === null ? {} : { userRating: film.rating }] }; },
    raw: async (/** @type {string} */ url) => {
      check();
      const value = Number(new URL(url, 'http://plex').searchParams.get('rating'));
      written.push(value);
      film.rating = value < 0 ? null : value;
      return new Response('');
    },
  };
  const library = async () => {
    check();
    return /** @type {any} */ ({
      movies: [{ key: '10', tmdbId: 949 }], shows: [], hidden: new Set(),
      stars: new Map(film.rating === null ? [] : [['10', { type: 'movie', tmdbId: 949, title: 'Heat', year: '1995', value: film.rating, at: 1 }]]),
    });
  };
  const joined = createPlexRatings({ ratings: createRatings({ dataDir }), plex, library, changed: () => {}, dataDir, now: () => (clock += 61000) });
  const mine = joined.forUser(OWNER);
  const thumbs = async () => (await mine.list()).map((r) => r.rating);
  return { film, written, joined, mine, thumbs, dataDir, up: () => mine.add('movie', 949, { ...HEAT, rating: 'up' }), down: () => mine.add('movie', 949, { ...HEAT, rating: 'down' }) };
}

test('a thumb is a rating in Plex, and taking it back takes only that rating away', async (t) => {
  const { film, written, joined, mine, thumbs, up, down } = setup(t);
  await up();
  await joined.flush();
  assert.equal(film.rating, 10);
  await down();
  await joined.flush();
  assert.equal(film.rating, 2);
  await mine.remove('movie', 949);
  await joined.flush();
  assert.deepEqual(written, [10, 2, -1]);
  assert.deepEqual(await thumbs(), []);
});

test('stars given by hand in Plex are never written over or cleared', async (t) => {
  const { film, written, joined, mine, up } = setup(t);
  film.rating = 6;
  await up();
  await joined.flush();
  await mine.remove('movie', 949);
  await joined.flush();
  assert.equal(film.rating, 6);
  assert.deepEqual(written, []);
});

test('a rating changed by hand after Jarvis set it is the person\'s', async (t) => {
  const { film, joined, mine, up } = setup(t);
  await up();
  await joined.flush();
  film.rating = 7;
  await mine.remove('movie', 949);
  await joined.flush();
  assert.equal(film.rating, 7);
});

test('Plex ratings read as thumbs, and a thumb given in Jarvis wins', async (t) => {
  const { film, joined, mine, thumbs, down } = setup(t);
  for (const [rating, expected] of [[10, ['up']], [8, ['up']], [6, []], [4, ['down']]]) {
    film.rating = /** @type {number} */ (rating);
    assert.deepEqual(await thumbs(), expected, `rated ${rating}`);
  }
  film.rating = 9;
  await down();
  await joined.flush();
  assert.deepEqual(await thumbs(), ['down']);
  // Taking the thumb back leaves the stars, which count again; taking that back too silences them.
  await mine.remove('movie', 949);
  assert.deepEqual(await thumbs(), ['up']);
  await mine.remove('movie', 949);
  await joined.flush();
  assert.deepEqual(await thumbs(), []);
  assert.equal(film.rating, 9);
});

test('a Plex error never loses a thumb: it is written once Plex answers', async (t) => {
  const { film, joined, thumbs, up, dataDir } = setup(t);
  film.down = true;
  await up();
  await joined.flush();
  assert.deepEqual(await thumbs(), ['up']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'plex-ratings.json'), 'utf8')).pending, { 'movie:949': 10 });
  film.down = false;
  await joined.flush();
  assert.equal(film.rating, 10);
});

test('only the owner\'s thumbs reach Plex, and Plex\'s ratings count for nobody else', async (t) => {
  const { film, written, joined } = setup(t);
  const member = joined.forUser(/** @type {any} */ ({ login: 'member@example.com', role: 'member' }));
  await member.add('movie', 949, { ...HEAT, rating: 'up' });
  await joined.flush();
  assert.deepEqual(written, []);
  film.rating = 2;
  assert.deepEqual((await member.list()).map((r) => r.rating), ['up']);
});

test('the app sends the owner\'s thumb to the local Plex server and reads its ratings', async (t) => {
  const fixture = plexFixture();
  const films = /** @type {any} */ (fixture['/library/sections/1/all?includeGuids=1']).Metadata;
  /** @type {string[]} */
  const rated = [];
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port !== '32400') return undefined;
      if (call.url.pathname === '/:/rate') { rated.push(`${call.method} ${call.url.search}`); return json({}); }
      if (call.url.pathname === '/library/metadata/10') return json({ MediaContainer: { Metadata: [{}] } });
      return plexHandler(fixture)(call);
    },
  });
  t.after(() => app.close());
  Object.assign(films[0], { userRating: 3 });
  const listed = await app.api('/api/ratings');
  assert.deepEqual(listed.data.items.map((/** @type {any} */ r) => [r.id, r.rating]), [[949, 'down']]);
  await app.api('/api/ratings/movie/949', { method: 'PUT', headers: { 'x-requested-with': 'jarvis' }, body: { ...HEAT, rating: 'up' } });
  for (let i = 0; i < 100 && !rated.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(rated, ['PUT ?key=10&identifier=com.plexapp.plugins.library&rating=10']);
});

test('thumbs read from Plex ratings never cause a request to TMDB', async (t) => {
  const fixture = plexFixture();
  const films = /** @type {any} */ (fixture['/library/sections/1/all?includeGuids=1']).Metadata;
  Object.assign(films[0], { userRating: 10, lastViewedAt: 0, addedAt: 1 });
  // Enough newer films that the rated one is no seed for having been watched.
  for (let n = 1; n <= 6; n++) films.push({ ...films[0], ratingKey: `90${n}`, Guid: [{ id: `tmdb://90${n}` }], userRating: n === 6 ? 2 : undefined, lastViewedAt: 2000000000 + n });
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port === '32400') return plexHandler(fixture)(call);
      if (call.url.host === 'api.themoviedb.org') return json({ results: [{ id: 901, poster_path: '/abcdefgh1.jpg' }] });
      return undefined;
    },
  });
  t.after(() => app.close());
  const listed = await app.api('/api/ratings');
  assert.deepEqual(listed.data.items.map((/** @type {any} */ r) => [r.id, r.rating]).sort(), [[906, 'down'], [949, 'up']]);
  await app.api('/api/home');
  await app.api('/api/plex/recommendations');
  const asked = app.calls.filter((c) => c.url.host === 'api.themoviedb.org').map((c) => `${c.url.pathname}?page=${c.url.searchParams.get('page')}`);
  // The six watched last, less the one rated low in Plex, and nothing in its place.
  assert.deepEqual(asked.filter((url) => url.includes('/recommendations')).sort(), [901, 902, 903, 904, 905].map((id) => `/3/movie/${id}/recommendations?page=null`));
  assert.deepEqual(asked.filter((url) => /\/similar|page=2/.test(url)), []);
});

test('a thumb given before the title is in the library reaches Plex with the listing that has it', async (t) => {
  const fixture = plexFixture();
  const films = /** @type {any} */ (fixture['/library/sections/1/all?includeGuids=1']).Metadata;
  const [film] = films.splice(0, 1);
  /** @type {string[]} */
  const rated = [];
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port !== '32400') return undefined;
      if (call.url.pathname === '/:/rate') { rated.push(call.url.search); return json({}); }
      if (call.url.pathname === '/library/metadata/10') return json({ MediaContainer: { Metadata: [{}] } });
      return plexHandler(fixture)(call);
    },
  });
  t.after(() => app.close());
  await app.api('/api/ratings/movie/949', { method: 'PUT', headers: { 'x-requested-with': 'jarvis' }, body: { ...HEAT, rating: 'up' } });
  await app.api('/api/plex/library?fresh=1');
  assert.deepEqual(rated, []);
  films.unshift(film);
  await app.api('/api/plex/library?fresh=1');
  for (let i = 0; i < 100 && !rated.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(rated, ['?key=10&identifier=com.plexapp.plugins.library&rating=10']);
});
