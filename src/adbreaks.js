'use strict';

// Finds the points where a TV episode originally cut to commercials. A cut to
// an ad break shows up as a black picture that coincides with silence, so one
// ffmpeg run reads the file once and reports both. Media files are only read;
// the results go to data/ad-breaks.json, keyed by file, so an episode that has
// not changed is never scanned twice.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { AppError } = require('./errors');
const { saveFile } = require('./replaceFile');

/** Bumped when the ffmpeg filters change, so saved scans are redone. */
const SCAN_VERSION = 1;
/** Picture is sampled this many frames a second, at this width: a cut is placed to about 0.2 s, and the work stays small. */
const SCAN_FPS = 5;
const SCAN_WIDTH = 160;
/** Black pictures and silences both have to last at least this long. */
const MIN_RUN_SECONDS = 0.5;
/** Anything quieter than this (dB relative to full scale) counts as silence. */
const SILENCE_DB = -50;
/** Decoding threads, kept low so Plex and the rest of the PC keep their share. */
const SCAN_THREADS = 2;
/** A stuck or damaged file must not hold the scan queue forever. */
const SCAN_TIMEOUT_MS = 90 * 60 * 1000;
/** ffmpeg prints its findings on stderr. Far more than this means it is complaining about the file, not reporting. */
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const STORE_VERSION = 1;
const ID_LENGTH = 32;
/** Matches ffmpeg's "Duration: 00:21:44.12" line. */
const DURATION_LINE = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/;
/** ffmpeg names the filter in front of each finding: "[Parsed_blackdetect_2 @ ...]" in current builds, "[blackdetect @ ...]" in older ones. */
const BLACK_LINE = /\[(?:Parsed_)?blackdetect/;
const SILENCE_LINE = /\[(?:Parsed_)?silencedetect/;

/** The rules that turn black and silent stretches into break times. */
const DEFAULT_RULES = Object.freeze({
  /** A black picture and a silence must share at least this much time to count as one cut. */
  minOverlapSeconds: 0.5,
  /** The cold open, the closing credits and the very end are never breaks. */
  edgeSeconds: 180,
  /** Two cuts closer than this are the same break; the one with the longer overlap is kept. */
  minSpacingSeconds: 300,
  maxBreaks: 4,
  /**
   * A show made for broadcast has at least one break in every stretch this long.
   * Fewer means it was made without breaks, and the lone cut is something else,
   * such as the end of a title sequence.
   */
  maxSecondsPerBreak: 1800,
});

/**
 * @typedef {{ start: number, end: number }} Range
 * @typedef {{ duration: number, black: Range[], silence: Range[] }} ScanReport
 * @typedef {{
 *   size: number, modified: number, version: number, scannedAt: number,
 *   duration: number, status: 'found' | 'none found', breaks: number[],
 *   black: Range[], silence: Range[]
 * }} ScanRecord
 * @typedef {{ record: ScanRecord, cached: boolean }} ScanResult
 */

/** @param {string} text */
function toSeconds(text) {
  const m = DURATION_LINE.exec(text);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * Turns ffmpeg's stderr into black and silent stretches. The lines are the ones
 * blackdetect and silencedetect print, with the file's length from the header.
 *
 * @param {string} text
 * @returns {ScanReport}
 */
function parseReport(text) {
  const duration = toSeconds(text);
  /** @type {Range[]} */
  const black = [];
  /** @type {Range[]} */
  const silence = [];
  let silenceStart = /** @type {number | null} */ (null);
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (BLACK_LINE.test(line)) {
      const m = /black_start:(-?\d+(?:\.\d+)?)\s+black_end:(-?\d+(?:\.\d+)?)/.exec(line);
      if (m) black.push({ start: Number(m[1]), end: Number(m[2]) });
    } else if (SILENCE_LINE.test(line)) {
      const opened = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line);
      if (opened) {
        silenceStart = Number(opened[1]);
        continue;
      }
      const closed = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line);
      if (closed) {
        // Sound can start a few milliseconds before zero.
        silence.push({ start: Math.max(0, silenceStart ?? 0), end: Number(closed[1]) });
        silenceStart = null;
      }
    }
  }
  // A silence still open when the file ends lasts to the end of the file.
  if (silenceStart !== null) silence.push({ start: silenceStart, end: duration });
  return { duration, black, silence };
}

