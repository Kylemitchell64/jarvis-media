'use strict';

const { TTL } = require('./tmdb');
const { loadHomeRows } = require('./home');

/** Soon after start, once the server is listening and the stack is coming up. */
const FIRST_WARM_DELAY_MS = 5 * 1000;
/** A little inside the lists' TTL, so a visitor never finds them expired. */
const WARM_INTERVAL_MS = TTL.lists - 3 * 60 * 1000;
/** The hero skips movies already in Plex, so warm a few candidate backdrops. */
const HERO_CANDIDATES = 5;
/** Plex resizes posters on the same PC that streams; two at a time leaves it room. */
const IMAGE_CONCURRENCY = 2;

/**
 * Keeps the home screen warm: the TMDB rows are refreshed before they expire,
 * and their posters are resized and on disk before anyone asks. Without it the
 * first visit after a restart, or after a quiet quarter of an hour, waits for
 * nineteen TMDB calls and a few hundred poster conversions.
 *
 * @param {object} deps
 * @param {{ configured: boolean, get: (endpoint: string, params?: Record<string, string>, options?: { refresh?: boolean }) => Promise<any>, peek: (endpoint: string) => { value: any, fresh: boolean } | undefined }} deps.tmdb
 * @param {{ get: (preset: string, file: string, webp: boolean) => Promise<unknown> }} deps.images
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 */
function createWarmup({ tmdb, images, logger, now = Date.now }) {
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  let running = false;

  /**
   * @param {{ refresh?: boolean }} [options]
   * @returns {Promise<{ rows: number, images: number, failed: number } | null>} null when skipped
   */
  async function warm({ refresh = false } = {}) {
    if (!tmdb.configured || running) return null;
    running = true;
    const started = now();
    try {
      const rows = await loadHomeRows(tmdb, { refresh, wait: true });
      /** @type {Array<[string, string]>} preset and file */
      const wanted = [];
      const seen = new Set();
      const add = (/** @type {string} */ preset, /** @type {string | undefined} */ file) => {
        if (!file || seen.has(preset + file)) return;
        seen.add(preset + file);
        wanted.push([preset, file.replace(/^\//, '')]);
      };
      // The hero is the first trending movie with a backdrop that is not already owned.
      const trending = rows.find((r) => r.key === 'trendingMovies')?.items || [];
      for (const item of trending.filter((i) => i.backdrop_path).slice(0, HERO_CANDIDATES)) add('backdrop', item.backdrop_path);
      for (const row of rows) for (const item of row.items) add('poster', item.poster_path);

      let failed = 0;
      let next = 0;
      const worker = async () => {
        while (next < wanted.length) {
          const [preset, file] = wanted[next++];
          try {
            await images.get(preset, file, true);
          } catch {
            failed++;
          }
        }
      };
      await Promise.all(Array.from({ length: IMAGE_CONCURRENCY }, worker));
      const result = { rows: rows.filter((r) => r.items.length).length, images: wanted.length, failed };
      logger.info('home warmed', { ...result, ms: now() - started });
      return result;
    } catch (err) {
      logger.warn('home warm failed', { error: String(err instanceof Error ? err.message : err) });
      return null;
    } finally {
      running = false;
    }
  }

  return {
    warm,
    start() {
      const first = setTimeout(() => void warm(), FIRST_WARM_DELAY_MS);
      const every = setInterval(() => void warm({ refresh: true }), WARM_INTERVAL_MS);
      first.unref?.();
      every.unref?.();
      timers.push(first, every);
    },
    stop() {
      for (const t of timers) clearTimeout(t);
    },
  };
}

module.exports = { createWarmup, WARM_INTERVAL_MS };
