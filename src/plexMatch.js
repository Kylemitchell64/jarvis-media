'use strict';

/**
 * Makes sure a finished download is matched to the right title in Plex.
 *
 * Release names often confuse Plex's matcher (a site name in front, odd
 * punctuation), leaving a movie with the raw file name and no artwork until
 * someone uses "Fix Match" in Plex. Jarvis already knows what each download
 * is for: the page sends the TMDB id when you tap Add. After Plex scans the
 * download in, this checks the item's TMDB id and, if it's missing or wrong,
 * does what Fix Match does: search Plex's agent for the title and year, apply
 * the best candidate, refresh the metadata, and confirm the TMDB id now
 * matches (trying the next candidate if not).
 */

const fs = require('node:fs');
const { replaceFile } = require('./replaceFile');

/** Plex needs a moment after a scan to add the item and run its own match. */
const CHECK_DELAYS_MS = [30 * 1000, 90 * 1000, 5 * 60 * 1000];
const VERIFY_DELAY_MS = 8 * 1000;
const MAX_CANDIDATES = 3;
const MAX_REMEMBERED = 500;
const RECENT_ITEMS = 60;

/** @param {string} p */
const normPath = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * @typedef {{ tmdbId: number, type: 'movie' | 'tv', title: string, year: number | null, at: number }} Wanted
 */

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {import('./logger').Logger} [deps.logger]
 * @param {string} [deps.dataFile] where download → title links are kept across restarts
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {(fn: () => void, ms: number) => unknown} [deps.schedule]
 * @param {() => void} [deps.onFixed] called after a match was changed (clears the library cache)
 */