/** Round to hundredths of a second, which is finer than any cut can be placed. @param {number} n */
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Chooses the break times from black and silent stretches.
 *
 * A cut is a black stretch that overlaps a silence by at least the minimum;
 * its time is the middle of the overlap. Cuts in the edge margins are dropped.
 * Cuts closer than the minimum spacing are the same break, and the strongest
 * (longest overlap) wins. When there are more breaks than the maximum, the
 * episode is split into equal stretches and the strongest cut in each one is
 * taken, so the breaks spread across the show; stretches without a cut are
 * filled from the strongest cuts that are left. Too few cuts for the length of
 * the episode means it has no breaks at all.
 *
 * @param {Range[]} black
 * @param {Range[]} silence
 * @param {number} duration seconds
 * @param {typeof DEFAULT_RULES} [rules]
 * @returns {number[]} break times in seconds, in order
 */
function findBreaks(black, silence, duration, rules = DEFAULT_RULES) {
  const lastUsable = duration - rules.edgeSeconds;
  if (!(duration > 0) || lastUsable <= rules.edgeSeconds) return [];

  /** @type {{ at: number, length: number }[]} */
  const cuts = [];
  for (const blackRange of black) {
    for (const quiet of silence) {
      const from = Math.max(blackRange.start, quiet.start);
      const to = Math.min(blackRange.end, quiet.end);
      const length = to - from;
      if (length < rules.minOverlapSeconds) continue;
      const at = (from + to) / 2;
      if (at < rules.edgeSeconds || at > lastUsable) continue;
      cuts.push({ at, length });
    }
  }
  // Strongest first, so the strongest cut in a neighbourhood is the one kept.
  cuts.sort((a, b) => b.length - a.length || a.at - b.at);

  /** @type {{ at: number, length: number }[]} */
  const pool = [];
  for (const cut of cuts) {
    if (pool.every((kept) => Math.abs(kept.at - cut.at) >= rules.minSpacingSeconds)) pool.push(cut);
  }
  if (pool.length < Math.ceil(duration / rules.maxSecondsPerBreak)) return [];
  if (pool.length <= rules.maxBreaks) return sortedTimes(pool);

  const fits = (/** @type {{ at: number }} */ cut, /** @type {{ at: number }[]} */ chosen) =>
    chosen.every((kept) => Math.abs(kept.at - cut.at) >= rules.minSpacingSeconds);
  const stride = (lastUsable - rules.edgeSeconds) / rules.maxBreaks;
  /** @type {{ at: number, length: number }[]} */
  const chosen = [];
  for (let i = 0; i < rules.maxBreaks; i++) {
    const from = rules.edgeSeconds + i * stride;
    const to = from + stride;
    const best = pool.find((cut) => cut.at >= from && cut.at < to && fits(cut, chosen));
    if (best) chosen.push(best);
  }
  for (const cut of pool) {
    if (chosen.length >= rules.maxBreaks) break;
    if (!chosen.includes(cut) && fits(cut, chosen)) chosen.push(cut);
  }
  return sortedTimes(chosen);
}

/** @param {{ at: number }[]} cuts */
function sortedTimes(cuts) {
  return cuts.map((cut) => round2(cut.at)).sort((a, b) => a - b);
}

/**
 * The ffmpeg arguments. The file is one element of the array, never a shell
 * string. The picture and the sound are two outputs of one run, so the file
 * is read once.
 *
 * @param {string} file absolute path
 * @returns {string[]}
 */
