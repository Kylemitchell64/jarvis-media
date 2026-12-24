'use strict';

/**
 * Where a TV download goes, laid out the way Plex (and the owner's existing
 * library) expects: <TV folder>\<Show>\Season NN\<episode files>.
 *
 * - The show folder is the one its episodes are in already, by TMDB id, so
 *   "It's Always Sunny in Philadelphia" finds "Its Always Sunny". Otherwise one
 *   with the same name, unless another show lives there (a remake); then a new
 *   one. A name that only starts the same is another show: "The Walking Dead:
 *   Daryl Dixon" once went into "The Walking Dead".
 * - A single season or episode goes straight into "Season NN" without the
 *   torrent's own folder. Anything else (several seasons, "Complete") goes
 *   into the show folder with its own folder kept, since its layout isn't known.
 */

const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { replaceFile } = require('./replaceFile');

/** @param {string} s */
const squash = (s) => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}\p{M}]/gu, '');

/** Characters Windows doesn't allow in a folder name. @param {string} name */
const safeFolderName = (name) => String(name)
  .replace(/[<>:"/\\|?*]/g, ' ')
  .replace(/\p{Cc}/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/[. ]+$/, '')
  .slice(0, 120) || 'Unknown Show';

/**
 * The season a release holds, or null when it's several seasons or unclear.
 * @param {string} releaseName
 * @returns {number | null}
 */
function seasonOf(releaseName) {
  const name = String(releaseName || '');
  if (/\bS\d{1,2}\s*(?:[-–]\s*S|-)\d{1,2}\b/i.test(name)) return null; // S01-S03, S01-03
  if (/\bSeasons?[ ._-]?\d{1,2}\s*[-–]\s*\d{1,2}\b/i.test(name)) return null; // Season 1-3
  const m = /\bS(\d{1,2})(?:E\d{1,3}|\b|[^a-z0-9])/i.exec(name) || /\bSeason[ ._-]?(\d{1,2})\b/i.exec(name);
  return m ? Number(m[1]) : null;
}

/** @typedef {{ tmdbId: number | null, files: string[] }} ShowFiles */

/** The folders under tvRoot a show has files in. @param {string} tvRoot @param {ShowFiles} show */
const foldersOf = (tvRoot, show) => [...new Set(show.files.map((f) => path.relative(tvRoot, f).split(path.sep))
  .filter((p) => p.length > 1 && p[0] !== '..' && !path.isAbsolute(p[0])).map((p) => p[0]))];

/**
 * Which show each TV folder is for. Plex knows only once episodes are in, and
 * only while it answers, so what it said and what was planned is written down.
 * @param {string | undefined} file
 */
function createFolderBook(file) {
  /** Folder path to TMDB id. @type {Record<string, number>} */
  let book = {};
  try {
    if (file) book = JSON.parse(readFileSync(file, 'utf8')) || {};
  } catch { /* nothing written down yet */ }
  return {
    /** @param {string} tvRoot @param {ShowFiles[]} shows */
    learn(tvRoot, shows) {
      const next = { ...book };
      for (const show of shows) if (show.tmdbId) for (const f of foldersOf(tvRoot, show)) next[path.join(tvRoot, f)] = show.tmdbId;
      if (JSON.stringify(next) === JSON.stringify(book)) return;
      book = next;
      if (file) replaceFile(file, JSON.stringify(book, null, 1));
    },
    /** As if each folder held one episode. @returns {ShowFiles[]} */
    shows: () => Object.entries(book).map(([dir, tmdbId]) => ({ tmdbId, files: [path.join(dir, 'planned')] })),
  };
}

/**
 * @param {{ tvRoot: string, title: string, tmdbId: number | null, year: number | null, shows: ShowFiles[], folders: string[] }} args
 * @returns {string} the name of the show's folder
 */
function pickShowFolder({ tvRoot, title, tmdbId, year, shows, folders }) {
  const named = (/** @type {string} */ name) => folders.find((f) => squash(f) === squash(name));
  /** @param {ShowFiles} show the folders under tvRoot with its episodes */
  const homes = (show) => foldersOf(tvRoot, show).map(squash);
  const own = tmdbId ? shows.filter((s) => s.tmdbId === tmdbId).flatMap(homes) : [];
  const home = folders.find((f) => own.includes(squash(f)));
  if (home) return home;
  const withYear = year ? `${title} (${year})` : title;
  const dated = year ? named(withYear) : undefined;
  if (dated) return dated;
  const same = named(title) ?? named(safeFolderName(title));
  if (!same) return safeFolderName(title);
  const taken = tmdbId && shows.some((s) => s.tmdbId && s.tmdbId !== tmdbId && homes(s).includes(squash(same)));
  return taken ? safeFolderName(year ? withYear : `${title} (${tmdbId})`) : same;
}

/**
 * @param {object} args
 * @param {string} args.tvRoot the TV library folder
 * @param {string} args.title the show's name (from TMDB)
 * @param {string} [args.releaseName] the torrent's name
 * @param {number | null} [args.tmdbId]
 * @param {number | null} [args.year]
 * @param {ShowFiles[]} [args.shows] the shows in the library
 * @param {(dir: string) => Promise<string[]>} [args.listFolders]
 * @returns {Promise<{ savepath: string, contentLayout: 'NoSubfolder' | 'Original', season: number | null }>}
 */
async function planTvSave({ tvRoot, title, releaseName = '', tmdbId = null, year = null, shows = [], listFolders = defaultListFolders }) {
  // A planned folder is on the drive only once its download starts.
  const folders = [...new Set([...await listFolders(tvRoot).catch(() => []), ...shows.flatMap((s) => foldersOf(tvRoot, s))])];
  const show = pickShowFolder({ tvRoot, title, tmdbId, year, shows, folders });
  const season = seasonOf(releaseName);
  if (season === null) return { savepath: path.join(tvRoot, show), contentLayout: 'Original', season };
  return {
    savepath: path.join(tvRoot, show, `Season ${String(season).padStart(2, '0')}`),
    contentLayout: 'NoSubfolder',
    season,
  };
}

/** @param {string} dir */
async function defaultListFolders(dir) {
  return (await fs.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
}

module.exports = { createFolderBook, planTvSave, seasonOf, safeFolderName };
