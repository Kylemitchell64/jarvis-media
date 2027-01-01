'use strict';

/**
 * Finds the holiday episodes of the shows a person watches. Each show is read
 * from TMDB once a day and only its matches are kept, in
 * data/holiday-scan.json, so that a restart does not read every show again.
 */

const { readFileSync } = require('node:fs');
const { replaceFile } = require('./replaceFile');
const { matchEpisode, dayOf } = require('./holidays');
const { AppError } = require('./errors');

const FRESH_MS = 24 * 60 * 60 * 1000;
/** A show TMDB would not give is not asked for again at once. */
const RETRY_MS = 10 * 60 * 1000;
/** TMDB appends this many seasons to one answer. */
const SEASONS_PER_CALL = 20;
const SCANS_AT_ONCE = 4;
const STILL_PATH = /^\/[A-Za-z0-9_-]+\.(?:jpg|png)$/;
const HISTORY_ITEMS = 2000;
/** Shows watched and since deleted that are looked up by name. */
const MAX_HISTORY_SHOWS = 40;
const HISTORY_TTL_MS = 60 * 60 * 1000;

/**
 * @typedef {{ season: number, episode: number, name: string, air_date: string, still_path: string,
 *   match: Record<string, 'sure' | 'likely'> }} Found
 * @typedef {{ id: number, title: string, year: number | null, country: string, poster_path: string,
 *   checkedAt: number, aired: Record<string, number>, episodes: Found[] }} Scan
 */

/** What is kept of a TMDB episode. @param {any} e @param {number} season */
const episodeOf = (e, season) => ({
  season,
  episode: Number(e.episode_number),
  name: String(e.name || '').slice(0, 200),
  air_date: String(e.air_date || ''),
  still_path: STILL_PATH.test(e.still_path) ? e.still_path : '',
});

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./tmdb').createTmdb>} deps.tmdb
 * @param {string} deps.file
 * @param {() => number} [deps.now]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createHolidayScanner({ tmdb, file, now = Date.now, logger }) {
  /** @type {Map<number, Scan>} */
  const scans = new Map();
  try {
    for (const kept of Object.values(JSON.parse(readFileSync(file, 'utf8')))) scans.set(kept.id, kept);
  } catch { /* none yet, or unreadable: they are read from TMDB again */ }
  /** @type {Map<number, number>} when a scan of a show failed */
  const failed = new Map();
  /** @type {Map<number, Promise<Scan | null>>} */
  const running = new Map();
  /** @type {number[]} */
  const waiting = [];
  let workers = 0;

  const save = () => {
    try {
      replaceFile(file, JSON.stringify(Object.fromEntries(scans)));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not keep the holiday episodes found', { error: String(err?.message || err) });
    }
  };

  /** @param {number} id @returns {Promise<Scan>} */
  async function read(id) {
    const show = await tmdb.get(`/tv/${id}`, {}, { keep: false });
    const numbers = (show?.seasons || []).map((/** @type {any} */ s) => s.season_number).filter((/** @type {unknown} */ n) => Number.isInteger(n));
    const today = dayOf(now());
    /** @type {Record<string, number>} */
    const aired = {};
    /** @type {Found[]} */
    const episodes = [];
    for (let i = 0; i < numbers.length; i += SEASONS_PER_CALL) {
      const batch = numbers.slice(i, i + SEASONS_PER_CALL);
      const answer = await tmdb.get(`/tv/${id}`, { append_to_response: batch.map((/** @type {number} */ n) => `season/${n}`).join(',') }, { keep: false });
      for (const season of batch) {
        // One that has not aired cannot be added yet.
        const list = (answer?.[`season/${season}`]?.episodes || []).filter((/** @type {any} */ e) => e.air_date && e.air_date <= today);
        aired[season] = list.length;
        for (const e of list) {
          const match = matchEpisode(e);
          if (Object.keys(match).length) episodes.push({ ...episodeOf(e, season), match });
        }
      }
    }
    return {
      id,
      title: String(show?.name || ''),
      year: Number(String(show?.first_air_date || '').slice(0, 4)) || null,
      country: String(show?.origin_country?.[0] || ''),
      poster_path: STILL_PATH.test(show?.poster_path) ? show.poster_path : '',
      checkedAt: now(),
      aired,
      episodes,
    };
  }

  /** @param {number} id @returns {Promise<Scan | null>} */
  function scan(id) {
    let task = running.get(id);
    if (!task) {
      task = read(id).then((found) => {
        scans.set(id, found);
        failed.delete(id);
        return found;
      }, (err) => {
        failed.set(id, now());
        logger?.warn('could not look for holiday episodes in a show', { id, error: String(err?.message || err) });
        return scans.get(id) ?? null;
      }).finally(() => {
        running.delete(id);
        if (!running.size && !waiting.length) save();
      });
      running.set(id, task);
    }
    return task;
  }

  const due = (/** @type {number} */ id) => now() - (scans.get(id)?.checkedAt ?? -Infinity) >= FRESH_MS && now() - (failed.get(id) ?? -Infinity) >= RETRY_MS;

  async function work() {
    workers += 1;
    for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) await scan(id);
    workers -= 1;
  }

  return {
    /** @param {number} id */
    get: (id) => scans.get(id),

    /** One show, now if nothing is kept of it. @param {number} id */
    async of(id) {
      const kept = scans.get(id);
      if (!kept) return scan(id);
      if (due(id)) scan(id);
      return kept;
    },

    /**
     * Start reading the shows that are due, behind the answer.
     * @param {number[]} ids
     * @returns {number} how many have not been read yet and still may be
     */
    ensure(ids) {
      for (const id of ids) if (due(id) && !running.has(id) && !waiting.includes(id)) waiting.push(id);
      while (workers < SCANS_AT_ONCE && waiting.length) work();
      return ids.filter((id) => !scans.has(id) && (running.has(id) || waiting.includes(id))).length;
    },

    /** Episode names of one season, for adding one by hand. @param {number} id @param {number} season */
    async season(id, season) {
      const answer = await tmdb.get(`/tv/${id}/season/${season}`, {}, { ttlMs: FRESH_MS });
      return (answer?.episodes || []).map((/** @type {any} */ e) => episodeOf(e, season));
    },
  };
}

