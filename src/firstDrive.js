'use strict';

/**
 * An extra drive that downloads go to first (downloads.firstDrive in the
 * config), with this computer's own library folders for what does not fit or
 * comes while the drive is away.
 *
 * A download is written to the drive from the start, in "incomplete" beside the
 * library folders: it is there the moment it is done, without a copy between
 * disks. Its pieces are asked for in order, because a simple USB drive is many
 * times slower at writing all over the place. When the drive is pulled out,
 * what was not finished starts over on this computer's own disk.
 *
 * The drive counts as there when its "movies" and "tv" folders are: they are
 * made once, by hand, and never by Jarvis, so an empty mount point is not it.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const GB = 1024 ** 3;
const CHECK_INTERVAL_MS = 5 * 1000;
/** A drive that was pulled out can leave a call hanging. */
const DRIVE_TIMEOUT_MS = 3000;
const RETRY_MS = 300;
/** How long a place that qBittorrent refused is left alone. */
const REFUSED_MS = 10 * 60 * 1000;

/** @typedef {{ kind: 'movie' | 'tv', first: boolean, rest: string }} Place */

/** @param {string} root @param {string} folder @returns {string | null} the part below root, '' for root itself */
function below(root, folder) {
  if (!root || !folder) return null;
  const rest = path.relative(root, folder);
  return rest === '..' || rest.startsWith(`..${path.sep}`) || path.isAbsolute(rest) ? null : rest;
}

/**
 * @param {object} deps
 * @param {string} deps.folder the folder on the drive that holds "movies" and "tv"; empty turns this off
 * @param {number} [deps.keepFreeGB]
 * @param {{ call: (endpoint: string, options?: any) => Promise<any> }} deps.qbt
 * @param {() => Promise<string | null>} deps.tvFolder this computer's own TV folder
 * @param {string} deps.tag only torrents with this tag are managed
 * @param {string} [deps.notTag] torrents with this one are left alone
 * @param {(hash: string) => void} [deps.onRescued] a finished download that had lost its files starts over
 * @param {() => void} [deps.onChange] the drive came or went
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {number} [deps.timeoutMs] how long the drive may take to answer
 * @param {(folder: string) => Promise<{ bavail: number, blocks: number, bsize: number }>} [deps.statfs]
 */
