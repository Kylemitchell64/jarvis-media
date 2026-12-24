'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');
const { saveFile } = require('./replaceFile');
const { HOUSEHOLD } = require('./access');

/** Where the Library tab reads from. Plex is the default, as it always was. */
const LIBRARY_SOURCES = ['plex', 'jellyfin'];
const FILE_VERSION = 1;

/** @param {string} value */
const folderOf = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);

/**
 * Personal settings: one small JSON file per person, stored where My List is
 * (the household's in data/prefs.json; a Tailscale user's beside their
 * watchlist.json). Writes are serialised and atomic, as the watchlist's are.
 *
 * @param {{ dataDir: string, logger?: import('./logger').Logger }} options
 */
function createPrefs({ dataDir, logger }) {
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  /** @param {import('./access').User} user */
  function fileFor(user) {
    if (user.login) return path.join(dataDir, 'users', folderOf(user.login), 'prefs.json');
    if (user.id === HOUSEHOLD) return path.join(dataDir, 'prefs.json');
    return path.join(dataDir, 'users', folderOf(user.id), 'prefs.json');
  }

  /** @param {string} file @returns {Promise<Record<string, unknown>>} */
  async function read(file) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (/** @type {any} */ err) {
      // A missing file is the default; an unreadable one is logged and read as the default.
      if (err?.code !== 'ENOENT') logger?.warn('preferences file unreadable, using the defaults', { error: String(err?.message || err) });
      return {};
    }
  }

  return {
    /** @param {import('./access').User} user */
    async get(user) {
      const stored = await read(fileFor(user));
      return { library: stored.library === 'jellyfin' ? 'jellyfin' : 'plex' };
    },

    /**
     * @param {import('./access').User} user
     * @param {unknown} library
     */
    setLibrary(user, library) {
      if (typeof library !== 'string' || !LIBRARY_SOURCES.includes(library)) {
        throw new AppError(400, 'library must be "plex" or "jellyfin"');
      }
      const file = fileFor(user);
      const result = queue.then(async () => {
        const stored = await read(file);
        const next = { version: FILE_VERSION, ...stored, library };
        await saveFile(file, JSON.stringify(next, null, 2));
        return { library };
      });
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

module.exports = { createPrefs, LIBRARY_SOURCES };
