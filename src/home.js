'use strict';

const { releaseState, THEATERS_NOTE } = require('../public/release.js');
const { TTL } = require('./tmdb');

const MIN_VOTES_FOR_DISCOVER = '50';
const WATCH_REGION = 'US';

/**
 * The query /discover sends to TMDB. Shared with the home rows so a row and
 * the same /api/discover call hit one cache entry.
 * @param {{ genre?: string, provider?: string, page?: number }} options
 */
function discoverParams({ genre, provider, page = 1 }) {
  /** @type {Record<string, string>} */
  const params = { sort_by: 'popularity.desc', 'vote_count.gte': MIN_VOTES_FOR_DISCOVER, page: String(page) };
  if (genre) params.with_genres = genre;
  if (provider) {
    params.with_watch_providers = provider;
    params.watch_region = WATCH_REGION;
  }
  return params;
}

/**
 * The home screen's rows, in order. `key` names the rows the page shows on its
 * own (trending, popular); the rest are the category rows under them.
 * Add a category row here.
 * @type {ReadonlyArray<{ key?: string, title: string, type: 'movie' | 'tv', endpoint: string, params?: Record<string, string>, theatersOnly?: boolean }>}
 */
const HOME_ROWS = Object.freeze([
  { key: 'trendingMovies', title: 'Trending Movies', type: 'movie', endpoint: '/trending/movie/week' },
  { key: 'trendingTV', title: 'Trending TV', type: 'tv', endpoint: '/trending/tv/week' },
  { key: 'popularMovies', title: 'Popular Movies', type: 'movie', endpoint: '/movie/popular' },
  { title: 'Now in Theaters', type: 'movie', endpoint: '/movie/now_playing', theatersOnly: true },
  { title: 'Top Rated', type: 'movie', endpoint: '/movie/top_rated', params: { page: '1' } },
  ...[
    ['Netflix', '8'], ['Prime Video', '9'], ['Max', '384'], ['Disney+', '337'], ['Hulu', '15'], ['Apple TV+', '350'],
  ].map(([title, provider]) => ({ title, type: /** @type {'movie'} */ ('movie'), endpoint: '/discover/movie', params: discoverParams({ provider }) })),
  ...[
    ['Action', '28'], ['Comedy', '35'], ['Sci-Fi', '878'], ['Horror', '27'], ['Thriller', '53'],
    ['Animation', '16'], ['Romance', '10749'], ['Documentary', '99'],
  ].map(([title, genre]) => ({ title, type: /** @type {'movie'} */ ('movie'), endpoint: '/discover/movie', params: discoverParams({ genre }) })),
]);

/**
 * @typedef {{ key: string | null, title: string, type: 'movie' | 'tv', items: Array<{ id: number, poster_path?: string, backdrop_path?: string, release_date?: string }>, note?: string }} HomeRow
 */

/**
 * The films of a list that are in theaters and nowhere else. Each one's release
 * dates are a request of their own, so only what the cache holds is judged: a
 * film not asked about yet is left out and fetched, for the next visit.
 *
 * @param {Parameters<typeof loadHomeRows>[0]} tmdb
 * @param {HomeRow['items']} items
 * @param {boolean} wait true in the warm-up, which has the time to fetch them first
 */
async function inTheatersOnly(tmdb, items, wait) {
  const endpoint = (/** @type {number} */ id) => `/movie/${id}/release_dates`;
  const fetches = items
    .filter((item) => !tmdb.peek(endpoint(item.id))?.fresh)
    .map((item) => tmdb.get(endpoint(item.id), {}, { ttlMs: TTL.details }).catch(() => null));
  if (wait) await Promise.all(fetches);
  return items.filter((item) => {
    const dates = tmdb.peek(endpoint(item.id))?.value;
    return Boolean(dates) && releaseState({ ...item, release_dates: dates }).state === 'theaters';
  });
}

/**
 * Every home row, fetched in parallel through the TMDB cache. A row that fails
 * comes back empty; only when every row fails is it an error.
 *
 * @param {{
 *   get: (endpoint: string, params?: Record<string, string>, options?: { refresh?: boolean, ttlMs?: number }) => Promise<any>,
 *   peek: (endpoint: string) => { value: any, fresh: boolean } | undefined,
 * }} tmdb
 * @param {{ refresh?: boolean, wait?: boolean }} [options] refresh: ask TMDB even where the cache is fresh; wait: for release dates too
 * @returns {Promise<HomeRow[]>}
 */
async function loadHomeRows(tmdb, { refresh = false, wait = false } = {}) {
  const settled = await Promise.allSettled(HOME_ROWS.map((row) => tmdb.get(row.endpoint, row.params, { refresh })));
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed && settled.every((s) => s.status === 'rejected')) throw failed.reason;
  return Promise.all(HOME_ROWS.map(async (row, i) => {
    const outcome = settled[i];
    const results = outcome.status === 'fulfilled' ? outcome.value?.results || [] : [];
    const items = results.filter((/** @type {{ poster_path?: string }} */ r) => r.poster_path);
    return {
      key: row.key || null,
      title: row.title,
      type: row.type,
      ...(row.theatersOnly ? { items: await inTheatersOnly(tmdb, items, wait), note: THEATERS_NOTE } : { items }),
    };
  }));
}

module.exports = { HOME_ROWS, discoverParams, inTheatersOnly, loadHomeRows };
