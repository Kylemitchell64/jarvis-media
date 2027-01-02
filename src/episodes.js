'use strict';

/**
 * Episode numbers in release and file names, and "download only the missing
 * episodes" for a season pack.
 */

const { readFileSync } = require('node:fs');
const path = require('node:path');
const { replaceFile, setAside } = require('./replaceFile');

const VIDEO = /\.(mkv|mp4|avi|m4v|mov|ts|wmv)$/i;
/** A torrent that was just added may not be in the list yet. */
const GONE_MS = 60 * 1000;
/** Magnets without a file list are removed long before this (seedCleanup.js). */
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** How anime groups name one episode: "S2 - 05", with spaces around the dash. "S01-05" and "S01 - S05" are seasons. */
const DASHED_EPISODE = /\bS(\d{1,2})\s+-\s+(\d{2,3})(?![0-9a-z])/i;
/** What a package says behind its numbers: "S01 - 09 Complete" is nine seasons. */
const PACKAGE = /\b(?:complete|seasons|pack|integrale)\b/i;

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];
const CARDINALS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const ORDINAL = `(?:\\d{1,2}(?:st|nd|rd|th)|${ORDINALS.join('|')})`;
const CARDINAL = `(?:\\d{1,2}|${CARDINALS.join('|')})`;
const JOIN = '[ ._]*(?:[-–&+,]|to|through|and)[ ._]*';
/** "1st to 5th Season", "Seasons One to Five". */
const WORD_RANGE = new RegExp(`\\b${ORDINAL}(?:[ ._]+season)?${JOIN}${ORDINAL}[ ._]+seasons?\\b|\\bseasons?[ ._]+${CARDINAL}${JOIN}${CARDINAL}\\b`, 'i');
/** "1st Season" or "Season One". Not "2nd Season - 05", which is one episode. */
const WORD_SEASON = new RegExp(`\\b(?:(${ORDINAL})[ ._]+season|season[ ._]+(${CARDINALS.join('|')}))\\b(?!\\s+-\\s+\\d{1,3}(?![0-9a-z]))`, 'gi');

/**
 * The one season a name says in words, or null.
 * @param {string} text
 */
function wordSeason(text) {
  if (WORD_RANGE.test(text)) return null;
  const named = new Set([...text.matchAll(WORD_SEASON)].map(([, ordinal, cardinal]) => {
    if (cardinal) return CARDINALS.indexOf(cardinal.toLowerCase()) + 1;
    return parseInt(ordinal, 10) || ORDINALS.indexOf(ordinal.toLowerCase()) + 1;
  }));
  return named.size === 1 ? [...named][0] : null;
}

/** @param {string} text */
function dashedEpisode(text) {
  const m = DASHED_EPISODE.exec(text);
  const several = m && m[2].length === 2 && Number(m[2]) > Number(m[1]) && PACKAGE.test(text.slice(m.index + m[0].length));
  return several ? null : m;
}

/**
 * Whether a name says it holds several seasons: "S01-S05", "S01-05", "Season 1-3",
 * "S01 to S05", "S01 S02 S03", "S01 - 09 Complete".
 * @param {string} text
 */
function manySeasons(text) {
  return (DASHED_EPISODE.test(text) && !dashedEpisode(text))
    || /\bS\d{1,2}\s*(?:[-–]\s*S|-)\d{1,2}\b/i.test(text)
    || /\bSeasons?[ ._-]?\d{1,2}\s*[-–]\s*\d{1,2}\b/i.test(text)
    || /\bS(?:easons?)?[ ._-]?\d{1,2}[ ._]+(?:to|through)[ ._]+(?:S(?:eason)?[ ._-]?)?\d{1,2}\b/i.test(text)
    || new Set([...text.matchAll(/\bS(\d{1,2})(?!\d)/gi)].map((m) => Number(m[1]))).size > 1;
}

/**
 * "Show_S04E05_Title" as "Show S04E05 Title": to a regular expression "_" is a
 * letter, so \b finds no word start after it.
 * @param {string} name
 */
const spaced = (name) => String(name || '').replace(/_/g, ' ');

/**
 * The season and episodes a name holds: "S18E03" -> { season: 18, episodes: [3] },
 * "S01E01-E02" / "S01E01-02" / "S01E01E02" -> [1, 2], "1x03" -> [3], a pack "S18" or "Season 18"
 * -> { season: 18, episodes: [] }, several seasons ("S01-S05") -> null.
 * @param {string} name
 * @returns {{ season: number, episodes: number[] } | null}
 */
