'use strict';

/**
 * What happens when a download finishes ("downloads.stopSeedingWhenDone"):
 *
 *   true   stop sharing it right away: qBittorrent's own share limit (ratio 0,
 *          seeding time 0, then stop) is switched on, so nothing is uploaded
 *          once the file is complete.
 *   false  keep sharing for downloads.seedRemoveMinutes, after which Jarvis
 *          takes it out of qBittorrent (files kept; seedCleanup.js).
 *
 * Either way Jarvis still scans it into Plex and removes it from the list
 * later. While a download is still running, qBittorrent shares the pieces it
 * has with others, as BitTorrent needs; that is not affected.
 *
 * Jarvis re-applies the choice to qBittorrent every few minutes (qBittorrent
 * may have been reinstalled or reset). The page can change it; the new choice
 * is written to jarvis-config.json and its backup copy.
 */

const { updateConfigFile } = require('./configFile');

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_CHECK_MS = 30 * 1000;
/** qBittorrent share-limit settings that mean "stop as soon as it's complete". */
const STOP_NOW = { max_ratio_enabled: true, max_ratio: 0, max_seeding_time_enabled: true, max_seeding_time: 0, max_ratio_act: 0 };

/** @param {any} p qBittorrent preferences */
const isStopNow = (p) => p?.max_ratio_enabled === true && Number(p.max_ratio) === 0
  && p?.max_seeding_time_enabled === true && Number(p.max_seeding_time) === 0 && Number(p.max_ratio_act) === 0;

/**
 * @param {object} deps
 * @param {{ call: (endpoint: string, options?: any) => Promise<any> }} deps.qbt
 * @param {boolean} deps.stopWhenDone the configured choice
 * @param {string} [deps.configFile] jarvis-config.json, updated when the choice changes
 * @param {import('./logger').Logger} [deps.logger]
 */
function createSeeding({ qbt, stopWhenDone, configFile, logger }) {
  let stop = !!stopWhenDone;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  /** Make qBittorrent match the choice. Returns true when something changed. */
  async function apply() {
    const prefs = await qbt.call('/api/v2/app/preferences');
    if (!prefs || typeof prefs !== 'object') throw new Error('qBittorrent did not return its settings');
    /** @type {Record<string, unknown> | null} */
    let wanted = null;
    if (stop && !isStopNow(prefs)) wanted = STOP_NOW;
    // Only undo our own "stop now" limits; share limits someone set by hand in qBittorrent stay.
    else if (!stop && isStopNow(prefs)) wanted = { max_ratio_enabled: false, max_seeding_time_enabled: false };
    if (!wanted) return false;
    await qbt.call('/api/v2/app/setPreferences', { method: 'POST', headers: FORM, body: `json=${encodeURIComponent(JSON.stringify(wanted))}` });
    logger?.info(stop ? 'finished downloads now stop sharing right away' : 'finished downloads now keep sharing until they leave qBittorrent');
    return true;
  }

  /** Write the choice into jarvis-config.json and its backup. */
  const persist = (/** @type {boolean} */ value) => updateConfigFile(configFile, (cfg) => {
    cfg.downloads = { ...(cfg.downloads || {}), stopSeedingWhenDone: value };
  }, logger);

  return {
    get stopWhenDone() { return stop; },
    apply,
    /** @param {boolean} value */
    async set(value) {
      const saved = persist(!!value); // first: when that fails, nothing has changed
      stop = !!value;
      await apply().catch((/** @type {any} */ err) => logger?.warn('could not update qBittorrent; it is applied when qBittorrent is back', { error: String(err?.message || err) }));
      return { stopSeedingWhenDone: stop, saved };
    },
    start() {
      let lastProblem = '';
      // qBittorrent may be starting, so it is tried again later. Said once for each reason, not every round.
      const run = () => apply().then(() => { lastProblem = ''; }, (/** @type {any} */ err) => {
        const text = String(err?.message || err);
        if (text !== lastProblem) logger?.warn('could not check whether finished downloads stop sharing', { error: text });
        lastProblem = text;
      });
      timers.push(setTimeout(run, FIRST_CHECK_MS), setInterval(run, CHECK_INTERVAL_MS));
      for (const t of timers) t.unref();
    },
    stop() { for (const t of timers) clearTimeout(t); timers.length = 0; },
  };
}

module.exports = { createSeeding, STOP_NOW, isStopNow };