function createFirstDrive({ folder, keepFreeGB = 5, qbt, tvFolder, tag, notTag, onRescued, onChange, logger, now = Date.now, statfs = fs.statfs, timeoutMs = DRIVE_TIMEOUT_MS }) {
  const movies = folder ? path.join(folder, 'movies') : '';
  const tv = folder ? path.join(folder, 'tv') : '';
  const incomplete = folder ? path.join(folder, 'incomplete') : '';
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {boolean | null} */
  let wasThere = null;
  /** Finished downloads whose files are not in their folder, seen once. @type {Set<string>} */
  const stuck = new Set();
  /** Hash and place that qBittorrent refused, and when. @type {Map<string, number>} */
  const refused = new Map();

  const ask = async () => {
    for (const dir of [movies, tv]) if (!(await fs.stat(dir)).isDirectory()) return null;
    const s = await statfs(folder);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  };
  /** The look under way, for everyone who wants to know meanwhile. @type {Promise<{ free: number, total: number } | null | undefined> | null} */
  let looking = null;
  /** The drive has not answered yet, however long ago that was asked. */
  let unanswered = false;

  /** @returns {Promise<{ free: number, total: number } | null | undefined>} */
  async function lookOnce() {
    /** @type {NodeJS.Timeout | undefined} */
    let late;
    unanswered = true;
    // One failed look at a busy drive is not a drive that was pulled out.
    const answer = ask()
      .catch(() => new Promise((resolve) => { setTimeout(resolve, wasThere ? RETRY_MS : 0); }).then(ask).catch(() => null))
      .finally(() => { unanswered = false; });
    const found = await Promise.race([
      answer,
      new Promise((resolve) => { late = setTimeout(() => resolve(undefined), timeoutMs); }),
    ]);
    clearTimeout(late);
    if (found !== undefined && wasThere !== Boolean(found)) {
      const first = wasThere === null;
      wasThere = Boolean(found);
      if (!first || !found) logger?.info(found ? 'the extra drive is back' : 'the extra drive is not there: downloads go to this computer\'s own disk');
      if (!first) onChange?.();
    }
    return /** @type {any} */ (found);
  }

  /**
   * Space on the drive, null while it is not there, undefined when it does not say.
   * The time limit cannot end a call to a drive that hangs, and each one holds a
   * thread that all file work shares. So nothing more is asked until it answers.
   * @returns {Promise<{ free: number, total: number } | null | undefined>}
   */
  async function look() {
    if (!folder) return null;
    if (looking) return looking;
    if (unanswered) return undefined;
    looking = lookOnce().finally(() => { looking = null; });
    return looking;
  }
  /** Space on the drive, or null. */
  const space = async () => await look() ?? null;

  /** Where this computer keeps them without the drive. */
  async function homes() {
    const own = await qbt.call('/api/v2/app/defaultSavePath').catch(() => null);
    const partly = await qbt.call('/api/v2/app/preferences').then((p) => (p?.temp_path_enabled ? String(p.temp_path || '') : ''), () => '');
    return {
      incomplete: partly,
      movie: typeof own === 'string' && path.isAbsolute(own.trim()) ? own.trim() : '',
      tv: await tvFolder().catch(() => null) || '',
    };
  }

  /** @param {string} save @param {{ movie: string, tv: string, incomplete: string }} home @returns {Place | null} null: somewhere a person chose */
  function placeOf(save, home) {
    for (const [kind, first, root] of /** @type {const} */ ([['tv', true, tv], ['movie', true, movies], ['tv', false, home.tv], ['movie', false, home.movie]])) {
      const rest = below(root, save);
      // Films go straight into their folder; one deeper was put there by a person.
      if (rest !== null && (kind === 'tv' || !rest)) return { kind, first, rest };
    }
    return null;
  }

  /** @param {any} t */
  const isDone = (t) => Number(t?.progress) >= 1;
  /** @param {any} t */
  const mine = (t) => {
    const tags = String(t?.tags || '').split(',').map((x) => x.trim());
    return Boolean(t?.hash) && tags.includes(tag) && !(notTag && tags.includes(notTag));
  };
  /** What is still to be written. @param {any} t */
  const leftOf = (t) => (isDone(t) ? 0 : Math.max(0, Number(t.amount_left ?? t.size) || 0));
  /** What downloads under way will still take there. @param {any[]} list */
  const promised = (list) => list.filter((t) => mine(t) && [tv, movies].some((r) => below(r, String(t.save_path || '')) !== null))
    .reduce((sum, t) => sum + leftOf(t), 0);
  /** @param {string} endpoint @param {Record<string, string>} fields */
  const post = (endpoint, fields) => qbt.call(`/api/v2/torrents/${endpoint}`, { method: 'POST', headers: FORM, body: new URLSearchParams(fields).toString() });

  /** Give a download another folder, for when it is done and until then. @param {any} t @param {string} to @param {string} partly @returns {Promise<boolean>} */
  async function send(t, to, partly) {
    const key = `${t.hash} ${to}`;
    if (now() - (refused.get(key) ?? -Infinity) < REFUSED_MS) return false;
    const answer = await post('setLocation', { hashes: t.hash, location: to });
    if (typeof answer === 'string' && /cannot|forbidden|conflict|not found|fail|empty/i.test(answer)) {
      refused.set(key, now());
      logger?.warn('qBittorrent did not take a new folder for a download', { hash: t.hash, folder: to, error: answer.slice(0, 100) });
      return false;
    }
    refused.delete(key);
    if (partly) await post('setDownloadPath', { id: t.hash, path: partly });
    return true;
  }

  /** Put every download where it should go now. */
  async function round() {
    if (!folder) return;
    const drive = await look();
    const all = await qbt.call(`/api/v2/torrents/info?tag=${encodeURIComponent(tag)}`);
    if (!Array.isArray(all)) return;
    const list = all.filter(mine).sort((a, b) => (Number(a.added_on) || 0) - (Number(b.added_on) || 0));
    for (const hash of [...stuck]) if (!list.some((t) => t.hash === hash)) stuck.delete(hash);
    // Too busy to answer is not gone.
    if (!list.length || drive === undefined) return;
    const home = await homes();
    let taken = 0;
    for (const t of list) {
      const place = placeOf(String(t.save_path || ''), home);
      if (!place || t.state === 'moving') continue;
      const root = place.kind === 'tv' ? home.tv : home.movie;
      const own = root && path.join(root, place.rest);
      if (!place.first) {
        // Only one that has nothing yet: data is not copied from disk to disk.
        const size = Number(t.size) || 0;
        if (drive === null || isDone(t) || !size || Number(t.completed) > 0 || drive.free - promised(list) - taken - leftOf(t) < keepFreeGB * GB) continue;
        const to = path.join(place.kind === 'tv' ? tv : movies, place.rest);
        if (!await send(t, to, incomplete)) continue;
        taken += leftOf(t);
        if (!t.seq_dl) await post('toggleSequentialDownload', { hashes: t.hash });
        logger?.info('a download goes to the extra drive', { name: t.name, folder: to });
        continue;
      }
      if (drive === null) {
        // What was finished comes back with the drive. The rest is lost and starts over.
        const arrived = below(String(t.save_path), String(t.content_path || '')) !== null;
        if (isDone(t) && arrived) continue;
        if (isDone(t) && !stuck.has(t.hash)) { stuck.add(t.hash); continue; }
        if (!own || !await send(t, own, home.incomplete)) continue;
        const paused = /^(paused|stopped)/i.test(String(t.state || '')) && !isDone(t);
        if (Number(t.size) > 0) await post('recheck', { hashes: t.hash });
        if (!paused) await post('start', { hashes: t.hash });
        if (isDone(t)) onRescued?.(t.hash);
        stuck.delete(t.hash);
        logger?.warn('the extra drive went away, so a download starts over on this computer\'s own disk', { name: t.name, folder: own });
        continue;
      }
      stuck.delete(t.hash);
      // One that has begun may use the reserve: moving it costs more.
      const keep = Number(t.completed) > 0 ? 0 : keepFreeGB * GB;
      if (isDone(t) || !Number(t.size) || drive.free - taken - leftOf(t) >= keep) {
        taken += leftOf(t);
        continue;
      }
      if (own && await send(t, own, home.incomplete)) {
        // Stopped by the full drive, it does not go on by itself.
        if (/^(error|missingFiles)$/.test(String(t.state || ''))) await post('start', { hashes: t.hash });
        logger?.info('a download goes to this computer\'s own disk: the extra drive has no room for it', { name: t.name, folder: own });
      }
    }
  }

  /** @type {Promise<void> | null} */
  let running = null;
  function check() {
    running ??= round()
      .catch((err) => logger?.warn('could not check where downloads go', { error: String(err?.message || err) }))
      .finally(() => { running = null; });
    return running;
  }

  return {
    enabled: Boolean(folder),
    movies, tv, incomplete, space, check,
    /** Whether it is there, as last seen; a drive too busy to answer still is. */
    away: () => wasThere === false,
    look,
    /** Whether a new download goes there. @param {number} bytes 0 when not known @param {any[]} list what qBittorrent has */
    async takes(bytes, list) {
      const drive = await space();
      return drive !== null && drive.free - promised(list) - Math.max(0, bytes || 0) >= keepFreeGB * GB;
    },
    /** Whether a folder is on it. @param {string} dir */
    holds: (dir) => Boolean(folder) && below(folder, dir) !== null,
    start() {
      if (!folder || timer) return;
      check();
      timer = setInterval(check, CHECK_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createFirstDrive };
