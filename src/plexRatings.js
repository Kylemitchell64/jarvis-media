'use strict';

/**
 * The owner's thumbs and Plex's ratings, kept in step through the local server.
 * The token is the owner's, so nobody else's thumbs reach Plex, and Plex's
 * ratings count for nobody else.
 *
 * A thumb up is 10 and a thumb down 2 on Plex's scale of 0 to 10. Jarvis writes
 * only where Plex has no rating or still has the one Jarvis set, so stars given
 * by hand stay. The thumb itself is saved first (taste.js); what Plex has yet
 * to hear is kept in data/plex-ratings.json and tried again until it has.
 */

const path = require('node:path');
const { readPatiently, saveFile } = require('./replaceFile');
const { keyOf } = require('./taste');

const PLEX_RATING = { up: 10, down: 2 };
const LIKED_FROM = 8;
const DISLIKED_TO = 4;
/** Plex's own value for "take the rating away". */
const NO_RATING = -1;
const STARS_TTL_MS = 60 * 1000;
/** A page does not wait longer than this for Plex's ratings; the last ones read do. */
const STARS_WAIT_MS = 2000;
const RETRY_MS = 5 * 60 * 1000;

/** @typedef {import('./taste').Rated} Rated */
/**
 * set: ratingKey -> the rating Jarvis wrote. pending: "movie:949" -> the rating
 * still to be written, null to take Jarvis's back. ignored: "movie:949" -> a
 * hand rating whose thumb was taken back in Jarvis.
 * @typedef {{ set: Record<string, number>, pending: Record<string, number | null>, ignored: Record<string, number> }} State
 */

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./taste').createRatings>} deps.ratings
 * @param {Pick<ReturnType<typeof import('./plex').createPlex>, 'json' | 'raw'>} deps.plex
 * @param {() => Promise<import('./library').Library>} deps.library
 * @param {() => void} deps.changed the library's listing is out of date
 * @param {string} deps.dataDir
 * @param {() => number} [deps.now]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createPlexRatings({ ratings, plex, library, changed, dataDir, now = Date.now, logger }) {
  const file = path.join(dataDir, 'plex-ratings.json');
  /** @type {Promise<State> | undefined} */
  let loading;
  const state = () => {
    loading ??= readPatiently(file).then(JSON.parse).catch(() => null)
      .then((saved) => ({ set: { ...saved?.set }, pending: { ...saved?.pending }, ignored: { ...saved?.ignored } }));
    return loading;
  };
  const save = async () => saveFile(file, JSON.stringify(await state()))
    .catch((err) => logger?.warn('could not save what Plex still has to hear', { error: String(err?.message || err) }));

  /** @type {import('./library').Library['stars']} */
  let stars = new Map();
  let askedAt = -Infinity;
  /** @type {Promise<unknown>} */
  let reading = Promise.resolve();
  async function readStars() {
    if (now() - askedAt >= STARS_TTL_MS) {
      askedAt = now();
      reading = library().then((lib) => { stars = lib.stars; }, () => undefined);
    }
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    await Promise.race([reading, new Promise((resolve) => { timer = setTimeout(resolve, STARS_WAIT_MS); })]);
    clearTimeout(timer);
    return stars;
  }

  /** Bring one title's copies in Plex to `want`. @param {string} title "movie:949" @param {number | null} want */
  async function write(title, want) {
    const { set } = await state();
    const [type, id] = title.split(':');
    const lib = await library();
    const copies = (type === 'tv' ? lib.shows : lib.movies).filter((x) => x.tmdbId === Number(id));
    // Not in the library: nothing to rate, unless its computer is only off.
    if (!copies.length && want !== null && lib.hidden.size) throw new Error('not listed while a computer is off');
    for (const { key } of copies) {
      const value = (await plex.json(`/library/metadata/${key}`)).Metadata?.[0]?.userRating;
      const current = typeof value === 'number' ? value : null;
      const ours = current !== null && current === set[key];
      if (want === null ? !ours : current !== null && !ours) {
        delete set[key]; // rated by hand, or nothing of Jarvis's to take back
        continue;
      }
      if (current !== want) {
        const res = await plex.raw(`/:/rate?key=${key}&identifier=com.plexapp.plugins.library&rating=${want ?? NO_RATING}`, { method: 'PUT', retries: 0 });
        await res.arrayBuffer().catch(() => undefined);
        if (!res.ok) throw new Error(`Plex answered ${res.status}`);
        changed();
        askedAt = -Infinity;
      }
      if (want === null) delete set[key];
      else set[key] = want;
    }
  }

  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  /** @type {NodeJS.Timeout | undefined} */
  let retry;
  /** Write everything that is waiting, one at a time. */
  function flush() {
    const run = queue.then(async () => {
      clearTimeout(retry);
      retry = undefined;
      const { pending } = await state();
      for (const [title, want] of Object.entries(pending)) {
        try {
          await write(title, want);
          // Changed again meanwhile: the flush that change started writes it.
          if (pending[title] === want) delete pending[title];
        } catch (/** @type {any} */ err) {
          logger?.debug?.('Plex has not taken a rating yet', { error: String(err?.message || err) });
          retry ??= setTimeout(flush, RETRY_MS).unref();
        }
        await save();
      }
    });
    queue = run.catch(() => undefined);
    return queue;
  }

  /** @param {string} title @param {number | null} want */
  async function owes(title, want) {
    (await state()).pending[title] = want;
    await save();
    flush();
  }

  /**
   * The same lists taste.js keeps, with the owner's joined to Plex.
   * @param {import('./access').User} user
   */
  function forUser(user) {
    const own = ratings.forUser(user);
    if (user.role !== 'owner') return own;
    return {
      /** Thumbs given in Jarvis, then those read from Plex's ratings. */
      async list() {
        const [given, starred, saved] = await Promise.all([own.list(), readStars(), state()]);
        // Left from before a restart: try again now that somebody is here.
        if (!retry && Object.keys(saved.pending).length) flush();
        const titles = new Set(given.map((r) => keyOf(r.media_type, r.id)));
        /** @type {Rated[]} */
        const read = [];
        for (const [key, s] of starred) {
          const title = keyOf(s.type, s.tmdbId);
          const rating = s.value >= LIKED_FROM ? 'up' : s.value <= DISLIKED_TO ? 'down' : '';
          if (!rating || titles.has(title) || saved.set[key] === s.value || saved.ignored[title] === s.value) continue;
          titles.add(title);
          read.push({ id: s.tmdbId, media_type: s.type, title: s.title, year: s.year, poster_path: '', backdrop_path: '', vote_average: 0, addedAt: s.at * 1000, rating });
        }
        return [...given, ...read].sort((a, b) => b.addedAt - a.addedAt);
      },
      /** @param {'movie' | 'tv'} type @param {number} id @param {any} body */
      async add(type, id, body) {
        const item = /** @type {Rated} */ (await own.add(type, id, body));
        const title = keyOf(type, id);
        delete (await state()).ignored[title];
        await owes(title, PLEX_RATING[/** @type {'up' | 'down'} */ (item.rating)]);
        return item;
      },
      /** @param {'movie' | 'tv'} type @param {number} id */
      async remove(type, id) {
        const result = await own.remove(type, id);
        const title = keyOf(type, id);
        // A thumb that only came from Plex stays there, and stops counting here.
        if (!result.removed) {
          for (const s of (await readStars()).values()) {
            if (keyOf(s.type, s.tmdbId) === title) (await state()).ignored[title] = s.value;
          }
        }
        await owes(title, null);
        return result;
      },
    };
  }

  return { forUser, flush };
}

module.exports = { createPlexRatings };