function scanArgs(file) {
  return [
    '-nostdin', '-hide_banner', '-nostats', '-threads', String(SCAN_THREADS),
    '-i', file,
    // `?` makes a missing stream optional rather than an error (an audio-only file has no picture).
    '-map', '0:v:0?', '-vf', `fps=${SCAN_FPS},scale=${SCAN_WIDTH}:-2,blackdetect=d=${MIN_RUN_SECONDS}`, '-an', '-f', 'null', '-',
    // Mono is enough to hear silence, and it is less work than the full mix.
    '-map', '0:a:0?', '-ac', '1', '-af', `silencedetect=noise=${SILENCE_DB}dB:d=${MIN_RUN_SECONDS}`, '-vn', '-f', 'null', '-',
  ];
}

/** @returns {Error} */
function cancelledError() {
  const err = new Error('The scan was cancelled.');
  err.name = 'AbortError';
  return err;
}

/**
 * Runs ffmpeg on one file and resolves with its stderr. Below-normal priority,
 * a timeout, and cancellation through the signal (which kills the process).
 *
 * @param {string} exe path to ffmpeg
 * @param {string} file absolute path
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
function runFfmpeg(exe, file, { signal, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelledError());
    const child = spawn(exe, scanArgs(file), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (child.pid) {
      // Below normal, so playback and Plex win the processor when they need it.
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* the scan still works at normal priority */ }
    }

    let report = '';
    /** @type {Error | null} */
    let failure = null;
    /** @param {Error} err */
    const fail = (err) => {
      if (failure) return;
      failure = err;
      child.kill();
    };
    const timer = setTimeout(() => fail(new AppError(504, 'The scan of this file took too long and was stopped.')), timeoutMs);
    const onAbort = () => fail(cancelledError());
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (/** @type {string} */ chunk) => {
      report += chunk;
      if (report.length > MAX_REPORT_BYTES) fail(new AppError(422, 'ffmpeg reported too many errors. The file may be damaged.'));
    });
    child.on('error', (err) => {
      finish();
      reject(new AppError(503, 'ffmpeg could not be started.', { cause: err }));
    });
    child.on('close', (code) => {
      finish();
      if (failure) return reject(failure);
      // A non-zero exit can mean part of the file was not read, so the answer is not trusted.
      if (code !== 0) return reject(new AppError(422, 'ffmpeg could not read this file.'));
      resolve(report);
    });
  });
}

/**
 * Jellyfin's bundled ffmpeg, if Jellyfin is installed. Same place as ffprobe
 * (see audioProbe.js).
 * @param {string} [override]
 * @returns {string | null}
 */
