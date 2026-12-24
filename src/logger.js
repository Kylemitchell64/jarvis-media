'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEVELS = /** @type {const} */ ({ debug: 10, info: 20, warn: 30, error: 40 });
const MAX_LOG_BYTES = 2 * 1024 * 1024;

/** Strip anything that looks like a credential before it reaches a log line. */
const SECRET_PATTERNS = [
  /(api_key=)[^&\s"']+/gi,
  /(X-Plex-Token[=:]\s*)[^&\s"']+/gi,
  /(ntfy\.sh\/)[A-Za-z0-9_-]+/gi,
  /("?pin"?\s*[:=]\s*"?)[^",}\s]+/gi,
  /([?&](?:[a-z_]*api_?key|api-key|passkey|authkey|torrent_pass|token|access_token)=)[^&\s"']+/gi,
  /(Authorization:\s*\S+\s+)[^\s"']+/gi,
];

/** @param {string} line */
function redact(line) {
  return SECRET_PATTERNS.reduce((out, pattern) => out.replace(pattern, '$1[redacted]'), line);
}

/**
 * @typedef {object} Logger
 * @property {(message: string, fields?: Record<string, unknown>) => void} debug
 * @property {(message: string, fields?: Record<string, unknown>) => void} info
 * @property {(message: string, fields?: Record<string, unknown>) => void} warn
 * @property {(message: string, fields?: Record<string, unknown>) => void} error
 */

/**
 * One-line-per-event logger: `time LEVEL message {"field":"value"}`.
 * Writes to stdout and, when `file` is given, appends to that file. The server
 * is started hidden at login, so the file is the only place errors can be read.
 *
 * @param {{ level?: keyof typeof LEVELS, file?: string, stdout?: boolean }} [options]
 * @returns {Logger}
 */
function createLogger({ level = 'info', file, stdout = true } = {}) {
  const threshold = LEVELS[level];

  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Keep one previous file so a crash loop cannot fill the disk.
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch {
      file = undefined; // logging must never stop the server from starting
    }
  }

  /**
   * @param {keyof typeof LEVELS} name
   * @param {string} message
   * @param {Record<string, unknown>} [fields]
   */
  const write = (name, message, fields) => {
    if (LEVELS[name] < threshold) return;
    const suffix = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    const line = redact(`${new Date().toISOString()} ${name.toUpperCase().padEnd(5)} ${message}${suffix}`);
    if (stdout) (name === 'error' || name === 'warn' ? console.error : console.log)(line);
    if (file) fs.appendFile(file, `${line}\n`, () => undefined);
  };

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}

/** A logger that discards everything; used by tests. */
const silentLogger = createLogger({ stdout: false });

/** How much of the end of the log file /api/logs reads. */
const TAIL_BYTES = 256 * 1024;

/**
 * The last lines of a log file, oldest first, redacted again in case an older
 * line was written before a pattern was added.
 * @param {string} file
 * @param {{ lines: number, warningsOnly?: boolean }} options
 * @returns {Promise<string[]>}
 */
async function readLogTail(file, { lines, warningsOnly = false }) {
  const newest = await tailOf(file, warningsOnly);
  // Just rotated: the lines before that are in the older file.
  const older = newest.length < lines ? await tailOf(`${file}.1`, warningsOnly) : [];
  return [...older, ...newest].slice(-lines).map(redact);
}

/** @param {string} file @param {boolean} warningsOnly @returns {Promise<string[]>} */
async function tailOf(file, warningsOnly) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (/** @type {any} */ err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let all = buffer.toString('utf8').split(/\r?\n/).filter(Boolean);
    if (start > 0) all = all.slice(1); // the first line was cut in half
    if (warningsOnly) all = all.filter((line) => / (WARN|ERROR) /.test(line.slice(0, 32)));
    return all;
  } finally {
    await handle.close();
  }
}

module.exports = { createLogger, silentLogger, redact, readLogTail };
