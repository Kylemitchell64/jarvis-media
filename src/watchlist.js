'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');
const { readPatiently, saveFile } = require('./replaceFile');

const MAX_ITEMS = 500;
const FILE_VERSION = 1;

/**
 * @typedef {object} WatchlistItem
 * @property {number} id TMDB id
 * @property {'movie' | 'tv'} media_type
 * @property {string} title
 * @property {string} poster_path
 * @property {string} backdrop_path
 * @property {string} year
 * @property {number} vote_average
 * @property {string} [release_date] films only
 * @property {number} addedAt epoch ms
 */

/** TMDB image paths look like "/abc123.jpg". Anything else is dropped. */
const IMAGE_PATH = /^\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|svg)$/;

/**
 * Keep only known fields, with safe types, from whatever the browser sent.
 *
 * @param {'movie' | 'tv'} mediaType
 * @param {number} id
 * @param {any} body
 * @param {number} now
 * @returns {WatchlistItem}
 */
function sanitizeItem(mediaType, id, body, now) {
  const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 200) : '';
  if (!title) throw new AppError(400, 'Missing title');
  /** @param {unknown} value */
  const image = (value) => (typeof value === 'string' && IMAGE_PATH.test(value) ? value : '');
  const rating = Number(body.vote_average);
  return {
    id,
    media_type: mediaType,
    title,
    poster_path: image(body.poster_path),
    backdrop_path: image(body.backdrop_path),
    year: typeof body.year === 'string' && /^\d{4}$/.test(body.year) ? body.year : '',
    vote_average: Number.isFinite(rating) && rating >= 0 && rating <= 10 ? rating : 0,
    // A date still ahead says the film is not out. An empty one is not kept: it would never change here.
    ...(typeof body.release_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.release_date) ? { release_date: body.release_date } : {}),
    addedAt: now,
  };
}

/**
 * "My List": titles saved for later, stored in one JSON file so the phone and
 * the TV share it. Writes are serialised and atomic (write a temp file, then
 * rename over the real one), so a crash mid-write cannot corrupt the list.
 *
 * @param {{ file: string, seedFile?: string, now?: () => number, logger?: import('./logger').Logger, sanitize?: typeof sanitizeItem, what?: string }} options
 *   sanitize and what: another list of titles kept the same way (taste.js).
 *   seedFile: read once when `file` does not exist yet (a new person inheriting the household list)
 */
function createWatchlist({ file, seedFile, now = Date.now, logger, sanitize = sanitizeItem, what = 'My List' }) {
  /** @type {WatchlistItem[] | null} */
  let items = null;
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  /** Read once: a second read that ended later would undo a change made in between. @type {Promise<unknown> | undefined} */
  let reading;
  async function load() {
    reading ??= read();
    await reading;
    return /** @type {WatchlistItem[]} */ (items);
  }

  async function read() {
    try {
      const parsed = JSON.parse(await readPatiently(file));
      items = Array.isArray(parsed?.items) ? parsed.items : [];
    } catch (/** @type {any} */ err) {
      if (err?.code === 'ENOENT' && seedFile) {
        const seeded = await fs.readFile(seedFile, 'utf8').then((t) => JSON.parse(t), () => null);
        items = Array.isArray(seeded?.items) ? seeded.items : [];
        return;
      }
      if (err?.code !== 'ENOENT') {
        // Unreadable file: keep it aside rather than silently overwriting it.
        logger?.warn('watchlist file unreadable, starting empty', { error: String(err?.message || err) });
        await fs.rename(file, `${file}.corrupt-${now()}`).catch(() => undefined);
      }
      items = [];
    }
  }

  /** @param {WatchlistItem[]} next */
  async function save(next) {
    await saveFile(file, JSON.stringify({ version: FILE_VERSION, items: next }, null, 2));
    items = next;
  }

  /**
   * Run one change at a time.
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function serialise(task) {
    const result = queue.then(task, task);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    /** @returns {Promise<WatchlistItem[]>} newest first */
    async list() {
      return [...(await load())].sort((a, b) => b.addedAt - a.addedAt);
    },

    /**
     * Add, or refresh the stored details of, one title. Idempotent.
     * @param {'movie' | 'tv'} mediaType
     * @param {number} id
     * @param {unknown} body
     */
    add(mediaType, id, body) {
      return serialise(async () => {
        const current = await load();
        const existing = current.find((x) => x.id === id && x.media_type === mediaType);
        const item = sanitize(mediaType, id, body, existing?.addedAt ?? now());
        const rest = current.filter((x) => x !== existing);
        if (!existing && rest.length >= MAX_ITEMS) {
          throw new AppError(409, `${what} is full (${MAX_ITEMS} titles). Remove something first.`);
        }
        await save([...rest, item]);
        return item;
      });
    },

    /**
     * Idempotent: removing something that is not there succeeds.
     * @param {'movie' | 'tv'} mediaType
     * @param {number} id
     */
    remove(mediaType, id) {
      return serialise(async () => {
        const current = await load();
        const next = current.filter((x) => !(x.id === id && x.media_type === mediaType));
        if (next.length !== current.length) await save(next);
        return { removed: current.length - next.length };
      });
    },
  };
}

/**
 * One My List per person. The household list (LAN mode, or someone at the PC)
 * stays in data/watchlist.json, where it has always been. Each Tailscale user
 * gets data/users/<hash>/watchlist.json; the first owner starts with a copy of
 * the household list, so switching to Tailscale loses nothing.
 *
 * @param {{ dataDir: string, firstOwner?: string, now?: () => number, logger?: import('./logger').Logger, name?: string, sanitize?: typeof sanitizeItem, what?: string }} options
 */
function createWatchlists({ dataDir, firstOwner = '', now, logger, name = 'watchlist.json', sanitize, what }) {
  const householdFile = path.join(dataDir, name);
  /** @type {Map<string, ReturnType<typeof createWatchlist>>} */
  const lists = new Map();
  return {
    /** @param {import('./access').User} user */
    forUser(user) {
      const key = user.login ? `ts:${user.login}` : 'household';
      let list = lists.get(key);
      if (!list) {
        const file = user.login
          ? path.join(dataDir, 'users', crypto.createHash('sha256').update(user.login).digest('hex').slice(0, 16), name)
          : householdFile;
        const seedFile = user.login && user.login === firstOwner ? householdFile : undefined;
        list = createWatchlist({ file, seedFile, now, logger, sanitize, what });
        lists.set(key, list);
      }
      return list;
    },
  };
}

module.exports = { createWatchlist, createWatchlists, sanitizeItem, MAX_ITEMS };