function createPlexMatcher({
  plex, logger, dataFile, now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  schedule = (fn, ms) => setTimeout(fn, ms).unref(),
  onFixed,
}) {
  /** @type {Map<string, Wanted>} */
  const wanted = new Map();
  if (dataFile) {
    try {
      for (const [hash, w] of Object.entries(JSON.parse(fs.readFileSync(dataFile, 'utf8')))) wanted.set(hash, /** @type {Wanted} */ (w));
    } catch { /* first run */ }
  }
  const save = () => {
    if (!dataFile) return;
    try {
      while (wanted.size > MAX_REMEMBERED) wanted.delete(/** @type {string} */ (wanted.keys().next().value));
      replaceFile(dataFile, JSON.stringify(Object.fromEntries(wanted)));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not save which title each download is for', { error: String(err?.message || err) });
    }
  };

  /**
   * Remember which title a download is for (called when it's added).
   * @param {string} hash
   * @param {{ tmdbId: number, type: 'movie' | 'tv', title: string, year?: number | null }} info
   */
  function remember(hash, info) {
    if (!/^[0-9a-f]{40,64}$/.test(hash) || !Number.isInteger(info.tmdbId) || info.tmdbId <= 0) return;
    wanted.set(hash, { tmdbId: info.tmdbId, type: info.type === 'tv' ? 'tv' : 'movie', title: info.title, year: info.year ?? null, at: now() });
    save();
  }

  /** @param {any} item a Plex Metadata entry @returns {number[]} */
  const tmdbIds = (item) => (item?.Guid || [])
    .map((/** @type {any} */ g) => /^tmdb:\/\/(\d+)$/.exec(String(g.id || ''))?.[1])
    .filter(Boolean)
    .map(Number);

  /** @param {string} key */
  async function metadata(key) {
    const mc = await plex.json(`/library/metadata/${encodeURIComponent(key)}?includeGuids=1`);
    return (mc.Metadata || [])[0];
  }

  /**
   * The Plex item (movie or show) whose file is inside the download.
   * @param {string} contentPath @param {'movie' | 'tv'} type
   */
  async function findItem(contentPath, type) {
    const target = normPath(contentPath);
    const inside = (/** @type {string} */ file) => {
      const f = normPath(file);
      return f === target || f.startsWith(`${target}\\`);
    };
    const sections = (await plex.json('/library/sections')).Directory || [];
    for (const s of sections) {
      if ((type === 'movie') !== (s.type === 'movie')) continue;
      const plexType = type === 'movie' ? 1 : 4; // movies, or episodes (then their show)
      const mc = await plex.json(`/library/sections/${encodeURIComponent(s.key)}/all?type=${plexType}&sort=addedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=${RECENT_ITEMS}`);
      for (const item of mc.Metadata || []) {
        const files = (item.Media || []).flatMap((/** @type {any} */ m) => (m.Part || []).map((/** @type {any} */ p) => String(p.file || '')));
        if (!files.some(inside)) continue;
        const key = String(type === 'movie' ? item.ratingKey : item.grandparentRatingKey);
        return { key, agent: String(s.agent || ''), section: String(s.key) };
      }
    }
    return null;
  }

  /**
   * Fix Match, the way Plex's own dialog does it.
   * @param {string} key @param {string} agent @param {Wanted} w
   * @returns {Promise<boolean>}
   */
  async function fixMatch(key, agent, w) {
    const query = new URLSearchParams({ manual: '1', title: w.title, agent, language: 'en-US' });
    if (w.year) query.set('year', String(w.year));
    const mc = await plex.json(`/library/metadata/${encodeURIComponent(key)}/matches?${query}`);
    const candidates = (mc.SearchResult || [])
      .filter((/** @type {any} */ r) => r.guid && (!w.year || !r.year || Math.abs(Number(r.year) - w.year) <= 1))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => (Number(b.score) || 0) - (Number(a.score) || 0))
      .slice(0, MAX_CANDIDATES);
    /** @param {any} c */
    const apply = async (c) => {
      const params = new URLSearchParams({ guid: String(c.guid), name: String(c.name || w.title) });
      if (c.year) params.set('year', String(c.year));
      const matched = await plex.raw(`/library/metadata/${encodeURIComponent(key)}/match?${params}`, { method: 'PUT', retries: 0 });
      await matched.arrayBuffer().catch(() => undefined);
      if (!matched.ok) return false;
      const refreshed = await plex.raw(`/library/metadata/${encodeURIComponent(key)}/refresh`, { method: 'PUT', retries: 0 });
      await refreshed.arrayBuffer().catch(() => undefined);
      return true;
    };
    for (const c of candidates) {
      if (!(await apply(c))) continue;
      await sleep(VERIFY_DELAY_MS);
      if (tmdbIds(await metadata(key)).includes(w.tmdbId)) {
        logger?.info('fixed the Plex match for a download', { title: w.title, year: w.year, plexKey: key });
        onFixed?.();
        return true;
      }
    }
    // None confirmed: leave Plex's best guess (the first candidate) in place, not the last one tried.
    if (candidates.length > 1) await apply(candidates[0]).catch(() => false);
    if (candidates.length) onFixed?.();
    logger?.warn("couldn't match a download to the right title in Plex; use Fix Match in Plex", { title: w.title, year: w.year, plexKey: key });
    return false;
  }

  /**
   * Check one download once Plex has scanned it. Retries a few times while
   * the item isn't in Plex yet.
   * @param {{ hash: string, content_path?: string, added_on?: number }} torrent
   * @param {number} [attempt]
   */
  function afterScan(torrent, attempt = 0) {
    const w = wanted.get(torrent.hash);
    const contentPath = String(torrent.content_path || '');
    if (!w || !contentPath || attempt >= CHECK_DELAYS_MS.length) return;
    schedule(() => {
      // Added again, it is as old as its first time: its own files do not count as there before it.
      const at = Math.min(w.at, (Number(torrent.added_on) || Infinity) * 1000);
      check(torrent.hash, contentPath, { ...w, at })
        .then((done) => { if (!done) afterScan(torrent, attempt + 1); })
        .catch((/** @type {any} */ err) => {
          logger?.warn('could not check the Plex match for a download', { title: w.title, error: String(err?.message || err) });
          afterScan(torrent, attempt + 1);
        });
    }, CHECK_DELAYS_MS[attempt]);
  }

  /**
   * Whether the item has something older than the download. Matching it anew
   * would then rename a title the household already has, watched marks included.
   * @param {string} key @param {Wanted} w
   */
  async function wasThereBefore(key, w) {
    const items = w.type === 'tv' ? (await plex.json(`/library/metadata/${encodeURIComponent(key)}/allLeaves`)).Metadata || [] : [await metadata(key)];
    return items.some((/** @type {any} */ i) => Number(i?.addedAt) > 0 && Number(i.addedAt) * 1000 < w.at);
  }

  /**
   * @param {string} hash @param {string} contentPath @param {Wanted} w
   * @returns {Promise<boolean>} true when finished with this download
   */
  async function check(hash, contentPath, w) {
    const found = await findItem(contentPath, w.type);
    if (!found) return false; // not in Plex yet
    if (!tmdbIds(await metadata(found.key)).includes(w.tmdbId)) {
      if (await wasThereBefore(found.key, w)) {
        logger?.warn('a download landed in a title that was in Plex before it, so its match was left alone; use Split Apart or Fix Match in Plex', { title: w.title, plexKey: found.key });
      } else await fixMatch(found.key, found.agent, w);
    }
    wanted.delete(hash);
    save();
    return true;
  }

  return { remember, afterScan, check };
}

module.exports = { createPlexMatcher };
