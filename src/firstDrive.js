'use strict';

/**
 * An extra drive that finished downloads go to first (downloads.firstDrive in
 * the config), with this computer's own library folders for what does not fit
 * or comes while the drive is away.
 *
 * A download is put together in qBittorrent's incomplete folder and moved when
 * it is done, so a slow or unplugged drive does not hold it up. Until then only
 * where it will go is changed. One whose move failed, because the drive went
 * away meanwhile, is sent to this computer's own folder.
 *
 * The drive counts as there when its "movies" and "tv" folders are: they are
 * made once, by hand, and never by Jarvis, so an empty mount point is not it.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const GB = 1024 ** 3;
const CHECK_INTERVAL_MS = 10 * 1000;
/** A drive that was pulled out can leave a call hanging. */
const DRIVE_TIMEOUT_MS = 3000;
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
 * @param {(hash: string) => void} [deps.onRescued] a finished download got to its folder after its move had failed
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {(folder: string) => Promise<{ bavail: number, blocks: number, bsize: number }>} [deps.statfs]
 */
function createFirstDrive({ folder, keepFreeGB = 5, qbt, tvFolder, tag, notTag, onRescued, logger, now = Date.now, statfs = fs.statfs }) {
  const movies = folder ? path.join(folder, 'movies') : '';
  const tv = folder ? path.join(folder, 'tv') : '';
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {boolean | null} */
  let wasThere = null;
  /** Finished downloads whose files are not in their folder, seen once. @type {Set<string>} */
  const stuck = new Set();
  /** Sent home after a failed move. @type {Set<string>} */
  const rescued = new Set();
  /** Hash and place that qBittorrent refused, and when. @type {Map<string, number>} */
  const refused = new Map();

  /** Space on the drive, or null while it is not there. @returns {Promise<{ free: number, total: number } | null>} */
  async function space() {
    if (!folder) return null;
    /** @type {NodeJS.Timeout | undefined} */
    let late;
    const look = async () => {
      for (const dir of [movies, tv]) if (!(await fs.stat(dir)).isDirectory()) return null;
      const s = await statfs(folder);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    };
    const found = await Promise.race([
      look().catch(() => null),
      new Promise((resolve) => { late = setTimeout(() => resolve(null), DRIVE_TIMEOUT_MS); }),
    ]);
    clearTimeout(late);
    if (wasThere !== null && wasThere !== Boolean(found)) logger?.info(found ? 'the extra drive is back' : 'the extra drive is not there: downloads go to this computer\'s own disk');
    wasThere = Boolean(found);
    return /** @type {any} */ (found);
  }

  /** Where this computer keeps them without the drive. */
  async function homes() {
    const own = await qbt.call('/api/v2/app/defaultSavePath').catch(() => null);
    return {
      movie: typeof own === 'string' && path.isAbsolute(own.trim()) ? own.trim() : '',
      tv: await tvFolder().catch(() => null) || '',
    };
  }

  /** @param {string} save @param {{ movie: string, tv: string }} home @returns {Place | null} null: somewhere a person chose */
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
  /** What a download will take there. The whole of it: it arrives in one go when it is done. @param {any[]} list */
  const promised = (list) => list.filter((t) => mine(t) && (!isDone(t) || t.state === 'moving') && [tv, movies].some((r) => below(r, String(t.save_path || '')) !== null))
    .reduce((sum, t) => sum + Math.max(0, Number(t.size) || 0), 0);

  /** @param {any} t @param {string} to @returns {Promise<boolean>} */
  async function send(t, to) {
    const key = `${t.hash} ${to}`;
    if (now() - (refused.get(key) ?? -Infinity) < REFUSED_MS) return false;
    const answer = await qbt.call('/api/v2/torrents/setLocation', { method: 'POST', headers: FORM, body: new URLSearchParams({ hashes: t.hash, location: to }).toString() });
    if (typeof answer === 'string' && /cannot|forbidden|conflict|not found|fail|empty/i.test(answer)) {
      refused.set(key, now());
      logger?.warn('qBittorrent did not take a new folder for a download', { hash: t.hash, folder: to, error: answer.slice(0, 100) });
      return false;
    }
    refused.delete(key);
    return true;
  }

  /** Put every download where it should go now. */
  async function round() {
    if (!folder) return;
    const all = await qbt.call(`/api/v2/torrents/info?tag=${encodeURIComponent(tag)}`);
    if (!Array.isArray(all)) return;
    const list = all.filter(mine).sort((a, b) => (Number(a.added_on) || 0) - (Number(b.added_on) || 0));
    for (const hash of [...stuck, ...rescued]) if (!list.some((t) => t.hash === hash)) { stuck.delete(hash); rescued.delete(hash); }
    if (!list.length) return;
    const drive = await space();
    const home = await homes();
    /** @param {Place} p @param {boolean} first */
    const folderFor = (p, first) => {
      const root = p.kind === 'tv' ? (first ? tv : home.tv) : (first ? movies : home.movie);
      return root && path.join(root, p.rest);
    };
    let taken = list.filter((t) => t.state === 'moving' && placeOf(String(t.save_path || ''), home)?.first).reduce((sum, t) => sum + (Number(t.size) || 0), 0);
    for (const t of list) {
      const save = String(t.save_path || '');
      const place = placeOf(save, home);
      if (!place || t.state === 'moving') continue;
      const size = Math.max(0, Number(t.size) || 0);
      if (isDone(t)) {
        const arrived = below(save, String(t.content_path || '')) !== null;
        if (arrived) {
          stuck.delete(t.hash);
          if (rescued.delete(t.hash)) onRescued?.(t.hash);
        } else if (place.first && !rescued.has(t.hash)) {
          // Between "done" and "moving" it looks the same: only the second look counts.
          if (!stuck.has(t.hash)) { stuck.add(t.hash); continue; }
          const to = folderFor(place, false);
          if (to && await send(t, to)) {
            rescued.add(t.hash);
            logger?.warn('a finished download could not be moved to the extra drive, so it goes to this computer\'s own disk', { name: t.name, folder: to });
          }
        }
        continue;
      }
      // A magnet without its file list has no size yet: it stays where it was put while the drive is there.
      const fits = drive !== null && (size ? drive.free - taken - size >= keepFreeGB * GB : place.first);
      if (fits !== place.first) {
        const to = folderFor(place, fits);
        if (to && await send(t, to)) logger?.info(fits ? 'a download goes to the extra drive' : 'a download goes to this computer\'s own disk: the extra drive has no room or is not there', { name: t.name, folder: to });
      }
      if (fits) taken += size;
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
    movies, tv, space, check,
    /** Whether a new download goes there. @param {number} bytes 0 when not known @param {any[]} list what qBittorrent has */
    async takes(bytes, list) {
      const drive = await space();
      return drive !== null && drive.free - promised(list) - Math.max(0, bytes || 0) >= keepFreeGB * GB;
    },
    /** Whether a folder is on it. @param {string} dir */
    holds: (dir) => Boolean(folder) && below(folder, dir) !== null,
    start() {
      if (!folder || timer) return;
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
