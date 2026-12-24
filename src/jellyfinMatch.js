'use strict';

/**
 * Keeps Jellyfin's idea of each title the same as Plex's. Downloads keep their
 * release names ("Film 2011 1080p BluRay x265-GROUP"), which Jellyfin often
 * cannot identify, or identifies as the wrong title. Plex has the right one,
 * because Jarvis fixes its matches with the TMDB id saved at Add (plexMatch.js).
 * Both servers read the same files, so a title is paired by its files: when
 * Jellyfin's TMDB id differs from Plex's, Jellyfin is told to identify it as
 * Plex's. A pairing is tried once per run of the server, and once more when
 * Jellyfin gave no answer and the next check still finds the wrong id.
 */

const FIRST_RUN_DELAY_MS = 60 * 1000;
const RUN_INTERVAL_MS = 10 * 60 * 1000;
// Jellyfin needs a moment to pick up a new folder before it can be matched.
const AFTER_SCAN_DELAY_MS = 90 * 1000;

/** @param {string} p */
const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * Plex's TMDB id for a Jellyfin title, found through the files both servers read.
 * @param {{ type: 'movie' | 'tv', path: string }} title
 * @param {{ type: 'movie' | 'tv', tmdbId: number, files: string[] }[]} plexTitles
 */
function plexIdFor(title, plexTitles) {
  const path = norm(title.path);
  if (!path) return 0;
  for (const p of plexTitles) {
    if (p.type !== title.type || !p.tmdbId) continue;
    const files = p.files.map(norm);
    // A Jellyfin movie's path is its file (or, for a disc folder, the folder);
    // a show's path is its folder.
    if (files.some((f) => f === path || f.startsWith(`${path}\\`))) return p.tmdbId;
  }
  return 0;
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./jellyfin').createJellyfin>} deps.jellyfin
 * @param {() => Promise<import('./library').Library>} deps.getLibrary Plex's library
 * @param {import('./logger').Logger} [deps.logger]
 */
function createJellyfinMatcher({ jellyfin, getLibrary, logger }) {
  /** Pairings already tried: "<jellyfin id>:<tmdb id>". */
  const tried = new Set();
  /** Those that failed once. A slow Jellyfin may still have done it, so the next check looks before it is called a failure. */
  const unsure = new Set();
  /** @type {Promise<number> | null} */
  let running = null;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  async function plexTitles() {
    const lib = await getLibrary();
    /** @type {{ type: 'movie' | 'tv', tmdbId: number, files: string[] }[]} */
    const list = [];
    for (const m of lib.movies) list.push({ type: 'movie', tmdbId: m.tmdbId || 0, files: lib.index.get(m.key)?.files || [] });
    for (const s of lib.shows) list.push({ type: 'tv', tmdbId: s.tmdbId || 0, files: lib.index.get(s.key)?.files || [] });
    return list;
  }

  /** @returns {Promise<number>} how many titles Jellyfin was asked to identify */
  async function run() {
    if (!jellyfin.configured) return 0;
    const [titles, plex] = await Promise.all([jellyfin.listTitles(), plexTitles()]);
    let fixed = 0;
    for (const title of titles) {
      const want = plexIdFor(title, plex);
      const key = `${title.id}:${want}`;
      if (want && title.tmdbId === String(want) && unsure.delete(key)) {
        logger?.info('Jellyfin title identified as Plex has it, after a slow answer', { path: title.path, tmdbId: want });
      }
      if (!want || title.tmdbId === String(want)) continue;
      if (tried.has(key)) continue;
      tried.add(key);
      try {
        await jellyfin.identify(title.id, want);
        fixed += 1;
        unsure.delete(key);
        logger?.info('Jellyfin title identified as Plex has it', { path: title.path, was: title.tmdbId || 'none', tmdbId: want });
      } catch (/** @type {any} */ err) {
        const detail = { path: title.path, error: String(err?.message || err) };
        if (unsure.delete(key)) {
          logger?.warn('Jellyfin would not identify a title', detail);
        } else {
          unsure.add(key);
          tried.delete(key);
          logger?.info('No answer yet from Jellyfin about a title; the next check looks again', detail);
        }
      }
    }
    return fixed;
  }

  function check() {
    running ??= run().finally(() => { running = null; });
    return running;
  }

  const quiet = () => check().catch((/** @type {any} */ err) => logger?.warn('Jellyfin match check failed', { error: String(err?.message || err) }));

  return {
    check,
    /** After a folder is scanned: give Jellyfin time to add it first. */
    afterScan() {
      if (!jellyfin.configured) return;
      const t = setTimeout(quiet, AFTER_SCAN_DELAY_MS);
      t.unref();
      timers.push(t);
    },
    start() {
      if (!jellyfin.configured) return;
      timers.push(setTimeout(quiet, FIRST_RUN_DELAY_MS), setInterval(quiet, RUN_INTERVAL_MS));
      for (const t of timers) t.unref();
    },
    stop() {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
    },
  };
}

module.exports = { createJellyfinMatcher, plexIdFor };
