'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { releaseState, releaseNotice } = require('../public/release.js');
const { isSeriesRelease } = require('../src/episodes');
const { rankResult, parseQuality } = require('../src/quality');
const { startApp, json } = require('./helpers');

const NOW = Date.parse('2026-12-31T12:00:00');
const DAY_MS = 24 * 60 * 60 * 1000;

/** TMDB's `release_dates`: { US: [[type, 'YYYY-MM-DD']] } */
const dates = (/** @type {Record<string, [number, string][]>} */ countries) => ({
  results: Object.entries(countries).map(([iso, list]) => ({
    iso_3166_1: iso, release_dates: list.map(([type, day]) => ({ type, release_date: `${day}T00:00:00.000Z` })),
  })),
});
const stateOf = (/** @type {any} */ movie) => releaseState(movie, NOW).state;
const noticeOf = (/** @type {any} */ movie) => releaseNotice(releaseState(movie, NOW));

test('release: a film dated ahead is not out, and says when', () => {
  const film = { release_date: '2027-12-17', release_dates: dates({ US: [[3, '2027-12-17']] }) };
  assert.equal(stateOf(film), 'upcoming');
  assert.equal(noticeOf(film), 'Not out yet. In theaters on 17 December 2027.');
  assert.equal(noticeOf({ release_date: '2027-12-17' }), 'Not out yet. In theaters on 17 December 2027.', 'a list item');
  assert.equal(noticeOf({ release_date: '2027-03-05', release_dates: dates({ US: [[4, '2027-03-05']] }) }), 'Not out yet. Out on 5 March 2027.');
});

test('release: a film without a date says so; one we know nothing of says nothing', () => {
  assert.equal(noticeOf({ release_date: '', release_dates: dates({}) }), 'Not out yet. No release date.');
  assert.equal(stateOf({ title: 'Saved before dates were kept' }), 'unknown');
  assert.equal(noticeOf({ title: 'Saved before dates were kept' }), '');
});

test('release: a film out in one country only', () => {
  const abroad = { release_date: '2026-12-01', release_dates: dates({ FR: [[3, '2026-12-01']] }) };
  assert.equal(stateOf(abroad), 'theaters', 'this country has no date of its own');
  const laterHere = { release_date: '2026-12-01', release_dates: dates({ FR: [[3, '2026-12-01']], US: [[3, '2027-02-12']] }) };
  assert.equal(noticeOf(laterHere), 'Not out yet. In theaters on 12 February 2027.');
  assert.equal(stateOf({ ...laterHere, release_dates: dates({ FR: [[4, '2026-12-20']], US: [[3, '2027-02-12']] }) }), 'digital', 'out digitally anywhere is out');
});

test('release: a normal film, one in theaters, and an old one with thin dates', () => {
  assert.equal(stateOf({ release_date: '2026-06-01', release_dates: dates({ US: [[3, '2026-06-01'], [4, '2026-07-15']] }) }), 'digital');
  assert.equal(stateOf({ release_date: '2026-12-11', release_dates: dates({ US: [[1, '2026-11-30'], [3, '2026-12-11'], [4, '2027-02-01']] }) }), 'theaters');
  assert.equal(noticeOf({ release_date: '2026-12-11', release_dates: dates({ US: [[3, '2026-12-11']] }) }), 'In theaters now. Not available yet.');
  assert.equal(stateOf({ release_date: '1954-04-26', release_dates: dates({ US: [[3, '1954-04-26']] }) }), 'unknown');
  assert.equal(stateOf({ release_date: '1999-01-01' }), 'unknown');
});

test('film search: episodes of a series are not the film', () => {
  for (const name of ['Avengers.Secret.Wars.S04E17.1080p.WEB-DL', 'Avengers Secret Wars 4x17', 'Avengers.Secret.Wars.S04.1080p', 'Avengers Secret Wars Season 4', 'Avengers.Secret.Wars.S01-S05']) {
    assert.equal(isSeriesRelease(name, 'Avengers: Secret Wars'), true, name);
  }
  assert.equal(isSeriesRelease('Avengers.Secret.Wars.2027.1080p.WEB-DL.x264', 'Avengers: Secret Wars'), false);
  assert.equal(isSeriesRelease('Open.Season.2.2008.1080p.BluRay', 'Open Season 2'), false);
  assert.equal(isSeriesRelease('Season.2.2019.1080p', 'Season 2'), false, 'the title itself reads that way');
  assert.equal(isSeriesRelease('Season.2.S01E03.1080p', 'Season 2'), true);
});

