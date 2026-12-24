'use strict';

/**
 * The import folder: the owner drops their own rips there, picks which movie
 * each one is, and Jarvis moves it into the Movies library as
 * "<Title> (<year>)\<Title> (<year>).<ext>" and asks Plex to scan it.
 *
 * The folder sits next to the Movies library folder (not inside it, so Plex
 * never lists half-named files). Movies only: an episode needs a season and
 * episode number, which a single pick cannot give.
 *
 * Only a file Jarvis listed can be moved (the name must match an entry in the
 * folder, no paths), nothing is ever overwritten, and a move across drives is
 * refused rather than copied, so a file is never left half-written.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');
const { safeFolderName } = require('./tvLayout');

const VIDEO = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts)$/i;
const IMPORT_FOLDER_NAME = 'Import';
const MAX_FILES = 200;

/**
 * @param {object} deps
 * @param {() => Promise<string | null>} deps.moviesFolder the Movies library's folder
 * @param {(folder: string, reason: string) => Promise<boolean>} [deps.scan]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createImportFolder({ moviesFolder, scan, logger }) {
  async function folders() {
    const movies = await moviesFolder();
    if (!movies) throw new AppError(409, 'No Movies library found in Plex.');
    return { movies, inbox: path.join(path.dirname(movies), IMPORT_FOLDER_NAME) };
  }

  /** @type {Promise<unknown>} */
  let importing = Promise.resolve();

  const api = {
    /** The import folder and the video files in it (top level and one folder down). */
    async list() {
      const { inbox } = await folders();
      /** @type {Array<{ name: string, size: number }>} */
      const files = [];
      const entries = await fs.readdir(inbox, { withFileTypes: true }).catch((/** @type {any} */ err) => {
        if (err?.code === 'ENOENT') return [];
        throw err;
      });
      for (const entry of entries) {
        if (files.length >= MAX_FILES) break;
        if (entry.isFile() && VIDEO.test(entry.name)) {
          files.push({ name: entry.name, size: (await fs.stat(path.join(inbox, entry.name))).size });
        } else if (entry.isDirectory()) {
          const inner = await fs.readdir(path.join(inbox, entry.name), { withFileTypes: true }).catch(() => []);
          for (const f of inner) {
            if (f.isFile() && VIDEO.test(f.name)) {
              const name = `${entry.name}/${f.name}`;
              files.push({ name, size: (await fs.stat(path.join(inbox, entry.name, f.name))).size });
            }
          }
        }
      }
      return { folder: inbox, files };
    },

    /**
     * Move one listed file into the Movies library under the chosen title.
     * @param {{ name: string, title: string, year: number }} pick
     */
    importMovie(pick) {
      // One at a time: two for the same title would both find its place free.
      const move = importing.then(() => moveIn(pick));
      importing = move.catch(() => undefined);
      return move;
    },
  };
  return api;

  /** @param {{ name: string, title: string, year: number }} pick */
  async function moveIn({ name, title, year }) {
    const { movies, inbox } = await folders();
    const listed = (await api.list()).files.some((f) => f.name === name);
    if (!listed) throw new AppError(404, 'That file is not in the import folder.');
    const source = path.join(inbox, ...name.split('/'));
    // Belt and braces: the joined path must still be inside the import folder.
    if (path.relative(inbox, source).startsWith('..')) throw new AppError(400, 'Not a file in the import folder.');
    const label = safeFolderName(`${title} (${year})`);
    const folder = path.join(movies, label);
    const target = path.join(folder, `${label}${path.extname(name).toLowerCase()}`);
    if (await fs.access(target).then(() => true, () => false)) throw new AppError(409, `${label} is already in the library.`);
    await fs.mkdir(folder, { recursive: true });
    try {
      await fs.rename(source, target);
    } catch (/** @type {any} */ err) {
      await fs.rmdir(folder).catch(() => undefined); // only if it is still empty
      if (err?.code === 'EXDEV') throw new AppError(409, 'The import folder is on another drive than the library; move the file by hand.');
      throw err;
    }
    logger?.info('imported a movie', { title: label });
    await scan?.(folder, `imported: ${label}`).catch((/** @type {any} */ err) => logger?.warn('Plex did not start a scan', { error: String(err?.message || err) }));
    return { title: label };
  }
}

module.exports = { createImportFolder, IMPORT_FOLDER_NAME };
