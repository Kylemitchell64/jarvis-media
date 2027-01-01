'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, json, plexFixture, plexHandler } = require('./helpers');
const { personalRows } = require('../src/taste');
const { HOME_ROWS } = require('../src/home');

const item = (/** @type {number} */ id) => ({ id, poster_path: `/poster${String(id).padStart(8, '0')}.jpg`, popularity: 1 });
const ids = (/** @type {{ id: number }[]} */ list) => list.map((x) => x.id);

test('thumbs: a row leaves out what was turned down, puts what is similar last and is filled up', async () => {
  /** @type {string[]} */
  const asked = [];
  const tmdb = {
    get: async (/** @type {string} */ endpoint, /** @type {Record<string, string>=} */ params) => {
      asked.push(`${endpoint} ${params?.page || ''}`);
      return { results: endpoint.endsWith('/similar') ? [item(2)] : [item(3), item(4), item(5)] };
    },
  };
  const rows = [{ key: 'trendingMovies', title: 'Trending Movies', type: /** @type {const} */ ('movie'), items: [item(1), item(2), item(3)] }];
  const rated = (/** @type {string} */ rating) => [{ ...item(1), media_type: /** @type {const} */ ('movie'), rating }];
  assert.deepEqual(ids((await personalRows(tmdb, rows, /** @type {any} */ (rated('down'))))[0].items), [3, 4, 5]);
  assert.deepEqual(asked, ['/movie/1/similar ', `${HOME_ROWS[0].endpoint} 2`]);
  assert.equal(await personalRows(tmdb, rows, /** @type {any} */ (rated('up'))), rows, 'nothing turned down: the shared rows');
  const other = [{ ...rows[0], items: [item(2), item(3)] }];
  assert.deepEqual(ids((await personalRows(tmdb, other, /** @type {any} */ (rated('down'))))[0].items), [3, 2], 'similar ones stay, at the end');
});

test('thumbs: each person\'s own, checked, kept in a file, and Recommended for you follows them', async (t) => {
  const recommend = (/** @type {number[]} */ list) => json({ results: list.map(item) });
  const app = await startApp({
    env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' },
    upstream: (call) => {
      if (call.url.host !== 'api.themoviedb.org') return plexHandler(plexFixture())(call);
      const p = call.url.pathname;
      if (p === '/3/movie/949/recommendations') return recommend([101, 102]);
      if (p === '/3/movie/700/recommendations') return recommend([103]);
      if (p === '/3/movie/101/similar') return recommend([]);
      if (p === '/3/movie/800/similar') return recommend([102]);
      return recommend([]);
    },
  });
  t.after(() => app.close());
  const as = (/** @type {string} */ who) => ({ 'tailscale-user-login': `${who}@example.com`, 'x-forwarded-for': '100.64.0.2' });
  const rate = (/** @type {string} */ who, /** @type {number} */ id, /** @type {string} */ rating) => app.api(`/api/ratings/movie/${id}`, { method: 'PUT', headers: { ...as(who), 'x-requested-with': 'jarvis' }, body: { rating, title: `Film ${id}` } });
  const recommended = async (/** @type {string} */ who) => ids((await app.api('/api/plex/recommendations', { headers: as(who) })).data.items);

  assert.equal((await rate('member', 5, 'sideways')).status, 400);
  assert.deepEqual(await recommended('member'), [101, 102]);
  for (const [id, rating] of /** @type {const} */ ([[700, 'up'], [101, 'down'], [800, 'down']])) assert.equal((await rate('member', id, rating)).status, 200);
  assert.deepEqual(await recommended('member'), [103, 102], 'liked seeds count, turned down is gone, similar ranks lower');
  assert.deepEqual(await recommended('owner'), [101, 102], 'nobody else is affected');
  assert.deepEqual(ids((await app.api('/api/ratings', { headers: as('member') })).data.items).sort(), [101, 700, 800]);
  assert.deepEqual((await app.api('/api/ratings', { headers: as('owner') })).data.items, []);
  assert.equal(fs.readdirSync(path.join(app.config.dataDir, 'users')).length, 1);
  await app.api('/api/ratings/movie/101', { method: 'DELETE', headers: { ...as('member'), 'x-requested-with': 'jarvis' } });
  assert.deepEqual(await recommended('member'), [101, 103, 102]);
});

test('thumbs: Now in Theaters is only filled up with films still in theaters', async () => {
  const at = HOME_ROWS.findIndex((r) => r.theatersOnly);
  const recent = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();
  const dates = (/** @type {number} */ type) => ({ value: { results: [{ iso_3166_1: 'US', release_dates: [{ type, release_date: recent }] }] }, fresh: true });
  const tmdb = {
    get: async (/** @type {string} */ endpoint) => ({ results: endpoint.endsWith('/similar') ? [] : [item(2), item(3)] }),
    // 2 is out on digital, 3 is only in theaters.
    peek: (/** @type {string} */ endpoint) => dates(endpoint === '/movie/2/release_dates' ? 4 : 3),
  };
  const row = { key: null, title: 'Now in Theaters', type: /** @type {const} */ ('movie'), items: [item(1), item(4)] };
  const rows = HOME_ROWS.map((_, i) => (i === at ? row : { ...row, items: [] }));
  const result = await personalRows(tmdb, rows, /** @type {any} */ ([{ ...item(1), media_type: 'movie', rating: 'down' }]));
  assert.deepEqual(ids(result[at].items), [4, 3]);
});
