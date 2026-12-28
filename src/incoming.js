'use strict';

/**
 * Titles that another of the owner's computers sends here to keep (backups.js).
 * It only says which file it has; this computer fetches it from that computer's
 * shared folders (share.js), puts it in its own library folder and compares it.
 * The same question asked again answers how far it is.
 */

const express = require('express');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');
const { sizeOf, writeChecked } = require('./fileCopy');
const { route } = require('./security');
const { SHARED_FILE, safeName } = require('./share');

const GB = 1024 ** 3;
/** Players and Plex pass over a folder that starts with a dot. */
const FOLDER = '.jarvis-incoming';
/** The other computer went off halfway. */
const SILENT_MS = 60 * 1000;
const MAX_DEPTH = 8;

/**
 * @param {object} deps
 * @param {Pick<ReturnType<typeof import('./computers').createComputers>, 'callerOf' | 'sharedFile'>} deps.computers
 * @param {(kind: 'movie' | 'tv') => Promise<string | null>} deps.folderFor this computer's own library folder
 * @param {(folder: string) => Promise<{ free: number }>} deps.space
 * @param {() => number} deps.keepFreeGB
 * @param {(folder: string, reason: string) => Promise<unknown>} deps.scanFolder
 * @param {import('./logger').Logger} [deps.logger]
 */
function createIncoming({ computers, folderFor, space, keepFreeGB, scanFolder, logger }) {
  /** One at a time. @type {{ key: string, state: 'copying' | 'done' | 'failed', error: string } | null} */
  let job = null;
  /** @type {Promise<void>} */
  let running = Promise.resolve();

  /** @param {string} id @param {string[]} share @param {string} root @param {string} to @param {number} size */
  async function fetchFile(id, share, root, to, size) {
    const temp = path.join(root, FOLDER, 'incoming.part');
    const stop = new AbortController();
    /** @type {NodeJS.Timeout | undefined} */
    let silent;
    const heard = () => {
      clearTimeout(silent);
      silent = setTimeout(() => stop.abort(new Error('the other computer went quiet')), SILENT_MS);
    };
    try {
      await fsp.mkdir(path.dirname(temp), { recursive: true });
      const body = await computers.sharedFile(id, share, stop.signal);
      let got = 0;
      await writeChecked(temp, async (write) => {
        heard();
        for await (const piece of /** @type {any} */ (body)) {
          got += piece.length;
          if (got > size) throw new Error('the file is longer than was said');
          clearTimeout(silent); // a slow drive here is not a silent computer there
          await write(piece);
          heard();
        }
        clearTimeout(silent);
      });
      if (got !== size) throw new Error('the file did not arrive whole');
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(temp, to);
    } finally {
      clearTimeout(silent);
      stop.abort();
      await fsp.rm(path.dirname(temp), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** @param {{ id: string, name: string }} from @param {any} body */
  async function ask(from, body) {
    const { kind, path: parts, share, size } = body || {};
    const fine = (/** @type {unknown} */ list) => Array.isArray(list) && list.length > 0 && list.length <= MAX_DEPTH
      && list.every((p) => typeof p === 'string' && p.length <= 255 && safeName(p)) && SHARED_FILE.test(list[list.length - 1]);
    if (!['movie', 'tv'].includes(kind) || !fine(parts) || !fine(share) || !Number.isSafeInteger(size) || size <= 0) throw new AppError(400, 'That is not a file for a library');
    const key = JSON.stringify([from.id, kind, parts, size]);
    if (job?.key === key) {
      const { state, error } = job;
      if (state !== 'copying') job = null;
      return { state, error };
    }
    if (job?.state === 'copying') return { state: 'waiting' };
    const root = await folderFor(kind);
    if (!root) throw new AppError(409, 'There is no library folder for it');
    const library = path.resolve(root);
    const to = path.resolve(library, ...parts);
    // safeName() refuses ".." already; this holds whatever it lets through.
    if (!to.startsWith(library.endsWith(path.sep) ? library : library + path.sep)) throw new AppError(400, 'That is not a file for a library');
    const there = await sizeOf(to);
    if (there !== null) {
      if (there === size) return { state: 'done' };
      throw new AppError(409, 'Another file of that name is there already');
    }
    if ((await space(root)).free - size < keepFreeGB() * GB) throw new AppError(507, 'Not enough free space');
    // Another question may have come meanwhile.
    if (/** @type {any} */ (job)?.state === 'copying') return { state: 'waiting' };
    /** @type {NonNullable<typeof job>} */
    const mine = { key, state: 'copying', error: '' };
    job = mine;
    running = fetchFile(from.id, share, root, to, size).then(async () => {
      mine.state = 'done';
      logger?.info('kept a file for another computer', { from: from.name, file: parts[parts.length - 1] });
      await scanFolder(path.dirname(to), `sent by ${from.name}`).catch(() => undefined);
    }, (err) => {
      mine.state = 'failed';
      mine.error = String(err?.message || err).slice(0, 200);
      logger?.warn('could not keep a file for another computer', { from: from.name, error: mine.error });
    });
    return { state: 'copying' };
  }

  const router = express.Router();
  router.post('/computers/fetch-file', route(async (req, res) => {
    const from = await computers.callerOf(req, res.locals.user);
    if (!from) throw new AppError(403, 'Only the owner\'s other computers can send files here.');
    res.json(await ask(from, req.body));
  }));

  return { router, ask, /** For tests. */ settled: () => running };
}

module.exports = { createIncoming };
