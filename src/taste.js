'use strict';

/**
 * Thumbs up and down. Each person's are one file, kept like My List. A title
 * turned down is not suggested again, and what TMDB lists as similar to it is
 * suggested less. Only suggestions change: nothing is hidden from the Library,
 * Continue watching, Downloads, collections or search.
 *
 * A thumb read from Plex's ratings (`fromPlex`) filters and orders what is here,
 * and never causes a request to TMDB.
 */

const { AppError } = require('./errors');
const { HOME_ROWS, inTheatersOnly } = require('./home');
const { createWatchlists, sanitizeItem } = require('./watchlist');

const RATINGS = ['up', 'down'];
/** The newest thumbs down that TMDB is asked about. */
const SIMILAR_SEEDS = 20;
const SIMILAR_TTL_MS = 12 * 60 * 60 * 1000;

/** @typedef {import('./watchlist').WatchlistItem & { rating?: string, fromPlex?: boolean }} Rated */
/** "movie:949": a TMDB id alone names both a film and a show. @param {string} type @param {unknown} id */
const keyOf = (type, id) => `${type}:${id}`;

/** @param {{ dataDir: string, firstOwner?: string, now?: () => number, logger?: import('./logger').Logger }} options */
const createRatings = (options) => createWatchlists({
  ...options,
  name: 'ratings.json',
  what: 'The list of thumbs',
  sanitize: (mediaType, id, body, now) => {
    if (!RATINGS.includes(body?.rating)) throw new AppError(400, 'rating must be "up" or "down"');
    return { ...sanitizeItem(mediaType, id, body, now), rating: body.rating };
  },
});

/**
 * What to leave out, and how often each other title is similar to one of those.
 * @param {{ get: (endpoint: string, params?: Record<string, string>, options?: { ttlMs?: number }) => Promise<any> }} tmdb
 * @param {Rated[]} ratings newest first
 */
async function tasteOf(tmdb, ratings) {
  const down = ratings.filter((r) => r.rating === 'down');
  const asked = down.filter((r) => !r.fromPlex).slice(0, SIMILAR_SEEDS);
  const answers = await Promise.all(asked.map((r) => tmdb.get(`/${r.media_type}/${r.id}/similar`, {}, { ttlMs: SIMILAR_TTL_MS }).catch(() => null)));
  /** @type {Map<string, number>} */
  const lower = new Map();
  answers.forEach((answer, i) => {
    for (const item of answer?.results || []) {
      const key = keyOf(asked[i].media_type, item.id);
      lower.set(key, (lower.get(key) || 0) + 1);
    }
  });
  return { disliked: new Set(down.map((r) => keyOf(r.media_type, r.id))), lower };
}

/**
 * The home rows for one person: without what they turned down, what is similar
 * to it at the end, and a row that lost titles filled up from its next page.
 * @param {Parameters<typeof inTheatersOnly>[0]} tmdb
 * @param {import('./home').HomeRow[]} rows in the order of HOME_ROWS
 * @param {Rated[]} ratings
 */
async function personalRows(tmdb, rows, ratings) {
  if (!ratings.some((r) => r.rating === 'down')) return rows;
  const { disliked, lower } = await tasteOf(tmdb, ratings);
  const given = new Set(ratings.filter((r) => r.rating === 'down' && !r.fromPlex).map((r) => keyOf(r.media_type, r.id)));
  return Promise.all(rows.map(async (row, i) => {
    const out = (/** @type {{ id: number }} */ item) => disliked.has(keyOf(row.type, item.id));
    let items = row.items;
    if (items.some((item) => given.has(keyOf(row.type, item.id)))) {
      const next = await tmdb.get(HOME_ROWS[i].endpoint, { ...HOME_ROWS[i].params, page: '2' }).catch(() => null);
      let more = (next?.results || []).filter((/** @type {any} */ r) => r.poster_path && !row.items.some((x) => x.id === r.id));
      // The refill keeps the row's own rule.
      if (HOME_ROWS[i].theatersOnly) more = await inTheatersOnly(tmdb, more, false);
      items = items.concat(more);
    }
    const kept = items.filter((item) => !out(item));
    const less = (/** @type {{ id: number }} */ item) => lower.has(keyOf(row.type, item.id));
    return { ...row, items: [...kept.filter((x) => !less(x)), ...kept.filter(less)].slice(0, row.items.length) };
  }));
}

module.exports = { createRatings, tasteOf, personalRows, keyOf };
