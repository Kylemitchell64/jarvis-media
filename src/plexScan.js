'use strict';

/**
 * Tells Plex about new or removed files. This PC's Plex has every automatic
 * scan switched off (on change, partial and scheduled), so a finished download
 * never appeared in the library until someone scanned by hand. Jarvis does not
 * change those Plex settings; it asks Plex to scan just the folder a download
 * landed in, the same as "Scan Library Files" for that folder.
 */

// Cheap (one incremental qBittorrent sync), so check often: a finished download should be
// in Plex's Recently Added within seconds, not a minute.
const CHECK_INTERVAL_MS = 5 * 1000;
const FIRST_CHECK_DELAY_MS = 10 * 1000;
// Plex adds the new item a moment after it is asked to scan; tell the
// library cache to forget its copy shortly after, and once more later.
const AFTER_SCAN_REFRESH_MS = [2500, 10000];
const SECTIONS_TTL_MS = 10 * 60 * 1000;

const fs = require('node:fs');
const path = require('node:path');
const { replaceFile } = require('./replaceFile');

const SCAN_COALESCE_MS = 30 * 1000;
const SCAN_ALL_MIN_GAP_MS = 20 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const MAX_HANDLED = 2000;
/** What a download's own file ends in. Not any short ending: folders are called "Film.2019.1080p.x264". */
const FILE_NAME = /\.(mkv|mp4|avi|m4v|mov|ts|m2ts|wmv|mpe?g|webm|vob|flv|ogm|divx|rmvb|3gp|iso|srt|zip|rar|7z|mp3|m4b|flac|epub|pdf|exe)$/i;

/** @param {string} p */
const normPath = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {ReturnType<typeof import('./qbt').createQbt>} deps.qbt
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {() => void} [deps.onScanned] called a moment after each scan (clears the library cache)
 * @param {string} [deps.handledFile] where finished downloads already scanned in are remembered
 * @param {(torrent: any) => void} [deps.onDownloadScanned] called after a finished download was scanned in
 * @param {(folder: string, added: boolean) => unknown} [deps.onFolder] called after Plex is asked to scan a folder (Jellyfin is told too)
 * @param {() => unknown} [deps.onAll] called after Plex is asked to scan everything
 * @param {(fn: () => void, ms: number) => unknown} [deps.later]
 * @param {boolean} [deps.noPlex] a contributor: the main server scans its folders, so nothing is asked of a Plex here
 * @param {() => Promise<any[]>} [deps.listCompleted] finished torrents (the synced list); asks qBittorrent directly otherwise
 */
