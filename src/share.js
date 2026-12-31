'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');

/**
 * This computer's library folders, read-only, for the owner's other computers
 * (docs/DEVICES.md). Which folders exist comes from Plex, never from a request,
 * and only video and subtitle files in them can be seen. The main server may also
 * have such files deleted (computers.js checks who asks).
 */

const SHARED_FILE = /\.(mkv|mp4|m4v|avi|mov|wmv|mpg|mpeg|ts|m2ts|webm|srt|ass|ssa|sub|idx|vtt)$/i;
const SUBTITLE = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
/** A caption file as it was before captions.js cleaned it. Players and Plex go by the ending, so none reads it. */
const KEPT = /\.jarvis-original(-\d+)?$/;
/** Another computer reading a file is most likely playing it, and asks for the next piece within this time. */
const READING_MS = 2 * 60 * 1000;
const FOLDERS_MS = 60 * 1000;
/** Where other computers' folders are mounted. Sharing them again would go round in circles. */
const MOUNTS = /^\/(mnt|media)\/jarvis\//;
/** Not allowed in a name: separators, Windows streams (file.mkv:x), control characters. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\\/:\u0000-\u001f\u007f]/;

/** @typedef {{ name: string, folder: boolean, size: number, modified: Date }} Entry */

/** Hidden names, "..", and names Windows would quietly change (a dot or space at the end) are out. @param {string} name */
const safeName = (name) => Boolean(name) && !UNSAFE.test(name) && !name.startsWith('.') && !/[. ]$/.test(name);

const notShared = () => new AppError(404, 'Not found');

/**
 * @param {object} deps
 * @param {() => Promise<{ type: string, paths: string[] }[]>} deps.sections Plex's libraries
 * @param {() => number} [deps.now]
 */
function createShare({ sections, now = Date.now }) {
  /** @type {{ at: number, folders: Map<string, string> } | null} */
  let known = null;
  let reading = 0;
  let readAt = -Infinity;

  /** Share name (movies, tv, movies-2) to folder. The last answer is kept while Plex is down. */
  async function folders() {
    if (known && now() - known.at < FOLDERS_MS) return known.folders;
    let list;
    try {
      list = await sections();
    } catch (err) {
      if (known) return known.folders;
      throw err;
    }
    /** @type {Map<string, string>} */
    const found = new Map();
    for (const [type, name] of [['movie', 'movies'], ['show', 'tv']]) {
      const paths = list.filter((s) => s.type === type).flatMap((s) => s.paths).filter((p) => !MOUNTS.test(p));
      [...new Set(paths)].forEach((p, i) => found.set(i ? `${name}-${i + 1}` : name, p));
    }
    known = { at: now(), folders: found };
    return found;
  }

  /**
   * The real place of a shared path. Links that lead out of the folder count as missing.
   * @param {string[]} parts share name, then folders and a file
   */
  async function locate(parts) {
    const [share, ...rest] = parts;
    const base = (await folders()).get(share);
    if (!base || !rest.every(safeName)) throw notShared();
    // The library folder itself missing means a drive is unplugged, not that its titles were deleted.
    const root = await fs.realpath(base).catch(() => { throw new AppError(503, 'That folder cannot be read right now.'); });
    try {
      const full = await fs.realpath(path.join(root, ...rest));
      const inside = path.relative(root, full);
      if (inside.startsWith('..') || path.isAbsolute(inside)) throw notShared();
      const stat = await fs.stat(full);
      if (!stat.isDirectory() && !(stat.isFile() && SHARED_FILE.test(full))) throw notShared();
      return { root, inside, full, stat };
    } catch (/** @type {any} */ err) {
      if (err instanceof AppError) throw err;
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw notShared();
      throw new AppError(503, 'That folder cannot be read right now.');
    }
  }

  return {
    /** @param {string[]} parts @returns {Promise<Entry>} */
    async entry(parts) {
      if (!parts.length) return { name: '', folder: true, size: 0, modified: new Date(0) };
      const { stat } = await locate(parts);
      return { name: parts[parts.length - 1], folder: stat.isDirectory(), size: stat.size, modified: stat.mtime };
    },

    /** What a folder holds. Links are left out. @param {string[]} parts @returns {Promise<Entry[]>} */
    async list(parts) {
      if (!parts.length) return Promise.all([...(await folders()).keys()].map((name) => this.entry([name])));
      const { full } = await locate(parts);
      const items = (await fs.readdir(full, { withFileTypes: true }))
        .filter((d) => safeName(d.name) && (d.isDirectory() || (d.isFile() && SHARED_FILE.test(d.name))));
      const entries = await Promise.all(items.map(async (d) => {
        const stat = await fs.stat(path.join(full, d.name)).catch((err) => {
          if (err.code === 'ENOENT') return null; // gone since the listing
          throw new AppError(503, 'That folder cannot be read right now.'); // never a shorter list
        });
        return stat && { name: d.name, folder: d.isDirectory(), size: stat.size, modified: stat.mtime };
      }));
      return entries.filter((e) => e !== null);
    },

    /** How another computer asks for a file here, or null when it is not shared. @param {string} file @returns {Promise<string[] | null>} */
    async pathOf(file) {
      for (const [name, folder] of await folders()) {
        const parts = path.relative(folder, file).split(path.sep);
        if (!path.isAbsolute(parts.join(path.sep)) && parts.every(safeName) && SHARED_FILE.test(file)) return [name, ...parts];
      }
      return null;
    },

    /** Another computer began to read a file. @returns {() => void} for when it ends */
    read() {
      reading += 1;
      return () => {
        reading -= 1;
        readAt = now();
      };
    },
    /** Whether one may be playing something from here. */
    inUse: () => reading > 0 || now() - readAt < READING_MS,

    /** Where to read a file from. @param {string[]} parts */
    async file(parts) {
      const { root, inside, stat } = await locate(parts);
      if (stat.isDirectory()) throw notShared();
      return { root, inside };
    },

    /**
     * Delete files, their subtitles, and the folders that are empty after that.
     * All are looked up first, so one wrong path means nothing is deleted.
     * @param {string[][]} list @returns {Promise<number>} how many were there
     */
    async remove(list) {
      const found = [];
      for (const parts of list) {
        if (parts.length < 2 || !parts.slice(1).every(safeName) || !SHARED_FILE.test(parts[parts.length - 1])) throw new AppError(400, 'That is not a file in a library here');
        const at = await locate(parts).catch((err) => {
          if (err.status === 404 && known?.folders.has(parts[0])) return null; // deleted already
          throw err;
        });
        if (at?.stat.isDirectory()) throw new AppError(400, 'That is not a file in a library here');
        if (at) found.push(at);
      }
      for (const { root, full } of found) {
        const dir = path.dirname(full);
        const stem = `${path.parse(full).name}.`;
        try {
          await fs.rm(full, { force: true });
          for (const name of await fs.readdir(dir)) if (name.startsWith(stem) && SUBTITLE.test(name.replace(KEPT, ''))) await fs.rm(path.join(dir, name), { force: true });
        } catch {
          throw new AppError(409, `"${path.basename(full)}" could not be deleted. It may be open in a player or still downloading.`);
        }
        // rmdir refuses a folder that still holds something.
        for (let up = dir; up !== root && up.startsWith(root); up = path.dirname(up)) if (!(await fs.rmdir(up).then(() => true, () => false))) break;
      }
      return found.length;
    },
  };
}

module.exports = { createShare, MOUNTS, KEPT, SHARED_FILE, safeName };