function findFfmpeg(override) {
  const candidates = [override, path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Jellyfin', 'Server', 'ffmpeg.exe'), '/usr/lib/jellyfin-ffmpeg/ffmpeg'];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

/**
 * A stable key for an episode: a hash of its full path. The size and time
 * stored next to it say whether the file has changed since.
 * @param {string} file absolute path
 */
function fileId(file) {
  const resolved = path.resolve(file);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, ID_LENGTH);
}

/**
 * Scans episodes for ad breaks, one at a time, and keeps the results in a JSON
 * file. A file whose id, size and modified time match a saved scan is answered
 * from the file. The file is written to a temporary name and renamed over the
 * real one; a corrupt file is set aside and the scans start again.
 *
 * @param {{
 *   ffmpeg: string | null,
 *   storeFile: string,
 *   rules?: typeof DEFAULT_RULES,
 *   now?: () => number,
 *   logger?: import('./logger').Logger,
 *   scan?: typeof runFfmpeg,
 * }} options
 */
function createAdBreakScanner({ ffmpeg, storeFile, rules = DEFAULT_RULES, now = Date.now, logger, scan = runFfmpeg }) {
  /** @type {Map<string, ScanRecord> | null} */
  let records = null;
  /** One scan at a time: each one reads a whole episode. @type {Promise<unknown>} */
  let queue = Promise.resolve();

  /** Read once: a second read that ended later would undo a change made in between. @type {Promise<unknown> | undefined} */
  let reading;
  async function load() {
    reading ??= read();
    await reading;
    return /** @type {Map<string, ScanRecord>} */ (records);
  }

  async function read() {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(storeFile, 'utf8'));
      const items = parsed && typeof parsed.items === 'object' && parsed.items ? parsed.items : {};
      records = new Map(Object.entries(items));
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') {
        logger?.warn('ad break store unreadable, starting empty', { error: String(err?.message || err) });
        await fs.promises.rename(storeFile, `${storeFile}.corrupt-${now()}`).catch(() => undefined);
      }
      records = new Map();
    }
  }

  /** @param {Map<string, ScanRecord>} map */
  async function save(map) {
    const body = JSON.stringify({ version: STORE_VERSION, items: Object.fromEntries(map) }, null, 2);
    await saveFile(storeFile, body);
  }

  /**
   * @param {string} file
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<ScanResult>}
   */
  async function scanOne(file, signal) {
    if (signal?.aborted) throw cancelledError();
    if (!path.isAbsolute(file)) throw new AppError(400, 'Give the full path of the episode.');
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      throw new AppError(404, 'That file was not found.');
    }
    if (!stat.isFile()) throw new AppError(400, 'That is not a file.');

    const id = fileId(file);
    const map = await load();
    const saved = map.get(id);
    if (saved && saved.version === SCAN_VERSION && saved.size === stat.size && saved.modified === stat.mtimeMs) {
      // Chosen again from the saved stretches, so a change to the rules needs no new scan.
      const breaks = findBreaks(saved.black, saved.silence, saved.duration, rules);
      return { record: { ...saved, breaks, status: breaks.length ? 'found' : 'none found' }, cached: true };
    }
    if (!ffmpeg) throw new AppError(503, 'Finding ad breaks needs ffmpeg, which comes with Jellyfin. Jellyfin was not found on this PC.');

    const report = parseReport(await scan(ffmpeg, file, { signal }));
    if (!(report.duration > 0)) throw new AppError(422, 'ffmpeg could not read the length of this file.');
    const breaks = findBreaks(report.black, report.silence, report.duration, rules);
    // The stat is taken before the scan, so a file changed during it is scanned again next time.
    /** @type {ScanRecord} */
    const record = {
      size: stat.size, modified: stat.mtimeMs, version: SCAN_VERSION, scannedAt: now(),
      duration: report.duration, status: breaks.length ? 'found' : 'none found', breaks,
      black: report.black, silence: report.silence,
    };
    map.set(id, record);
    await save(map);
    logger?.info('scanned an episode for ad breaks', { breaks: breaks.length, duration: Math.round(report.duration) });
    return { record, cached: false };
  }

  /**
   * The ad breaks for one episode: from the saved scan when the file is
   * unchanged, otherwise a new scan.
   *
   * @param {string} file absolute path
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<ScanResult>}
   */
  function scanEpisode(file, { signal } = {}) {
    const run = queue.then(() => scanOne(file, signal));
    queue = run.catch(() => undefined);
    return run;
  }

  /**
   * The breaks of an episode that was scanned before, or null. Never scans.
   * @param {string} file absolute path
   */
  async function savedBreaks(file) {
    const record = (await load()).get(fileId(file));
    if (!record || record.version !== SCAN_VERSION) return null;
    return findBreaks(record.black, record.silence, record.duration, rules);
  }

  return { scanEpisode, saved: savedBreaks };
}

module.exports = {
  DEFAULT_RULES,
  SCAN_VERSION,
  createAdBreakScanner,
  fileId,
  findBreaks,
  findFfmpeg,
  parseReport,
  runFfmpeg,
  scanArgs,
};
