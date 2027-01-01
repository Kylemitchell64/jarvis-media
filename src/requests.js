'use strict';

const fs = require('node:fs/promises');
const { AppError } = require('./errors');
const { holidayById, activeSeasons, dayOf } = require('./holidays');
const { readPatiently, saveFile } = require('./replaceFile');

const FILE_VERSION = 1;
const MAX_REQUESTS = 500;
const IMAGE_PATH = /^\/[A-Za-z0-9]{8,64}\.(?:jpg|png)$/;

/**
 * @typedef {object} Asker
 * @property {string} id the person's access id
 * @property {string} name
 * @property {number} at epoch ms
 * @property {Record<string, number>} [holidays] holidays whose episodes they asked for, and when
 *
 * @typedef {object} TitleRequest
 * @property {number} id TMDB id
 * @property {'movie' | 'tv'} media_type
 * @property {string} title
 * @property {string} poster_path
 * @property {string} year
 * @property {Asker[]} askers everyone who asked, first first
 * @property {'pending' | 'approved' | 'declined'} status
 * @property {number} at when first asked
 * @property {number | null} decidedAt when the owner last answered
 */

/** The year of the holiday an ask made at `time` is for: this season's, or the next. @param {string} holiday @param {number} time */
function holidayYear(holiday, time) {
  const today = dayOf(time);
  const season = activeSeasons(today).find((s) => s.id === holiday);
  if (season) return season.year;
  const year = new Date(time).getFullYear();
  return (holidayById(holiday)?.day(year) ?? '') >= today ? year : year + 1;
}

/**
 * Requests: family members ask for a title, the owner approves or declines.
 * One entry per title, listing everyone who asked. Approving only records the
 * decision and tells the askers; finding and adding the title stays the
 * owner's own step. One JSON file, serialised atomic writes.
 *
 * @param {{ file: string, now?: () => number, logger?: import('./logger').Logger }} options
 */
function createRequests({ file, now = Date.now, logger }) {
  /** @type {TitleRequest[] | null} */
  let items = null;
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  /** Read once: a second read that ended later would undo a change made in between. @type {Promise<unknown> | undefined} */
  let reading;
  async function load() {
    reading ??= read();
    await reading;
    return /** @type {TitleRequest[]} */ (items);
  }

  async function read() {
    try {
      const parsed = JSON.parse(await readPatiently(file));
      items = Array.isArray(parsed?.items) ? parsed.items : [];
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') {
        logger?.warn('requests file unreadable, starting empty', { error: String(err?.message || err) });
        await fs.rename(file, `${file}.corrupt-${now()}`).catch(() => undefined);
      }
      items = [];
    }
  }

  /** @param {TitleRequest[]} next */
  async function save(next) {
    await saveFile(file, JSON.stringify({ version: FILE_VERSION, items: next }, null, 2));
    items = next;
  }

  /**
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function serialise(task) {
    const result = queue.then(task, task);
    queue = result.catch(() => undefined);
    return result;
  }

  /** @param {TitleRequest} r @param {'movie' | 'tv'} type @param {number} id */
  const same = (r, type, id) => r.id === id && r.media_type === type;

  return {
    /**
     * The owner sees every request; anyone else the ones they asked for.
     * Pending first, then newest.
     * @param {import('./access').User} user
     * @returns {Promise<TitleRequest[]>}
     */
    async list(user) {
      const all = await load();
      const visible = user.role === 'owner' ? all : all.filter((r) => r.askers.some((a) => a.id === user.id));
      return [...visible].sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || b.at - a.at);
    },

    /**
     * Ask for a title. Asking again changes nothing.
     * @param {import('./access').User} user
     * @param {'movie' | 'tv'} type
     * @param {number} id
     * @param {any} body title, poster_path, year and holiday from the page
     * @returns {Promise<{ request: TitleRequest, created: boolean, joined: boolean }>}
     */
    ask(user, type, id, body) {
      return serialise(async () => {
        const current = await load();
        const existing = current.find((r) => same(r, type, id));
        const holiday = holidayById(String(body?.holiday))?.id;
        const mine = existing?.askers.find((a) => a.id === user.id);
        const at = now();
        // Holiday episodes are a new ask, even of a show already asked for or decided on,
        // unless the same ask is still waiting or was made for this year's holiday.
        const before = holiday ? mine?.holidays?.[holiday] : undefined;
        const repeat = !holiday || (before !== undefined && (before > (existing?.decidedAt ?? 0) || holidayYear(holiday, before) === holidayYear(holiday, at)));
        if (existing && mine && repeat) return { request: existing, created: false, joined: false };
        const asker = { id: user.id, name: user.name, at, ...(holiday ? { holidays: { ...mine?.holidays, [holiday]: at } } : {}) };
        if (existing) {
          /** @type {TitleRequest} */
          const updated = { ...existing, askers: [...existing.askers.filter((a) => a !== mine), asker], ...(holiday ? { status: 'pending' } : {}) };
          await save(current.map((r) => (r === existing ? updated : r)));
          return { request: updated, created: false, joined: true };
        }
        const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 200) : '';
        if (!title) throw new AppError(400, 'Missing title');
        if (current.length >= MAX_REQUESTS) throw new AppError(409, 'Too many requests are waiting. Ask the owner to clear some.');
        /** @type {TitleRequest} */
        const request = {
          id,
          media_type: type,
          title,
          poster_path: typeof body.poster_path === 'string' && IMAGE_PATH.test(body.poster_path) ? body.poster_path : '',
          year: typeof body.year === 'string' && /^\d{4}$/.test(body.year) ? body.year : '',
          askers: [asker],
          status: 'pending',
          at: asker.at,
          decidedAt: null,
        };
        await save([...current, request]);
        return { request, created: true, joined: false };
      });
    },

    /**
     * Withdraw: someone takes back their own ask; the owner removes the whole
     * request. A request nobody is asking for any more is dropped.
     * @param {import('./access').User} user
     * @param {'movie' | 'tv'} type
     * @param {number} id
     */
    withdraw(user, type, id) {
      return serialise(async () => {
        const current = await load();
        const existing = current.find((r) => same(r, type, id));
        if (!existing) return { removed: false };
        const askers = user.role === 'owner' ? [] : existing.askers.filter((a) => a.id !== user.id);
        if (askers.length === existing.askers.length) return { removed: false };
        await save(askers.length ? current.map((r) => (r === existing ? { ...r, askers } : r)) : current.filter((r) => r !== existing));
        return { removed: true };
      });
    },

    /**
     * The owner's answer.
     * @param {'movie' | 'tv'} type
     * @param {number} id
     * @param {boolean} approve
     * @returns {Promise<TitleRequest>}
     */
    decide(type, id, approve) {
      return serialise(async () => {
        const current = await load();
        const existing = current.find((r) => same(r, type, id));
        if (!existing) throw new AppError(404, 'Nobody has asked for that title');
        /** @type {TitleRequest} */
        const updated = { ...existing, status: approve ? 'approved' : 'declined', decidedAt: now() };
        await save(current.map((r) => (r === existing ? updated : r)));
        return updated;
      });
    },
  };
}

module.exports = { createRequests };
