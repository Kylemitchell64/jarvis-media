'use strict';

/**
 * What people said about holiday episodes, in data/holidays.json so that it
 * holds on every device: which questions each person has been asked, each
 * person's setting, and the episodes added or removed by hand.
 */

const fs = require('node:fs/promises');
const { readPatiently, saveFile } = require('./replaceFile');

/** Questions kept per person: both of every holiday for a few years. */
const MAX_ASKED = 100;

/**
 * @typedef {{ season: number, episode: number, name: string, air_date: string, still_path: string }} HandEpisode
 * @typedef {{ add?: Record<string, HandEpisode>, remove?: Record<string, HandEpisode> }} Corrections by "season.episode"
 * @typedef {{ off: boolean, offHolidays: string[] }} Setting
 * @typedef {{ asked: Record<string, string[]>, settings: Record<string, Setting>, corrections: Record<string, Record<string, Corrections>> }} Saved
 */

/** @param {{ file: string, now?: () => number, logger?: import('./logger').Logger }} options */
function createHolidayStore({ file, now = Date.now, logger }) {
  /** @type {Promise<Saved> | undefined} */
  let reading;
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  /** @returns {Promise<Saved>} */
  async function read() {
    const empty = { asked: {}, settings: {}, corrections: {} };
    try {
      return { ...empty, ...JSON.parse(await readPatiently(file)) };
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') {
        logger?.warn('holiday file unreadable, starting empty', { error: String(err?.message || err) });
        await fs.rename(file, `${file}.corrupt-${now()}`).catch(() => undefined);
      }
      return empty;
    }
  }
  const load = () => (reading ??= read());

  /**
   * One change at a time, saved before the next.
   * @template T
   * @param {(next: Saved) => T} change
   * @returns {Promise<T>}
   */
  function update(change) {
    const result = queue.then(async () => {
      const next = structuredClone(await load());
      const answer = change(next);
      await saveFile(file, JSON.stringify(next, null, 2));
      reading = Promise.resolve(next);
      return answer;
    });
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    idle: () => queue.then(() => undefined),

    /** @param {string} person @returns {Promise<Setting>} */
    async setting(person) {
      return (await load()).settings[person] ?? { off: false, offHolidays: [] };
    },
    /** @param {string} person @param {Setting} setting */
    setSetting: (person, setting) => update((saved) => (saved.settings[person] = setting)),

    /** @param {string} person @param {string} question */
    async wasAsked(person, question) {
      return Boolean((await load()).asked[person]?.includes(question));
    },
    /**
     * Whoever asks first gets the question: true once, then never again.
     * @param {string} person @param {string} question "christmas:2026:before"
     */
    claim: (person, question) => update((saved) => {
      const asked = saved.asked[person] ?? [];
      if (asked.includes(question)) return false;
      saved.asked[person] = [...asked, question].slice(-MAX_ASKED);
      return true;
    }),

    /** @param {string} holiday @returns {Promise<Record<string, Corrections>>} by TMDB id */
    async corrections(holiday) {
      return (await load()).corrections[holiday] ?? {};
    },
    /**
     * Say by hand that an episode is, or is not, about a holiday.
     * @param {string} holiday @param {number} tmdbId @param {HandEpisode} episode @param {boolean} is
     */
    correct: (holiday, tmdbId, episode, is) => update((saved) => {
      const shows = (saved.corrections[holiday] ??= {});
      const show = (shows[tmdbId] ??= {});
      const key = `${episode.season}.${episode.episode}`;
      delete show[is ? 'remove' : 'add']?.[key];
      (show[is ? 'add' : 'remove'] ??= {})[key] = episode;
    }),
  };
}

module.exports = { createHolidayStore };