/**
 * The shows a person watches: in the library, on their My List, or watched
 * before. A show that was watched and then deleted is known by name only, and
 * counts when TMDB has a show of exactly that name. The history is the whole
 * server's, so only the owner gets the shows known from it.
 *
 * @param {object} deps
 * @param {() => Promise<import('./library').Library>} deps.getLibrary
 * @param {ReturnType<typeof import('./watchlist').createWatchlists>} deps.watchlists
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {ReturnType<typeof import('./tmdb').createTmdb>} deps.tmdb
 * @param {() => number} [deps.now]
 */
function createWatchedShows({ getLibrary, watchlists, plex, tmdb, now = Date.now }) {
  /** @type {{ at: number, names: string[] } | null} */
  let history = null;

  async function watchedNames() {
    if (history && now() - history.at < HISTORY_TTL_MS) return history.names;
    const answer = await plex.json(`/status/sessions/history/all?sort=viewedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=${HISTORY_ITEMS}`).catch(() => null);
    if (!answer) return history?.names ?? [];
    const names = [...new Set((answer.Metadata || [])
      .filter((/** @type {any} */ m) => m.type === 'episode' && typeof m.grandparentTitle === 'string')
      .map((/** @type {any} */ m) => m.grandparentTitle))];
    history = { at: now(), names: /** @type {string[]} */ (names) };
    return history.names;
  }

  /** @param {string} name */
  async function idByName(name) {
    const answer = await tmdb.get('/search/tv', { query: name }, { ttlMs: FRESH_MS }).catch(() => null);
    const hit = (answer?.results || []).find((/** @type {any} */ r) => String(r.name).toLowerCase() === name.toLowerCase());
    return hit ? Number(hit.id) : 0;
  }

  /** A library Plex cannot be asked about is an error, not an empty one: everything would look missing. */
  const library = () => getLibrary().catch((err) => {
    if (err instanceof AppError && err.code === 'plex_unconfigured') return null;
    throw err;
  });

  return {
    library,
    /**
     * @param {import('./access').User} user
     * @returns {Promise<{ ids: number[], library: import('./library').Library | null }>}
     */
    async forUser(user) {
      const [lib, list] = await Promise.all([library(), watchlists.forUser(user).list()]);
      const inLibrary = (lib?.shows ?? []).map((s) => Number(s.tmdbId)).filter(Boolean);
      const names = new Set((lib?.shows ?? []).map((s) => s.title.toLowerCase()));
      const gone = lib && user.role === 'owner' ? (await watchedNames()).filter((n) => !names.has(n.toLowerCase())).slice(0, MAX_HISTORY_SHOWS) : [];
      const watched = (await Promise.all(gone.map(idByName))).filter(Boolean);
      return {
        ids: [...new Set([...inLibrary, ...list.filter((x) => x.media_type === 'tv').map((x) => x.id), ...watched])],
        library: lib,
      };
    },
  };
}

/**
 * The episodes of one show that are about a holiday: what was found, with the
 * corrections made by hand, and the library's key for those that are there.
 *
 * @param {Scan | undefined} scan
 * @param {string} holiday
 * @param {import('./holidayStore').Corrections | undefined} corrections
 * @param {import('./library').Library | null} library
 */
function holidayEpisodes(scan, holiday, corrections, library) {
  const removed = corrections?.remove ?? {};
  /** @type {Map<string, import('./holidayStore').HandEpisode & { sure: boolean, byHand: boolean }>} */
  const episodes = new Map();
  for (const { match, ...e } of scan?.episodes ?? []) {
    const key = `${e.season}.${e.episode}`;
    if (match[holiday] && !removed[key]) episodes.set(key, { ...e, sure: match[holiday] === 'sure', byHand: false });
  }
  for (const [key, e] of Object.entries(corrections?.add ?? {})) episodes.set(key, { ...e, sure: true, byHand: true });
  const show = library?.shows.find((s) => Number(s.tmdbId) === scan?.id);
  const there = new Map((show?.seasons ?? []).flatMap((s) => s.episodes.map((e) => [`${s.index}.${e.index}`, e.key])));
  return {
    episodes: [...episodes].map(([key, e]) => ({ ...e, key: there.get(key) ?? null }))
      .sort((a, b) => a.season - b.season || a.episode - b.episode),
    removed: Object.values(removed).sort((a, b) => a.season - b.season || a.episode - b.episode),
  };
}

module.exports = { createHolidayScanner, createWatchedShows, holidayEpisodes };
