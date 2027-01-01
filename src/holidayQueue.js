'use strict';

/**
 * Adding holiday episodes of several shows. First the downloads are found, so
 * that their size can be shown; they are added only when asked for again. One
 * search or add runs at a time, however many are waiting.
 */

const crypto = require('node:crypto');
const { AppError } = require('./errors');

/** Plans kept for the page to read. */
const MAX_PLANS = 10;

/**
 * @typedef {{ tmdbId: number, title: string, year: number | null, country: string, season: number, episodes: number[], aired: number }} Wanted
 * @typedef {{ id: string, state: 'searching' | 'ready' | 'adding' | 'done', done: number, total: number, episodes: number,
 *   found: number, bytes: number, message: string, ids: string[], added: string[], cancelled?: boolean, picks: { wanted: Wanted, result: any, bytes: number }[] }} Plan
 */

/** @param {Wanted} w */
const label = (w) => `${w.title} S${w.season}`;

/** The wanted episodes a release holds, as the page names them. @param {any} result @param {Wanted} wanted */
const idsOf = (result, wanted) => (result.eps.episodes.length ? wanted.episodes.filter((e) => result.eps.episodes.includes(e)) : wanted.episodes)
  .map((e) => `${wanted.tmdbId}.${wanted.season}.${e}`);

/**
 * How much of a release will be downloaded: of a season pack, only the wanted
 * episodes' share (their other files are switched off).
 * @param {any} result @param {Wanted} wanted
 */
function shareOf(result, wanted) {
  const size = Number(result.fileSize) || 0;
  if (result.eps?.episodes.length || !wanted.aired) return size;
  return Math.round(size * Math.min(1, wanted.episodes.length / wanted.aired));
}

/**
 * @param {object} deps
 * @param {(title: string, show: { year?: number, country?: string }, season: number, missing: number[]) => Promise<any[]>} deps.bestForSeason
 * @param {(input: any, options?: { sizeBytes?: number }) => Promise<unknown>} deps.addTorrent
 * @param {{ send: (message: string) => Promise<boolean> }} deps.notifier
 * @param {import('./logger').Logger} [deps.logger]
 */
function createHolidayQueue({ bestForSeason, addTorrent, notifier, logger }) {
  /** @type {Map<string, Plan>} */
  const plans = new Map();
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  /** @param {() => Promise<void>} task */
  const later = (task) => {
    queue = queue.then(task).catch((/** @type {any} */ err) => logger?.warn('holiday episodes: stopped', { error: String(err?.message || err) }));
  };

  /** @param {Plan} plan @param {Wanted[]} wanted */
  async function search(plan, wanted) {
    const notFound = [];
    for (const w of wanted) {
      if (plan.cancelled) return;
      const show = { year: w.year ?? undefined, country: w.country || undefined };
      const results = await bestForSeason(w.title, show, w.season, w.episodes).catch((/** @type {any} */ err) => {
        logger?.warn('holiday episodes: a search failed', { title: w.title, season: w.season, error: String(err?.message || err) });
        return [];
      });
      const covered = new Set(results.flatMap((r) => (r.eps.episodes.length ? r.eps.episodes : w.episodes)));
      const count = w.episodes.filter((e) => covered.has(e)).length;
      plan.found += count;
      if (count < w.episodes.length) notFound.push(label(w));
      for (const result of results) {
        const bytes = shareOf(result, w);
        plan.picks.push({ wanted: w, result, bytes });
        plan.ids.push(...idsOf(result, w));
        plan.bytes += bytes;
      }
      plan.done += 1;
    }
    plan.message = notFound.length ? `Nothing found for some episodes of ${notFound.join(', ')}.` : '';
    plan.state = 'ready';
  }

  /** @param {Plan} plan @param {unknown} computer */
  async function add(plan, computer) {
    let added = 0;
    let problem = '';
    for (const { wanted, result, bytes } of plan.picks) {
      try {
        await addTorrent({
          computer, url: result.fileUrl, title: wanted.title, engine: result.engineName, tmdbId: wanted.tmdbId, mediaType: 'tv',
          year: wanted.year, releaseName: result.fileName, season: wanted.season, wantEpisodes: wanted.episodes,
        }, { sizeBytes: bytes });
        added += 1;
        plan.added.push(...idsOf(result, wanted));
      } catch (/** @type {any} */ err) { // one site that does not answer must not cost the other episodes
        logger?.warn('holiday episodes: a download could not be added', { title: wanted.title, release: result.fileName, error: String(err?.message || err) });
        problem = err instanceof AppError ? err.message : 'Some could not be added.';
      }
      plan.done += 1;
    }
    plan.message = `Added ${added} download${added === 1 ? '' : 's'}.${problem ? ` ${problem}` : ''}`;
    plan.state = 'done';
    if (added) notifier.send(`Holiday episodes: ${added} download${added === 1 ? '' : 's'} added.`).catch(() => false);
  }

  /** @param {string} id */
  function find(id) {
    const plan = plans.get(id);
    if (!plan) throw new AppError(404, 'That list is gone. Choose the episodes again.');
    return plan;
  }

  /** What the page is told; the links stay on the server. @param {Plan} plan */
  const shown = ({ picks, cancelled: _cancelled, ...plan }) => ({ ...plan, downloads: picks.length });

  return {
    /** @param {Wanted[]} wanted */
    plan(wanted) {
      /** @type {Plan} */
      const plan = {
        id: crypto.randomBytes(8).toString('hex'), state: 'searching', done: 0, total: wanted.length,
        episodes: wanted.reduce((n, w) => n + w.episodes.length, 0), found: 0, bytes: 0, message: '', ids: [], added: [], picks: [],
      };
      plans.set(plan.id, plan);
      while (plans.size > MAX_PLANS) plans.delete(/** @type {string} */ (plans.keys().next().value));
      later(() => search(plan, wanted));
      return shown(plan);
    },
    /** @param {string} id */
    status: (id) => shown(find(id)),
    /** @param {string} id @param {unknown} computer */
    add(id, computer) {
      const plan = find(id);
      if (plan.state !== 'ready' || !plan.picks.length) throw new AppError(409, 'There is nothing ready to add.');
      Object.assign(plan, { state: 'adding', done: 0, total: plan.picks.length });
      later(() => add(plan, computer));
      return shown(plan);
    },
    /** Stop searching for a list nobody is waiting for. @param {string} id */
    cancel(id) {
      const plan = plans.get(id);
      if (plan && plan.state !== 'adding') {
        plan.cancelled = true;
        plans.delete(id);
      }
    },
    idle: () => queue,
  };
}

module.exports = { createHolidayQueue };
