'use strict';

/**
 * Episode numbers in release and file names, and "download only the missing
 * episodes" for a season pack.
 */

const path = require('node:path');

const VIDEO = /\.(mkv|mp4|avi|m4v|mov|ts|wmv)$/i;
const FILES_CHECKS = 120;
const FILES_CHECK_MS = 5000;

/**
 * The season and episodes a name holds: "S18E03" -> { season: 18, episodes: [3] },
 * "S01E01-E02" / "S01E01E02" -> [1, 2], "1x03" -> [3], a pack "S18" or "Season 18"
 * -> { season: 18, episodes: [] }, several seasons ("S01-S05") -> null.
 * @param {string} name
 * @returns {{ season: number, episodes: number[] } | null}
 */
function parseEpisodes(name) {
  const m = /\bS(\d{1,2})[ ._-]?E(\d{1,3})((?:[ ._-]?-?[ ._-]?E\d{1,3})*)/i.exec(String(name || ''));
  if (m) {
    const first = Number(m[2]);
    const more = [...(m[3] || '').matchAll(/E(\d{1,3})/gi)].map((x) => Number(x[1]));
    // "E01-E04" is a range; "E01E02" is a list.
    const last = more.length ? more[more.length - 1] : first;
    const ranged = /-/.test(m[3] || '') && last > first && last - first < 30;
    const episodes = ranged ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [first, ...more];
    return { season: Number(m[1]), episodes: [...new Set(episodes)] };
  }
  const text = String(name || '');
  const cross = /(?:^|[ ._-])(\d{1,2})x(\d{2})(?![0-9])/i.exec(text); // "1x03" (not "5.1x264")
  if (cross) return { season: Number(cross[1]), episodes: [Number(cross[2])] };
  // Several seasons ("S01-S05", "S01-05", "Season 1-3") are not a pack of one.
  if (/\bS\d{1,2}\s*(?:[-–]\s*S|-)\d{1,2}\b/i.test(text) || /\bSeasons?[ ._-]?\d{1,2}\s*[-–]\s*\d{1,2}\b/i.test(text)) return null;
  const pack = /\bS(\d{1,2})(?![0-9])(?![ ._-]?E\d)/i.exec(text) || /\bSeason[ ._-]?(\d{1,2})\b/i.exec(text);
  return pack ? { season: Number(pack[1]), episodes: [] } : null;
}

/**
 * Which part of a show a release holds, for its label and for ranking a
 * whole-show search: one episode or a few, one season, several seasons, or
 * the whole show. `seasonCount` is how many seasons have aired (0 = unknown).
 * @param {string} name
 * @param {number} [seasonCount]
 * @returns {{ kind: 'episode' | 'season' | 'seasons' | 'complete' | 'unknown', label: string, from?: number, to?: number }}
 */
function releaseScope(name, seasonCount = 0) {
  const text = String(name || '');
  const range = /\bS(\d{1,2})\s*(?:[-–]\s*S|-|[ ._]to[ ._]S?)\s*(\d{1,2})\b/i.exec(text)
    || /\bSeasons?[ ._-]?(\d{1,2})\s*(?:[-–]|[ ._]to[ ._])\s*(\d{1,2})\b/i.exec(text);
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (to > from) {
      const all = from <= 1 && seasonCount > 0 && to >= seasonCount;
      return { kind: all ? 'complete' : 'seasons', label: all ? 'All seasons' : `S${from}–S${to}`, from, to };
    }
  }
  const eps = parseEpisodes(text);
  if (eps && eps.episodes.length) {
    const list = eps.episodes;
    const e = list.length > 1 ? `E${list[0]}–E${list[list.length - 1]}` : `E${list[0]}`;
    return { kind: 'episode', label: `S${eps.season} ${e}`, from: eps.season, to: eps.season };
  }
  if (eps) {
    // "S01 Complete" is one complete season; a one-season show's pack is the whole show.
    const all = seasonCount === 1 && eps.season === 1;
    return { kind: all ? 'complete' : 'season', label: all ? 'All seasons' : `S${eps.season}`, from: eps.season, to: eps.season };
  }
  if (/\bCOMPLETE\b|\bCOMPLETE[ ._-]?SERIES\b|\bALL[ ._-]?SEASONS\b|\bINTEGRALE\b/i.test(text)) return { kind: 'complete', label: 'All seasons' };
  return { kind: 'unknown', label: '' };
}

/**
 * After a season pack is added for some missing episodes, tell qBittorrent
 * not to download the episodes already in the library (or other seasons).
 * Runs in the background: a magnet's file list only arrives once peers send it.
 * @param {object} deps
 * @param {{ call: (endpoint: string, options?: any) => Promise<any> }} deps.qbt
 * @param {string} deps.hash
 * @param {number} deps.season
 * @param {number[]} deps.want episodes to keep
 * @param {import('./logger').Logger} [deps.logger]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @returns {Promise<number>} how many files were skipped
 */
async function skipUnwantedEpisodes({ qbt, hash, season, want, logger, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const wanted = new Set(want);
  for (let i = 0; i < FILES_CHECKS; i++) {
    const files = await qbt.call(`/api/v2/torrents/files?hash=${hash}`).catch(() => null);
    if (Array.isArray(files) && files.length) {
      const skip = [];
      files.forEach((f, n) => {
        const name = path.basename(String(f.name || '').replace(/\\/g, '/'));
        if (!VIDEO.test(name)) return;
        const parsed = parseEpisodes(name);
        if (!parsed || !parsed.episodes.length) return; // can't tell: keep it
        if (parsed.season !== season || !parsed.episodes.some((e) => wanted.has(e))) skip.push(Number.isInteger(f.index) ? f.index : n);
      });
      if (skip.length && skip.length < files.length) {
        await qbt.call('/api/v2/torrents/filePrio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `hash=${hash}&id=${skip.join('|')}&priority=0`,
        });
        logger?.info('skipping episodes already in the library', { hash, season, skipped: skip.length, of: files.length });
      }
      return skip.length < files.length ? skip.length : 0;
    }
    await sleep(FILES_CHECK_MS);
  }
  return 0;
}

module.exports = { parseEpisodes, releaseScope, skipUnwantedEpisodes };
