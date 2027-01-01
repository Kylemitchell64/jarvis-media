'use strict';

/**
 * This computer's own data, for another of the owner's computers to keep
 * (keptCopies.js): lists and history from data/, go links, and Plex's library
 * database, which holds what was watched.
 *
 * Only what is named here is ever in it, so a new file is left out until
 * somebody decides. Deliberately out: the config, access tokens, Tailscale's
 * keys, and seen-links.json (a link can carry a search site's key).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');

const DATA_FILES = ['watchlist.json', 'ratings.json', 'plex-ratings.json', 'requests.json', 'notifications.json', 'download-titles.json', 'device-titles.json', 'plex-scanned.json', 'ad-breaks.json', 'livetv.json', 'holidays.json'];
/** One folder per person: My List and the Library choice. */
const PEOPLE = 'users';
const PLEX_DATABASES = ['com.plexapp.plugins.library.db', 'com.plexapp.plugins.library.blobs.db'];
/** Asking again within this time gets the same snapshot, so a retry does not copy everything anew. */
const FRESH_MS = 10 * 60 * 1000;

/** Where Plex keeps its databases. On Linux they belong to Plex's own account and usually cannot be read. */
const PLEX_DIR = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || '', 'Plex Media Server', 'Plug-in Support', 'Databases')
  : '/var/lib/plexmediaserver/Library/Application Support/Plex Media Server/Plug-in Support/Databases';

/** @typedef {{ path: string, size: number, sha256: string }} SnapshotFile */
/** @typedef {{ id: string, at: string, files: SnapshotFile[], missing: string[] }} Manifest */

/** @param {string} file @returns {Promise<string>} */
async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Copy a database that is in use, complete and as one file. @param {string} from @param {string} to */
async function copyDatabase(from, to) {
  // Loaded here: Node 22 prints a warning the first time.
  const { DatabaseSync, backup } = require('node:sqlite');
  await fsp.mkdir(path.dirname(to), { recursive: true });
  const live = new DatabaseSync(from, { readOnly: true });
  try {
    await backup(live, to);
  } finally {
    live.close();
  }
  const copy = new DatabaseSync(to);
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
  } finally {
    copy.close();
  }
}

/**
 * @param {object} deps
 * @param {string} deps.dataDir
 * @param {string} deps.workDir a folder of its own, emptied for each snapshot
 * @param {string} [deps.plexDir]
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 */
function createSnapshot({ dataDir, workDir, plexDir = PLEX_DIR, logger, now = Date.now }) {
  /** @type {{ at: number, manifest: Manifest, dir: string } | null} */
  let last = null;
  /** @type {Promise<Manifest> | null} */
  let making = null;

  async function make() {
    const id = crypto.randomBytes(8).toString('hex');
    const dir = path.join(workDir, id);
    last = null;
    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    /** @type {string[]} */
    const names = [];
    /** @type {string[]} */
    const missing = [];

    /** @param {string} name with forward slashes */
    const plain = async (name) => {
      const to = path.join(dir, name);
      await fsp.mkdir(path.dirname(to), { recursive: true });
      try {
        await fsp.copyFile(path.join(dataDir, ...name.split('/').slice(1)), to);
        names.push(name);
      } catch (/** @type {any} */ err) {
        if (err.code !== 'ENOENT') throw err; // not every install has every list
      }
    };
    /** @param {string} label @param {string} from @param {string} name */
    const database = async (label, from, name) => {
      try {
        await fsp.access(from, fs.constants.R_OK);
        await copyDatabase(from, path.join(dir, name));
        names.push(name);
      } catch (/** @type {any} */ err) {
        if (!missing.includes(label)) missing.push(label);
        if (err.code !== 'ENOENT') logger.warn('a database could not be copied for the other computer', { database: label, error: String(err?.code || err?.message || err) });
      }
    };

    for (const name of DATA_FILES) await plain(`data/${name}`);
    const people = await fsp.readdir(path.join(dataDir, PEOPLE), { withFileTypes: true }).catch(() => []);
    for (const person of people.filter((p) => p.isDirectory())) {
      const files = await fsp.readdir(path.join(dataDir, PEOPLE, person.name));
      for (const f of files.filter((n) => n.endsWith('.json'))) await plain(`data/${PEOPLE}/${person.name}/${f}`);
    }
    await database('go links', path.join(dataDir, 'golinks', 'links.db'), 'data/golinks/links.db');
    for (const name of PLEX_DATABASES) await database('Plex', path.join(plexDir, name), `plex/${name}`);

    const files = await Promise.all(names.map(async (name) => {
      const file = path.join(dir, name);
      return { path: name, size: (await fsp.stat(file)).size, sha256: await sha256(file) };
    }));
    const manifest = { id, at: new Date(now()).toISOString(), files, missing };
    last = { at: now(), manifest, dir };
    return manifest;
  }

  return {
    /** What is in it. Makes a new one unless the last is still fresh. */
    async manifest() {
      if (last && now() - last.at < FRESH_MS) return last.manifest;
      making ??= make().finally(() => { making = null; });
      return making;
    },

    /** Where to read one file from, by its place in the manifest. @param {string} id @param {number} index */
    file(id, index) {
      const entry = last?.manifest.id === id ? last.manifest.files[index] : undefined;
      if (!last || !entry) throw new AppError(404, 'That copy is no longer here. Start again.');
      return { root: last.dir, name: entry.path };
    },
  };
}

module.exports = { createSnapshot, sha256 };
