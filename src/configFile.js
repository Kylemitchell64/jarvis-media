'use strict';

/**
 * jarvis-config.json: every setting for one install in one file, so a PC can
 * be rebuilt from it (Setup.cmd reads it). When it exists it is the source of
 * truth and .env is not read. This module turns it into the same settings the
 * rest of the server already understands (TMDB_API_KEY, PORT, ...).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { overwriteFile } = require('./replaceFile');

const FILE_NAME = 'jarvis-config.json';

/** The profile folder; Linux has no USERPROFILE. */
const profileDir = () => process.env.USERPROFILE || os.homedir();

/** "%USERPROFILE%\\Videos" -> "C:\\Users\\name\\Videos" @param {unknown} value */
const expand = (value) => String(value ?? '').replace(/%([^%]+)%/g, (m, name) => process.env[name] ?? (name === 'USERPROFILE' ? profileDir() : m));

/** @param {unknown} value */
const str = (value) => (value === undefined || value === null ? undefined : String(value));

/**
 * @param {string} rootDir
 * @returns {{ file: string, env: Record<string, string>, stack: unknown, error?: string } | null}
 *   null when there is no config file
 */
function readConfigFile(rootDir) {
  const file = path.join(rootDir, FILE_NAME);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (/** @type {any} */ err) {
    // Only "no such file" means "no config"; anything else (locked, no
    // permission) must stop the server rather than quietly use defaults.
    if (err?.code === 'ENOENT') return null;
    return { file, env: {}, stack: undefined, error: `${FILE_NAME} could not be read: ${err?.message || err}` };
  }
  /** @type {any} */
  let c;
  try {
    c = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (/** @type {any} */ err) {
    return { file, env: {}, stack: undefined, error: `${FILE_NAME} is not valid JSON: ${err.message}` };
  }
  /** @type {Record<string, string | undefined>} */
  const env = {
    TMDB_API_KEY: str(c.tmdbApiKey),
    DELETE_PIN: str(c.deletePin),
    NTFY_TOPIC: str(c.ntfyTopic), // retired; read only to warn
    PORT: str(c.port),
    QBT_HOST: str(c.qbittorrent?.host),
    QBT_PORT: str(c.qbittorrent?.port),
    PLEX_HOST: str(c.plex?.host),
    PLEX_PORT: str(c.plex?.port),
    PLEX_TOKEN: str(c.plex?.token),
    JELLYFIN_URL: str(c.jellyfin?.url),
    JELLYFIN_API_KEY: str(c.jellyfin?.apiKey),
    JELLYFIN_PUBLIC_URL: str(c.jellyfin?.publicUrl),
    MEDIA_DRIVE: c.disk?.mediaDrive ? expand(c.disk.mediaDrive) : undefined,
    LOW_DISK_GB: str(c.disk?.lowDiskGB),
    SEED_REMOVE_MINUTES: str(c.downloads?.seedRemoveMinutes),
    STOP_SEEDING_WHEN_DONE: typeof c.downloads?.stopSeedingWhenDone === 'boolean' ? String(c.downloads.stopSeedingWhenDone) : undefined,
    CLEAN_CAPTIONS: typeof c.captions?.removeDescriptions === 'boolean' ? String(c.captions.removeDescriptions) : undefined,
    TV_DOWNLOAD_FOLDER: c.downloads?.tvFolder ? expand(c.downloads.tvFolder) : undefined,
    FIRST_DRIVE_FOLDER: c.downloads?.firstDrive?.folder ? expand(c.downloads.firstDrive.folder) : undefined,
    FIRST_DRIVE_KEEP_GB: str(c.downloads?.firstDrive?.keepFreeGB),
    SEARCH_SOURCES_DIR: c.downloads?.searchSourcesFolder ? expand(c.downloads.searchSourcesFolder) : undefined,
    TAKES_DOWNLOADS: typeof c.downloads?.enabled === 'boolean' ? String(c.downloads.enabled) : undefined,
    MEDIA_FOLDERS: c.media ? JSON.stringify({ movies: [c.media.movies ?? []].flat().map(expand), tv: [c.media.tv ?? []].flat().map(expand) }) : undefined,
    ALLOWED_HOSTS: Array.isArray(c.allowedHosts) ? c.allowedHosts.join(',') : str(c.allowedHosts),
    ACCESS_MODE: str(c.access?.mode),
    ACCESS_OWNERS: Array.isArray(c.access?.owners) ? c.access.owners.join(',') : str(c.access?.owners),
    ACCESS_MEMBERS: Array.isArray(c.access?.members) ? c.access.members.join(',') : str(c.access?.members),
    PUBLIC_URL: str(c.access?.publicUrl),
    COMPUTER_NAME: str(c.computers?.name),
    MAIN_SERVER: str(c.computers?.mainServer),
    OTHER_COMPUTERS: c.computers?.others ? JSON.stringify(c.computers.others) : undefined,
  };
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && value !== '') clean[key] = value;
  return { file, env: clean, stack: c.stack };
}

/**
 * Change jarvis-config.json, and its backup copy when there is one, in place
 * so their permissions stay. Secrets in it are carried over untouched.
 * @param {string | undefined} configFile
 * @param {(cfg: any) => void} change edits the parsed file
 * @param {import('./logger').Logger} [logger]
 * @returns {boolean} false when there is no config file to change
 */
function updateConfigFile(configFile, change, logger) {
  if (!configFile || !fs.existsSync(configFile)) return false;
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
  const backupDir = cfg.backupFolder ? expand(cfg.backupFolder) : path.join(profileDir(), 'Videos', 'JARVIS-MEDIA');
  const backup = path.join(backupDir, path.basename(configFile));
  change(cfg);
  const text = JSON.stringify(cfg, null, 2);
  // First, so one of the two is whole at any moment. Written from the main file,
  // which mends a damaged copy, and a copy that cannot be written stops nothing.
  try {
    if (backup !== configFile && fs.existsSync(backup)) overwriteFile(backup, text);
  } catch (/** @type {any} */ err) { // its drive may be off or full: scripts\backup.ps1 makes it again
    logger?.warn('the backup copy of the settings was not updated', { error: String(err?.message || err) });
  }
  overwriteFile(configFile, text);
  return true;
}

module.exports = { readConfigFile, updateConfigFile, CONFIG_FILE_NAME: FILE_NAME };