function parseEpisodes(name) {
  const m = /\bS(\d{1,2})[ ._-]?E(\d{1,3})((?:[ ._-]?-?[ ._-]?E\d{1,3})*)/i.exec(spaced(name));
  if (m) {
    const first = Number(m[2]);
    const more = [...(m[3] || '').matchAll(/E(\d{1,3})/gi)].map((x) => Number(x[1]));
    // "E01-02", but not "E01-1080p" or "E01-24fps".
    const bare = more.length ? null : /^-(\d{2,3})(?![0-9a-z])/i.exec(String(name).slice(m.index + m[0].length));
    // "E01-E04" is a range; "E01E02" is a list.
    const last = bare ? Number(bare[1]) : more.length ? more[more.length - 1] : first;
    const ranged = (bare || /-/.test(m[3] || '')) && last > first && last - first < 30;
    const episodes = ranged ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [first, ...more];
    return { season: Number(m[1]), episodes: [...new Set(episodes)] };
  }
  const text = spaced(name);
  const cross = /(?:^|[ ._-])(\d{1,2})x(\d{2})(?![0-9])/i.exec(text); // "1x03" (not "5.1x264")
  if (cross) return { season: Number(cross[1]), episodes: [Number(cross[2])] };
  const dashed = dashedEpisode(text);
  if (dashed) return { season: Number(dashed[1]), episodes: [Number(dashed[2])] };
  if (manySeasons(text)) return null; // not a pack of one
  const pack = /\bS(\d{1,2})(?![0-9])(?![ ._-]?E\d)/i.exec(text) || /\bSeason[ ._-]?(\d{1,2})\b/i.exec(text);
  const season = pack ? Number(pack[1]) : wordSeason(text);
  return season === null ? null : { season, episodes: [] };
}

/** @param {string} name The season or episode a name carries, as a comparable mark; '' for none. */
const seasonMark = (name) => {
  const found = parseEpisodes(name);
  if (found) return JSON.stringify(found);
  return manySeasons(spaced(name)) ? 'seasons' : '';
};

/**
 * Whether a release found for a film is really part of a series. A film whose
 * own title reads that way ("Season 2") keeps the releases that say just that.
 * @param {string} name
 * @param {string} filmTitle
 */
function isSeriesRelease(name, filmTitle) {
  const mark = seasonMark(name);
  return Boolean(mark) && mark !== seasonMark(filmTitle);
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
  const text = spaced(name);
  const range = dashedEpisode(text) ? null : /\bS(\d{1,2})\s*(?:[-–]\s*S|-|[ ._]to[ ._]S?)\s*(\d{1,2})\b/i.exec(text)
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
  if (!eps && manySeasons(text)) {
    // "S01 S02 S03", "Season 1 through 3"
    const named = [...text.matchAll(/\b(?:S|Seasons?[ ._-]?|to[ ._]+S?|through[ ._]+S?)(\d{1,2})(?!\d)/gi)].map((m) => Number(m[1]));
    const from = Math.min(...named);
    const to = Math.max(...named);
    const all = from <= 1 && seasonCount > 0 && new Set(named).size >= (/\b(?:to|through)\b/i.test(text) ? 2 : seasonCount) && to >= seasonCount;
    return { kind: all ? 'complete' : 'seasons', label: all ? 'All seasons' : `S${from}–S${to}`, from, to };
  }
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
  const series = /\bCOMPLETE[ ._-]?SERIES\b|\bALL[ ._-]?SEASONS\b|\bINTEGRALE\b/i.test(text);
  if (series || (/\bCOMPLETE\b/i.test(text) && !WORD_RANGE.test(text))) return { kind: 'complete', label: 'All seasons' };
  return { kind: 'unknown', label: '' };
}

/**
 * After a season pack is added for some missing episodes, tell qBittorrent not
 * to download the episodes already in the library (or other seasons). A magnet's
 * file list only arrives once peers send it, which can take most of an hour, so
 * what is still to be done is kept in a file and outlives a restart.
 * @param {object} deps
 * @param {{ call: (endpoint: string, options?: any) => Promise<any> }} deps.qbt
 * @param {string} [deps.file]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 */
