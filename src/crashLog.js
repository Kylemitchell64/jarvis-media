'use strict';

/**
 * Crash tracker. When the server dies on an uncaught error it appends one
 * line to data/crashes.jsonl (synchronously: the process is about to exit),
 * and the next start tells the owner. A crash outside JavaScript (power
 * loss, the process being killed) leaves no line; the log shows the gap.
 */

const fs = require('node:fs');
const { redact } = require('./logger');
const { replaceFile } = require('./replaceFile');

const MAX_KEPT = 50;
const MAX_MESSAGE = 300;

/**
 * @typedef {{ at: string, message: string, where: string, reported?: boolean }} Crash
 */

/** @param {string} file @returns {Crash[]} */
function readCrashes(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  /** @type {Crash[]} */
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      if (typeof c?.at === 'string' && typeof c?.message === 'string') out.push(c);
    } catch { /* a line cut short by the crash itself */ }
  }
  return out.slice(-MAX_KEPT);
}

/** @param {string} file @param {Crash[]} crashes */
function writeCrashes(file, crashes) {
  replaceFile(file, crashes.slice(-MAX_KEPT).map((c) => JSON.stringify(c)).join('\n') + (crashes.length ? '\n' : ''));
}

/**
 * Record a crash. Never throws: it runs while the process is going down.
 * @param {string} file
 * @param {unknown} err
 * @param {() => number} [now]
 */
function recordCrash(file, err, now = Date.now) {
  try {
    const e = /** @type {any} */ (err);
    const message = redact(String(e?.message || e || 'unknown error')).split('\n')[0].slice(0, MAX_MESSAGE);
    // The first stack frame in our own code says where; node internals do not help.
    const frame = String(e?.stack || '').split('\n').find((l) => /\bat\b/.test(l) && !/node:internal|node_modules/.test(l)) || '';
    const where = redact(frame.trim().replace(/^at\s+/, '').replace(/.*[\\/](src|server\.js)/, '$1')).slice(0, 200);
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date(now()).toISOString(), message, where })}\n`);
  } catch { /* nothing more can be done */ }
}

/**
 * At start: tell the owner about crashes not reported yet, then mark them.
 * @param {string} file
 * @param {{ send: (message: string, options?: any) => Promise<boolean> }} notifier
 */
async function reportCrashes(file, notifier) {
  const crashes = readCrashes(file);
  const fresh = crashes.filter((c) => !c.reported);
  if (!fresh.length) return 0;
  const last = fresh[fresh.length - 1];
  const more = fresh.length > 1 ? ` (${fresh.length} crashes since the last start)` : '';
  await notifier.send(`Jarvis restarted after a crash${more}: ${last.message}`, { level: 'warning', audience: 'owner', summary: 'Jarvis crashed and restarted' });
  writeCrashes(file, crashes.map((c) => ({ ...c, reported: true })));
  return fresh.length;
}

/**
 * Crashes in the last `days` days, newest first.
 * @param {string} file @param {number} days @param {() => number} [now]
 */
function recentCrashes(file, days, now = Date.now) {
  const since = now() - days * 24 * 60 * 60 * 1000;
  return readCrashes(file).filter((c) => Date.parse(c.at) >= since).reverse()
    .map(({ at, message, where }) => ({ at, message, where }));
}

module.exports = { recordCrash, reportCrashes, recentCrashes, readCrashes };
