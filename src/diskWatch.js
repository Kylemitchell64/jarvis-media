'use strict';

const fs = require('node:fs/promises');
const { replaceFile } = require('./replaceFile');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Free space is recorded at most once an hour, for this long. */
const HISTORY_DAYS = 14;
/** A forecast needs this much history, so one big download is not a trend. */
const FORECAST_MIN_DAYS = 3;
const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 60 * 1000;

/**
 * Days until free space reaches `floorGB` at the rate the samples show (a
 * least-squares line through them), or null when it is not shrinking or
 * there is too little history.
 * @param {Array<{ at: number, freeGB: number }>} samples
 * @param {number} floorGB
 * @returns {number | null}
 */
function daysUntil(samples, floorGB) {
  if (samples.length < 2) return null;
  const first = samples[0].at;
  if (samples[samples.length - 1].at - first < FORECAST_MIN_DAYS * DAY_MS) return null;
  const xs = samples.map((s) => (s.at - first) / DAY_MS);
  const ys = samples.map((s) => s.freeGB);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  const perDay = den ? num / den : 0; // GB per day; negative while filling up
  if (perDay >= 0) return null;
  const latest = ys[n - 1];
  return Math.max(0, (latest - floorGB) / -perDay);
}

/**
 * Free space on the media drive, and how long it lasts at the rate of the
 * last two weeks. The alert rules (alertRules.js) decide what is worth saying.
 *
 * @param {object} deps
 * @param {() => Promise<{ freeGB: string, totalGB: string, low: boolean }>} deps.diskUsage
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 * @param {() => number} [deps.lowDiskGB] the low-disk mark the forecast aims at
 * @param {string} [deps.historyFile] where hourly free-space samples are kept across restarts
 */
function createDiskWatch({ diskUsage, logger, now = Date.now, lowDiskGB = () => 10, historyFile }) {
  /** @type {Array<{ at: number, freeGB: number, totalGB: number }> | null} */
  let history = null;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  /** @returns {Promise<Array<{ at: number, freeGB: number, totalGB: number }>>} */
  async function loadHistory() {
    if (history) return history;
    /** @type {Array<{ at: number, freeGB: number, totalGB: number }>} */
    let samples = [];
    if (historyFile) {
      try {
        const saved = JSON.parse(await fs.readFile(historyFile, 'utf8'));
        if (Array.isArray(saved?.samples)) samples = saved.samples.filter((/** @type {any} */ s) => Number.isFinite(s?.at) && Number.isFinite(s?.freeGB));
      } catch { /* first run, or an unreadable file: start again */ }
    }
    // Two readers at once must end up with the same list.
    history ??= samples;
    return history;
  }

  /**
   * The samples of the drive that is there now. After a new drive, or on a
   * computer set up with another one's data, the older ones are about another
   * drive, and a line through both is no trend.
   * @param {number} totalGB
   */
  const ofThisDrive = async (totalGB) => (await loadHistory()).filter((s) => s.totalGB === totalGB);

  /** @param {number} freeGB @param {number} totalGB */
  async function record(freeGB, totalGB) {
    const samples = history = await ofThisDrive(totalGB);
    const at = now();
    if (samples.length && at - samples[samples.length - 1].at < HOUR_MS) return;
    samples.push({ at, freeGB, totalGB });
    while (samples.length && at - samples[0].at > HISTORY_DAYS * DAY_MS) samples.shift();
    await save();
  }

  async function save() {
    if (!historyFile || !history) return;
    try {
      replaceFile(historyFile, JSON.stringify({ samples: history }));
    } catch (/** @type {any} */ err) {
      logger.warn('could not save disk history', { error: String(err?.message || err) });
    }
  }

  /** Free space now, and the days until the low-disk mark (null: not shrinking, or too early to say). */
  async function measure() {
    const disk = await diskUsage();
    return { freeGB: disk.freeGB, low: disk.low, days: daysUntil(await ofThisDrive(Number(disk.totalGB)), lowDiskGB()) };
  }

  async function check() {
    try {
      const disk = await diskUsage();
      await record(Number(disk.freeGB), Number(disk.totalGB));
    } catch (err) {
      logger.warn('disk check failed', { error: String(err instanceof Error ? err.message : err) });
    }
  }

  return {
    check,
    measure,
    start() {
      const first = setTimeout(check, FIRST_CHECK_DELAY_MS);
      const every = setInterval(check, CHECK_INTERVAL_MS);
      first.unref?.();
      every.unref?.();
      timers.push(first, every);
    },
    stop() {
      for (const t of timers) clearTimeout(t);
    },
  };
}

module.exports = { createDiskWatch, daysUntil };
