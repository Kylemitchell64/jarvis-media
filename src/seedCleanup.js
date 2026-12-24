'use strict';

/**
 * Housekeeping for the torrents Jarvis added (tagged "jarvis"; anything added
 * to qBittorrent another way is never touched):
 *
 *  - A finished one is taken out of qBittorrent SEED_REMOVE_MINUTES after it
 *    finished, once Plex has been told about it. The files stay.
 *  - A magnet that never got its file list (no peers ever answered) is removed
 *    after an hour: it holds no data, only a queue slot.
 *  - One with no seeds connected for hours gets a single phone notice, so a
 *    dead download does not sit there unnoticed.
 */

const fs = require('node:fs');
const { replaceFile } = require('./replaceFile');

const CHECK_INTERVAL_MS = 60 * 1000;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const METADATA_GIVE_UP_MS = 60 * 60 * 1000;
const STALLED_NOTICE_MS = 6 * 60 * 60 * 1000;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./qbt').createQbt>} deps.qbt
 * @param {number | (() => number)} deps.afterMinutes the current setting (a function when it can change while running)
 * @param {string} [deps.tag] only torrents with this tag are managed
 * @param {string} [deps.noticedFile] where the stalled downloads already reported are kept
 * @param {(hash: string) => boolean} [deps.isScannedIn] whether Plex was told about a finished download
 * @param {{ send: (message: string) => Promise<boolean> }} [deps.notifier]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 */
function createSeedCleanup({ qbt, afterMinutes: afterSetting, tag = 'jarvis', isScannedIn = () => true, noticedFile, notifier, logger, now = Date.now }) {
  const minutes = () => (typeof afterSetting === 'function' ? afterSetting() : afterSetting);
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** Stalled downloads already reported, so each gets one notice, also after a restart. @type {Set<string>} */
  const noticed = new Set();
  if (noticedFile) {
    try {
      for (const h of JSON.parse(fs.readFileSync(noticedFile, 'utf8'))) noticed.add(h);
    } catch { /* first run */ }
  }
  const saveNoticed = () => {
    if (!noticedFile) return;
    try {
      replaceFile(noticedFile, JSON.stringify([...noticed]));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not save which stalled downloads were reported', { error: String(err?.message || err) });
    }
  };
  /** How long qBittorrent has worked on it; the hours this computer was off do not count. @param {any} t */
  const activeMs = (t) => 1000 * (Number.isFinite(t?.time_active) ? t.time_active : now() / 1000 - Number(t?.added_on));

  /** @param {any[]} torrents @param {boolean} deleteFiles */
  async function remove(torrents, deleteFiles) {
    const answer = await qbt.call('/api/v2/torrents/delete', {
      method: 'POST',
      headers: FORM,
      body: `hashes=${torrents.map((t) => t.hash).join('|')}&deleteFiles=${deleteFiles}`,
    });
    if (typeof answer === 'string' && /forbidden|not found|fail/i.test(answer)) {
      throw new Error(`qBittorrent refused to remove torrents: ${answer.slice(0, 100)}`);
    }
  }

  /** @returns {Promise<string[]>} names of the finished torrents removed */
  async function run() {
    const list = await qbt.call(`/api/v2/torrents/info?tag=${encodeURIComponent(tag)}`);
    if (!Array.isArray(list)) return [];
    const nowSec = now() / 1000;

    /** @type {string[]} */
    let removed = [];
    const afterMinutes = minutes();
    if (afterMinutes) {
      const cutoffSec = nowSec - afterMinutes * 60;
      const due = list.filter((t) => t?.hash && Number(t.progress) >= 1 && Number(t.completion_on) > 0
        && Number(t.completion_on) <= cutoffSec && isScannedIn(t.hash));
      if (due.length) {
        await remove(due, false);
        removed = due.map((t) => String(t.name));
        logger?.info('removed finished torrents from qBittorrent (files kept)', { afterMinutes, names: removed });
      }
    }

    const noMetadata = list.filter((t) => t?.state === 'metaDL' && Number(t.added_on) > 0
      && activeMs(t) > METADATA_GIVE_UP_MS);
    if (noMetadata.length) {
      await remove(noMetadata, true);
      const names = noMetadata.map((t) => String(t.name));
      logger?.info('removed magnets that never found their file list', { names });
      notifier?.send(`Gave up on ${names.join(', ')}: no one shared its file list for an hour. Try another result.`).catch(() => false);
    }

    const before = [...noticed].join();
    // An empty list may be a qBittorrent that is still starting.
    if (list.length) for (const h of noticed) if (!list.some((t) => t?.hash === h)) noticed.delete(h);
    for (const t of list) {
      const stalled = t?.state === 'stalledDL' && !Number(t.num_seeds) && Number(t.added_on) > 0
        && activeMs(t) > STALLED_NOTICE_MS;
      if (stalled && !noticed.has(t.hash)) {
        noticed.add(t.hash);
        notifier?.send(`"${t.name}" has had no seeds for hours (${Math.floor(Number(t.progress) * 100)}% done). It may never finish; consider another result.`).catch(() => false);
      }
    }
    if ([...noticed].join() !== before) saveNoticed();
    return removed;
  }

  return {
    run,
    /** Minutes after finishing that a torrent is removed (0 = never), for the page. */
    get afterMinutes() { return minutes(); },
    start() {
      if (timer) return;
      timer = setInterval(() => {
        run().catch((err) => logger?.warn('torrent housekeeping failed', { error: String(err?.message || err) }));
      }, CHECK_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createSeedCleanup };