function createPlexScanner({ plex, qbt, logger, now = Date.now, onScanned, handledFile, onDownloadScanned, onFolder, onAll, listCompleted, noPlex = false, later = (fn, ms) => setTimeout(fn, ms).unref() }) {
  const afterScan = () => {
    if (!onScanned) return;
    for (const ms of AFTER_SCAN_REFRESH_MS) setTimeout(onScanned, ms).unref();
  };
  /** @type {{ at: number, list: { key: string, scannedAt: number, paths: string[] }[] } | null} */
  let sectionsCache = null;
  /**
   * Finished downloads Plex has been told about. Kept in a file: in memory
   * alone, every restart asked Plex to scan the same folders again.
   * @type {Set<string>}
   */
  const handled = new Set();
  /** No list was kept yet, so what finished long ago is not known. */
  let firstEver = true;
  if (handledFile) {
    try {
      for (const h of JSON.parse(fs.readFileSync(handledFile, 'utf8'))) if (typeof h === 'string') handled.add(h);
      firstEver = false;
    } catch { /* first run, or unreadable: start empty */ }
  }
  const saveHandled = () => {
    if (!handledFile) return;
    try {
      replaceFile(handledFile, JSON.stringify([...handled].slice(-MAX_HANDLED)));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not save the list of scanned downloads', { error: String(err?.message || err) });
    }
  };
  /** When each folder was last scanned, so overlapping requests make one scan. @type {Map<string, number>} */
  const lastScan = new Map();
  /** Folders with one more scan coming, and whether a title may be new there. @type {Map<string, boolean>} */
  const waiting = new Map();
  /** @type {Promise<number> | null} */
  let scanAllRunning = null;
  let lastScanAll = { at: -Infinity, count: 0 };
  /** Consecutive failed checks; while above 0, checks wait longer and only the first failure is logged. */
  let failures = 0;
  let nextCheckAt = 0;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  let checking = false;
  let lookedOnce = false;

  async function sections({ fresh = false } = {}) {
    if (noPlex) return []; // every download is outside a Plex library, and so done with once it finished
    if (!fresh && sectionsCache && now() - sectionsCache.at < SECTIONS_TTL_MS) return sectionsCache.list;
    const mc = await plex.json('/library/sections');
    const list = (mc.Directory || []).map((/** @type {any} */ d) => ({
      key: String(d.key),
      scannedAt: Number(d.scannedAt) || 0,
      paths: (d.Location || []).map((/** @type {any} */ l) => String(l.path)),
    }));
    sectionsCache = { at: now(), list };
    return list;
  }

  /** @param {string} folder */
  async function sectionFor(folder) {
    const f = normPath(folder);
    return (await sections()).find((s) => s.paths.some((p) => f === normPath(p) || f.startsWith(`${normPath(p)}\\`)));
  }

  /** @param {string} endpoint */
  async function refresh(endpoint) {
    const res = await plex.raw(endpoint, { retries: 0 });
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) throw new Error(`Plex answered HTTP ${res.status} to a scan request`);
  }

  /**
   * Scan one folder, if it is inside a Plex library.
   * @param {string} folder
   * @param {string} reason
   * @param {boolean} [added] whether a title may be new there
   * @returns {Promise<boolean>} whether Plex was asked
   */
  async function scanFolder(folder, reason, added = true) {
    const section = await sectionFor(folder);
    if (!section) return false;
    const key = normPath(folder);
    const previous = lastScan.get(key);
    if (previous !== undefined && now() - previous < SCAN_COALESCE_MS) {
      // That scan may have passed before this file was there: one more, after the wait.
      const planned = waiting.get(key);
      waiting.set(key, added || Boolean(planned));
      if (planned === undefined) {
        later(() => {
          const any = waiting.get(key);
          waiting.delete(key);
          scanFolder(folder, reason, any).catch((err) => logger?.warn('a folder could not be scanned', { folder, error: String(err?.message || err) }));
        }, SCAN_COALESCE_MS);
      }
      return true;
    }
    lastScan.set(key, now());
    try {
      await refresh(`/library/sections/${encodeURIComponent(section.key)}/refresh?path=${encodeURIComponent(folder)}`);
    } catch (err) {
      lastScan.delete(key); // let the next attempt through
      throw err;
    }
    logger?.info('asked Plex to scan a folder', { folder, section: section.key, reason });
    onFolder?.(folder, added);
    afterScan();
    return true;
  }

  /** Scan every library (the Library tab's Refresh button); repeated taps share one scan. */
  function scanAll() {
    if (scanAllRunning) return scanAllRunning;
    if (now() - lastScanAll.at < SCAN_ALL_MIN_GAP_MS) return Promise.resolve(lastScanAll.count);
    scanAllRunning = (async () => {
      const list = await sections({ fresh: true });
      for (const s of list) await refresh(`/library/sections/${encodeURIComponent(s.key)}/refresh`);
      logger?.info('asked Plex to scan every library', { sections: list.length });
      lastScanAll = { at: now(), count: list.length };
      onAll?.();
      afterScan();
      return list.length;
    })().finally(() => { scanAllRunning = null; });
    return scanAllRunning;
  }

  /**
   * The folder holding a download: the torrent's own folder for a multi-file
   * torrent, the folder its file sits in otherwise.
   * @param {any} t
   */
  const itemFolder = (t) => {
    const content = String(t.content_path || '');
    if (!content || normPath(content) === normPath(t.save_path)) return String(t.save_path || '');
    return FILE_NAME.test(content) ? path.win32.dirname(content) : content;
  };

  /** Ask Plex to scan the folders of downloads that finished after its last scan of that library. */
  async function checkFinished() {
    if (checking || now() < nextCheckAt) return;
    checking = true;
    try {
      const list = listCompleted ? await listCompleted() : await qbt.call('/api/v2/torrents/info?filter=completed');
      if (!Array.isArray(list)) return;
      let changed = false;
      for (const t of list) {
        if (!t?.hash) continue;
        if (handled.has(t.hash)) {
          // A restart may have come between the scan and the look at its match.
          if (!lookedOnce) onDownloadScanned?.(t);
          continue;
        }
        const folder = itemFolder(t);
        const section = await sectionFor(folder);
        // Marked only after Plex took the scan (or the download is outside every
        // library), so a scan that fails while Plex is down is tried again.
        // Plex's time is for the whole library and moves with every folder scan, so
        // it only tells what was there before Jarvis kept its own list.
        if (section && (!firstEver || (Number(t.completion_on) || 0) > section.scannedAt)) {
          // Just scanned, perhaps before this file was there: the next check asks again.
          if (now() - (lastScan.get(normPath(folder)) ?? -Infinity) < SCAN_COALESCE_MS) continue;
          await scanFolder(folder, `download finished: ${t.name}`);
          onDownloadScanned?.(t);
        }
        handled.add(t.hash);
        changed = true;
      }
      lookedOnce = true;
      firstEver = false;
      if (changed) saveHandled();
      if (failures) logger?.info('Plex and qBittorrent reachable again; finished downloads are being scanned in');
      failures = 0;
    } catch (/** @type {any} */ err) {
      failures += 1;
      nextCheckAt = now() + Math.min(CHECK_INTERVAL_MS * 2 ** failures, MAX_BACKOFF_MS);
      if (failures === 1) logger?.warn('could not check finished downloads for Plex; retrying with longer waits', { error: String(err?.message || err) });
    } finally {
      checking = false;
    }
  }

  return {
    scanFolder,
    scanAll,
    checkFinished,
    /** Whether Plex has been told about this finished download. @param {string} hash */
    isHandled: (hash) => handled.has(hash),
    /** Added again, perhaps after its files were deleted. @param {string} hash */
    forget(hash) { if (handled.delete(hash)) saveHandled(); },
    start() {
      timers.push(setTimeout(checkFinished, FIRST_CHECK_DELAY_MS));
      timers.push(setInterval(checkFinished, CHECK_INTERVAL_MS));
      for (const t of timers) t.unref();
    },
    stop() {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
    },
  };
}

module.exports = { createPlexScanner };