function createEpisodeSkips({ qbt, file, logger, now = Date.now }) {
  /** Torrent hash -> the episodes to keep, by season. `held`: added stopped, to be started once the rest is off. @type {Map<string, { at: number, want: Record<string, number[]>, held?: boolean }>} */
  const jobs = new Map();
  /** @type {Promise<void> | null} */
  let running = null;
  if (file) {
    try {
      for (const [hash, job] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) if (job?.want && Number.isFinite(job.at)) jobs.set(hash, job);
    } catch (/** @type {any} */ err) {
      setAside(file, err, now(), logger);
    }
  }
  const save = () => {
    if (!file) return;
    try {
      replaceFile(file, JSON.stringify(Object.fromEntries(jobs)));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not write down which episodes to skip', { error: String(err?.message || err) });
    }
  };
  const post = (/** @type {string} */ endpoint, /** @type {string} */ body) =>
    qbt.call(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });

  /**
   * The video files whose name says which episode they are.
   * @param {any[]} files @param {Record<string, number[]>} want
   */
  const sorted = (files, want) => files.flatMap((f, n) => {
    const name = path.basename(String(f.name || '').replace(/\\/g, '/'));
    const parsed = VIDEO.test(name) ? parseEpisodes(name) : null;
    if (!parsed || !parsed.episodes.length) return []; // can't tell: keep it
    return [{ id: Number.isInteger(f.index) ? f.index : n, size: Number(f.size) || 0, off: f.priority === 0, wanted: parsed.episodes.some((e) => want[parsed.season]?.includes(e)) }];
  });

  /** Since when qBittorrent has said it does not have a torrent. @type {Map<string, number>} */
  const missingSince = new Map();
  /** @param {string} hash */
  function drop(hash) {
    jobs.delete(hash);
    missingSince.delete(hash);
    save();
  }

  /** Whether it was removed. A qBittorrent that is starting knows none of its torrents yet. @param {string} hash */
  async function isGone(hash) {
    const list = await qbt.call('/api/v2/torrents/info').catch(() => null);
    if (!Array.isArray(list) || !list.length || list.some((t) => t?.hash === hash)) {
      missingSince.delete(hash);
      return false;
    }
    if (!missingSince.has(hash)) missingSince.set(hash, now());
    return now() - Number(missingSince.get(hash)) >= GONE_MS;
  }

  /** @param {string} hash @param {number[]} ids @param {0 | 1} priority */
  async function setPriority(hash, ids, priority) {
    if (!ids.length) return;
    const answer = await post('/api/v2/torrents/filePrio', `hash=${hash}&id=${ids.join('|')}&priority=${priority}`);
    if (typeof answer === 'string' && /forbidden|conflict|not found|fail/i.test(answer)) throw new Error(`qBittorrent did not take it: ${answer.slice(0, 100)}`);
  }

  /** Older versions call it resume. @param {string} hash */
  async function start(hash) {
    let answer = await post('/api/v2/torrents/start', `hashes=${hash}`);
    if (answer === 'Not Found') answer = await post('/api/v2/torrents/resume', `hashes=${hash}`);
    if (typeof answer === 'string' && /forbidden|not found|fail/i.test(answer)) throw new Error(`qBittorrent did not start it: ${answer.slice(0, 100)}`);
  }

  async function round() {
    for (const [hash, job] of jobs) {
      const files = await qbt.call(`/api/v2/torrents/files?hash=${hash}`).catch(() => null);
      if (!Array.isArray(files) || !files.length) {
        if (now() - job.at > GIVE_UP_MS || (files === 'Not Found' && await isGone(hash))) drop(hash);
        continue;
      }
      const wanted = JSON.stringify(job.want);
      const known = sorted(files, job.want);
      const skip = known.filter((f) => !f.wanted);
      try {
        await setPriority(hash, known.filter((f) => f.wanted && f.off).map((f) => f.id), 1);
        if (skip.length < files.length) await setPriority(hash, skip.filter((f) => !f.off).map((f) => f.id), 0);
        if (job.held && JSON.stringify(job.want) === wanted) await start(hash);
      } catch {
        continue; // qBittorrent is away or not ready: the next round does it
      }
      if (JSON.stringify(job.want) !== wanted) continue; // more was asked for meanwhile
      if (skip.length) logger?.info('skipping episodes already in the library', { hash, skipped: skip.length, of: files.length });
      drop(hash);
    }
  }
  function check() {
    if (!jobs.size) return Promise.resolve();
    running ??= round().finally(() => { running = null; });
    return running;
  }

  return {
    check,
    /** @param {string} hash @param {number} season @param {number[]} want episodes to keep @param {boolean} [held] it was added stopped: start it after */
    add(hash, season, want, held = false) {
      jobs.set(hash, { at: now(), want: { [season]: want }, ...(held ? { held } : {}) });
      save();
      return check();
    },
    /**
     * More episodes of a pack that is in qBittorrent already: take them off the
     * list of skipped ones.
     * @param {string} hash @param {number} season @param {number[]} want
     * @param {(bytes: number) => Promise<void>} [assertRoom] throws when the drive has no room for them
     * @returns {Promise<boolean>} whether files that were off are downloaded now
     */
    async include(hash, season, want, assertRoom) {
      const job = jobs.get(hash);
      if (job) {
        job.want[season] = [...new Set([...(job.want[season] || []), ...want])];
        save();
        return false;
      }
      const files = await qbt.call(`/api/v2/torrents/files?hash=${hash}`);
      const back = sorted(Array.isArray(files) ? files : [], { [season]: want }).filter((f) => f.wanted && f.off);
      if (!back.length) return false;
      await assertRoom?.(back.reduce((sum, f) => sum + f.size, 0));
      await setPriority(hash, back.map((f) => f.id), 1);
      await start(hash); // one that was finished without them has stopped
      logger?.info('downloading more episodes of a pack', { hash, files: back.length });
      return true;
    },
  };
}

module.exports = { isSeriesRelease, manySeasons, parseEpisodes, releaseScope, wordSeason, createEpisodeSkips };
