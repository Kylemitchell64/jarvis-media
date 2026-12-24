'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

/** Rotate at this size; one older file is kept. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LIST = 500;
/** Request body fields worth recording. PINs, links and tokens are never among them. */
const DETAIL_FIELDS = ['title', 'name', 'type', 'mediaType', 'id', 'tmdbId', 'key', 'season', 'hash', 'hashes', 'label', 'stopSeedingWhenDone', 'deleteFiles', 'approve'];
const MAX_DETAIL_LENGTH = 200;
/** Refused requests of one device written down in full per minute. More are only counted, or they would push everything else out of the file. */
const REFUSED_PER_MINUTE = 30;
const MINUTE_MS = 60 * 1000;

/**
 * @typedef {object} AuditEntry
 * @property {string} at ISO time
 * @property {string} user
 * @property {string} name
 * @property {string} role
 * @property {string} via
 * @property {string} method
 * @property {string} path
 * @property {number} status
 * @property {Record<string, unknown>} [details]
 * @property {boolean} [left] the caller was gone before the answer, so the status is 0: not known
 */

/** @param {unknown} body */
function details(body) {
  if (!body || typeof body !== 'object') return undefined;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const field of DETAIL_FIELDS) {
    const value = /** @type {Record<string, unknown>} */ (body)[field];
    if (value === undefined) continue;
    out[field] = typeof value === 'string' ? value.slice(0, MAX_DETAIL_LENGTH)
      : Array.isArray(value) ? value.slice(0, 20).map((v) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 64) : '?')) // String() throws on an object with its own toString
      : typeof value === 'number' || typeof value === 'boolean' ? value
      : undefined;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Who changed what: one JSON line per request that changes something.
 * Appends are serialised; the file rotates at 5 MB.
 *
 * @param {{ file: string, now?: () => number, logger?: import('./logger').Logger }} options
 */
function createAudit({ file, now = Date.now, logger }) {
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  /** @param {AuditEntry} entry */
  function append(entry) {
    const write = async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const size = await fs.stat(file).then((s) => s.size, () => 0);
      if (size > MAX_FILE_BYTES) await fs.rename(file, `${file}.1`).catch(() => undefined);
      await fs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
    };
    queue = queue.then(write, write).catch((err) => logger?.warn('audit log write failed', { error: String(err?.message || err) }));
    return queue;
  }

  /** @param {import('./access').User | undefined} user */
  const who = (user) => ({ user: user?.id || 'unknown', name: user?.name || '', role: user?.role || '', via: user?.via || '' });

  /** Refused requests in this minute, by device: one must not hide what another tried. @type {Map<string, { count: number, user?: import('./access').User }>} */
  const refused = new Map();
  /** @type {NodeJS.Timeout | null} */
  let minute = null;
  /** Whether to write a refused request down. @param {import('./access').User | undefined} user */
  function roomForRefused(user) {
    minute ??= setTimeout(() => {
      minute = null;
      for (const { count, user: whose } of refused.values()) {
        const more = count - REFUSED_PER_MINUTE;
        if (more > 0) append({ at: new Date(now()).toISOString(), ...who(whose), method: 'POST', path: '/api', status: 429, details: { title: `${more} more refused requests` } });
      }
      refused.clear();
    }, MINUTE_MS).unref();
    const device = user?.clientKey || 'unknown';
    const entry = refused.get(device) || { count: 0, user };
    entry.count += 1;
    refused.set(device, entry);
    return entry.count <= REFUSED_PER_MINUTE;
  }

  return {
    /** Resolves once every entry recorded so far is on disk. */
    idle() {
      return queue.then(() => undefined);
    },

    /**
     * Record every request under /api that is not a read, once it has an answer.
     * Mount after the identity middleware.
     * @returns {import('express').RequestHandler}
     */
    middleware() {
      return (req, res, next) => {
        if (['GET', 'HEAD', 'OPTIONS', 'PROPFIND'].includes(req.method)) return next();
        const record = (/** @type {boolean} */ left) => {
          /** @type {import('./access').User | undefined} */
          const user = res.locals.user;
          if (!left && res.statusCode >= 400 && !roomForRefused(user)) return;
          append({
            at: new Date(now()).toISOString(),
            ...who(user),
            method: req.method,
            path: (req.baseUrl + req.path).slice(0, MAX_DETAIL_LENGTH),
            status: left ? 0 : res.statusCode, // 0: not known, and it may still be refused
            details: details(req.body),
            ...(left ? { left } : {}),
          });
        };
        res.on('finish', () => record(false));
        // A phone that locks or loses the network: the change goes on without it.
        res.on('close', () => { if (!res.writableFinished) record(true); });
        next();
      };
    },

    /**
     * Newest first.
     * @param {number} [limit]
     * @returns {Promise<AuditEntry[]>}
     */
    async list(limit = 200) {
      await queue;
      const wanted = Math.min(limit, MAX_LIST);
      const read = async (/** @type {string} */ from) => (await fs.readFile(from, 'utf8').catch(() => '')).split('\n').filter(Boolean);
      let lines = await read(file);
      if (lines.length < wanted) lines = [...await read(`${file}.1`), ...lines]; // just rotated
      lines = lines.slice(-wanted);
      /** @type {AuditEntry[]} */
      const entries = [];
      for (const line of lines.reverse()) {
        try {
          entries.push(JSON.parse(line));
        } catch {
          // A torn last line after a crash: skip it.
        }
      }
      return entries;
    },
  };
}

module.exports = { createAudit, details };