test('ranking: a file far too small for the runtime is marked, a small encode is not', () => {
  const rank = (/** @type {number} */ gb, /** @type {string} */ name) => {
    const fileSize = gb * 1024 ** 3;
    return rankResult({ quality: parseQuality(name, fileSize), fileSize, nbSeeders: 4 }, 150);
  };
  assert.equal(rank(0.85, 'Film.1080p.WEB-DL.x264').tooSmall, true);
  assert.equal(rank(2.2, 'Film.1080p.WEB-DL.x264').tooSmall, undefined);
  assert.equal(rank(1.4, 'Film.1080p.WEB-DL.x265').tooSmall, undefined);
});

test('a film search drops episodes; a show search keeps them', async (t) => {
  const results = ['Secret.Wars.S04E17.1080p.WEB-DL', 'Secret.Wars.1080p.WEB-DL'].map((fileName, i) => ({
    fileName, fileUrl: `magnet:?xt=urn:btih:${String(i + 1).repeat(40)}`, fileSize: 2 * 1024 ** 3, nbSeeders: 4,
  }));
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port !== '8080') return undefined;
      if (call.url.pathname === '/api/v2/search/results') return json({ results });
      return json([{ id: 1, status: 'Stopped', total: results.length }]);
    },
  });
  t.after(app.close);
  const names = async (/** @type {string} */ query) => (await app.api(`/api/library/search/1/processed?title=Secret%20Wars${query}`))
    .data.results.map((/** @type {{ fileName: string }} */ r) => r.fileName).sort();
  assert.deepEqual(await names('&type=movie'), ['Secret.Wars.1080p.WEB-DL']);
  assert.equal((await names('')).length, 2);
});

test('home: Now in Theaters holds only films that are in theaters and nowhere else, without waiting', async (t) => {
  const ago = (/** @type {number} */ days) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
  const inTheaters = dates({ US: [[3, ago(20)]] });
  const outDigitally = dates({ US: [[3, ago(60)], [4, ago(7)]] });
  /** @type {() => void} */
  let answer = () => {};
  const held = new Promise((resolve) => { answer = () => resolve(undefined); });
  const app = await startApp({
    upstream: async (call) => {
      if (call.url.host !== 'api.themoviedb.org') return undefined;
      const id = /\/movie\/(\d+)\/release_dates$/.exec(call.url.pathname)?.[1];
      if (!id) return json({ results: [1, 2].map((n) => ({ id: n, poster_path: '/abcdefgh1.jpg', release_date: ago(20) })) });
      await held;
      return json(id === '1' ? inTheaters : outDigitally);
    },
  });
  t.after(app.close);
  const row = async () => (await app.api('/api/home')).data.rows.find((/** @type {{ title: string }} */ r) => r.title === 'Now in Theaters');

  const cold = await row();
  assert.deepEqual(cold.items, [], 'Home answers before the release dates are in, and claims nothing');
  answer();
  await app.services.warmup.warm();
  const warm = await row();
  assert.deepEqual(warm.items.map((/** @type {{ id: number }} */ i) => i.id), [1]);
  assert.equal(warm.note, 'In theaters now. Not available yet.');
});

test('My List says a film is not out only from a date still ahead', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const save = (/** @type {number} */ id, /** @type {string} */ release_date) => app.api(`/api/watchlist/movie/${id}`, {
    method: 'PUT', body: { title: 'Film', release_date },
  });
  await save(1, '2027-12-17');
  await save(2, '');
  await save(3, 'soon');
  await save(4, '2026-06-01');
  const items = (await app.api('/api/watchlist')).data.items;
  const states = [1, 2, 3, 4].map((id) => stateOf(items.find((/** @type {any} */ i) => i.id === id)));
  assert.deepEqual(states, ['upcoming', 'unknown', 'unknown', 'unknown']);
});
