'use strict';

const os = require('node:os');
const path = require('node:path');
const { parseOthers } = require('./computers');

const TMDB_KEY_PLACEHOLDER = 'your_tmdb_api_key_here';
const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;
const LOGIN_PATTERN = /^[^\s@,]+@[^\s@,]+$/;
const ACCESS_MODES = ['lan', 'tailscale'];
const MIN_PIN_LENGTH = 4;

/**
 * @typedef {object} Config
 * @property {string} rootDir
 * @property {string} publicDir
 * @property {string} dataDir
 * @property {boolean} trial JARVIS_TRIAL=1: a copy checking that a new commit starts (see scripts/trial.ps1). It starts no background job, reaches no upstream service and refuses every change
 * @property {string} logFile
 * @property {string} version
 * @property {string} commit Short git commit of this copy, or ''
 * @property {number} port
 * @property {string} tmdbApiKey Empty when not configured
 * @property {string} tmdbBaseUrl
 * @property {string} qbtBaseUrl
 * @property {string} plexBaseUrl
 * @property {string} plexToken Empty means "read it from the registry"
 * @property {string} jellyfinBaseUrl Where Jarvis reaches Jellyfin
 * @property {string} jellyfinApiKey Empty when Jellyfin is not set up
 * @property {string} jellyfinPublicUrl Where people open Jellyfin, e.g. https://jarvis.example.ts.net:8920
 * @property {string} deletePin Empty turns deleting off
 * @property {'lan' | 'tailscale'} accessMode How people reach the site (see src/access.js)
 * @property {string[]} accessOwners Tailscale logins with the owner role
 * @property {'*' | string[]} accessMembers Other Tailscale logins allowed in; '*' = anyone on the tailnet
 * @property {string} publicUrl The site's HTTPS address on the tailnet, e.g. https://jarvis.example.ts.net
 * @property {string} listenHost '127.0.0.1' in tailscale mode, '' (all interfaces) otherwise
 * @property {boolean} takesDownloads false on a computer that only shares its files: no qBittorrent there
 * @property {string} mediaDrive Path whose free space is reported
 * @property {number} lowDiskGB
 * @property {boolean} stopSeedingWhenDone Stop sharing a download as soon as it finishes (else share until seedRemoveMinutes)
 * @property {number} seedRemoveMinutes Remove finished torrents from qBittorrent (files kept) this long after they finish; 0 = never
 * @property {boolean} cleanCaptions Take descriptions of sounds and actions out of captions (captions.js)
 * @property {{ type: 'movie' | 'show', paths: string[] }[]} mediaFolders This computer's library folders, for one without Plex; empty means "ask Plex"
 * @property {string} mainServer On a contributor, the main server's address: no Plex or Jellyfin is used here. Empty on the main server
 * @property {string} firstDriveFolder A folder on an extra drive (with "movies" and "tv" in it) that finished downloads are moved to; empty means none
 * @property {number} firstDriveKeepGB
 * @property {string} tvDownloadFolder Where TV downloads are saved; empty means "the Plex TV library's folder"
 * @property {string[]} allowedHosts Extra Host header names to accept
 * @property {string} computerName What this computer is called when there is more than one
 * @property {string} searchSourcesDir The folder with this install's own search sources (docs/SOURCES.md); it may not exist
 * @property {import('./computers').Computer[]} otherComputers Other computers running Jarvis
 * @property {string[]} warnings Things that work in a reduced way
 */

/**
 * Read and validate the environment once, at startup. Problems that would make
 * the server misbehave throw; missing optional pieces become warnings and the
 * matching feature is switched off.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ rootDir?: string, version?: string, commit?: string }} [options]
 * @returns {Config}
 */
function loadConfig(env = process.env, options = {}) {
  const rootDir = options.rootDir ?? path.resolve(__dirname, '..');
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];

  /** @param {string} name */
  const text = (name) => String(env[name] ?? '').trim();

  /**
   * @param {string} name
   * @param {number} fallback
   * @param {number} min
   * @param {number} max
   */
  const integer = (name, fallback, min, max) => {
    const raw = text(name);
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max} (got "${raw}")`);
      return fallback;
    }
    return value;
  };

  /**
   * @param {string} name
   * @param {string} fallback
   */
  const hostname = (name, fallback) => {
    const raw = text(name) || fallback;
    if (!HOSTNAME_PATTERN.test(raw)) {
      problems.push(`${name} must be a host name or IP address (got "${raw}")`);
      return fallback;
    }
    return raw;
  };

  const port = integer('PORT', 8090, 1, 65535);
  const qbtPort = integer('QBT_PORT', 8080, 1, 65535);
  const plexPort = integer('PLEX_PORT', 32400, 1, 65535);
  const lowDiskGB = integer('LOW_DISK_GB', 10, 1, 100000);
  const seedRemoveMinutes = integer('SEED_REMOVE_MINUTES', 30, 0, 525600);
  const qbtHost = hostname('QBT_HOST', 'localhost');
  const plexHost = hostname('PLEX_HOST', '127.0.0.1');

  let tmdbApiKey = text('TMDB_API_KEY');
  if (!tmdbApiKey || tmdbApiKey === TMDB_KEY_PLACEHOLDER) {
    tmdbApiKey = '';
    warnings.push('TMDB_API_KEY is not set, so browsing and search are off. Get a free v3 key at https://www.themoviedb.org/settings/api and put it in .env');
  }

  // A trial copy runs with no config file and no .env (server.js does not read
  // them) and keeps its data and log in a temporary folder given by the script.
  const trial = text('JARVIS_TRIAL') === '1';
  const trialDataDir = text('JARVIS_TRIAL_DATA');
  if (trial && !path.isAbsolute(trialDataDir)) {
    problems.push('JARVIS_TRIAL=1 needs JARVIS_TRIAL_DATA set to an absolute folder for its data');
  }

  const deletePin = text('DELETE_PIN');
  if (!deletePin) {
    warnings.push('DELETE_PIN is not set, so deleting from the Library tab is off');
  } else if (deletePin.length < MIN_PIN_LENGTH) {
    problems.push(`DELETE_PIN must be at least ${MIN_PIN_LENGTH} characters`);
  }

  if (text('NTFY_TOPIC')) {
    warnings.push('ntfyTopic is no longer used: notifications appear under the bell in the site. Remove it from the config.');
  }

  /** @param {string} name */
  const logins = (name) => text(name).split(',').map((l) => l.trim().toLowerCase()).filter(Boolean);
  const accessMode = /** @type {'lan' | 'tailscale'} */ (text('ACCESS_MODE').toLowerCase() || 'lan');
  if (!ACCESS_MODES.includes(accessMode)) problems.push(`ACCESS_MODE must be ${ACCESS_MODES.join(' or ')} (got "${text('ACCESS_MODE')}")`);
  const accessOwners = logins('ACCESS_OWNERS');
  const membersRaw = text('ACCESS_MEMBERS');
  const accessMembers = membersRaw === '*' ? '*' : logins('ACCESS_MEMBERS');
  for (const login of [...accessOwners, ...(accessMembers === '*' ? [] : accessMembers)]) {
    if (!LOGIN_PATTERN.test(login)) problems.push(`"${login}" is not a Tailscale login (name@example.com or name@github)`);
  }
  if (accessMode === 'tailscale' && !accessOwners.length) {
    problems.push('ACCESS_MODE is tailscale but ACCESS_OWNERS is empty, so nobody could manage the server');
  }
  const publicUrl = text('PUBLIC_URL').replace(/\/+$/, '');
  const jellyfinBaseUrl = (text('JELLYFIN_URL') || 'http://127.0.0.1:8096').replace(/\/+$/, '');
  const jellyfinPublicUrl = text('JELLYFIN_PUBLIC_URL').replace(/\/+$/, '');
  for (const [name, value] of [['JELLYFIN_URL', jellyfinBaseUrl], ['JELLYFIN_PUBLIC_URL', jellyfinPublicUrl]]) {
    if (value && !/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(value)) problems.push(`${name} must be an http(s):// address with no path (got "${value}")`);
  }
  if (publicUrl && !/^https:\/\/[a-z0-9.-]+$/i.test(publicUrl)) {
    problems.push(`PUBLIC_URL must be an https:// address with no path (got "${publicUrl}")`);
  }

  const searchSourcesDir = text('SEARCH_SOURCES_DIR') || path.join(rootDir, 'search-sources');
  if (!path.isAbsolute(searchSourcesDir)) problems.push(`SEARCH_SOURCES_DIR must be a full path (got "${searchSourcesDir}")`);

  const { others: otherComputers, problems: computerProblems } = parseOthers(text('OTHER_COMPUTERS'));
  problems.push(...computerProblems);

  /** @type {{ type: 'movie' | 'show', paths: string[] }[]} */
  let mediaFolders = [];
  if (text('MEDIA_FOLDERS')) {
    try {
      const { movies = [], tv = [] } = JSON.parse(text('MEDIA_FOLDERS'));
      mediaFolders = [{ type: /** @type {const} */ ('movie'), paths: [movies].flat() }, { type: /** @type {const} */ ('show'), paths: [tv].flat() }].filter((m) => m.paths.length);
      const wrong = mediaFolders.flatMap((m) => m.paths).find((p) => typeof p !== 'string' || !path.isAbsolute(p));
      if (wrong !== undefined) problems.push(`media: every folder must be a full path (got "${wrong}")`);
    } catch {
      problems.push('media must be { "movies": [folders], "tv": [folders] }');
    }
  }

  // Set on a contributor: a computer that stores and downloads for the main server,
  // which runs the Plex and Jellyfin people use. What is still installed here is left alone.
  const mainServer = text('MAIN_SERVER').replace(/\/+$/, '').toLowerCase();
  if (mainServer && !/^https:\/\/[a-z0-9.-]+$/.test(mainServer)) problems.push(`computers.mainServer must be an https:// address with no path (got "${mainServer}")`);
  if (mainServer && mainServer === publicUrl.toLowerCase()) problems.push('computers.mainServer is the address of this computer. Leave it empty on the main server.');
  if (mainServer && !mediaFolders.length) problems.push('computers.mainServer is set, so "media" must list the movies and tv folders to share: there is no Plex here to ask');

  const allowedHosts = text('ALLOWED_HOSTS')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const host of allowedHosts) {
    if (!HOSTNAME_PATTERN.test(host)) problems.push(`ALLOWED_HOSTS contains an invalid name: "${host}"`);
  }

  const firstDriveFolder = text('FIRST_DRIVE_FOLDER');
  if (firstDriveFolder && !path.isAbsolute(firstDriveFolder)) problems.push(`downloads.firstDrive.folder must be a full path (got "${firstDriveFolder}")`);
  const firstDriveKeepGB = Number(text('FIRST_DRIVE_KEEP_GB') || 5);
  if (!Number.isFinite(firstDriveKeepGB) || firstDriveKeepGB < 0) problems.push('downloads.firstDrive.keepFreeGB must be a number of GB');

  if (problems.length) {
    const error = new Error(`Invalid configuration in .env:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    error.name = 'ConfigError';
    throw error;
  }

  return Object.freeze({
    rootDir,
    publicDir: path.join(rootDir, 'public'),
    trial,
    dataDir: trial ? trialDataDir : path.join(rootDir, 'data'),
    logFile: trial ? path.join(trialDataDir, 'jarvis.log') : path.join(rootDir, 'logs', 'jarvis.log'),
    version: options.version ?? '0.0.0',
    commit: options.commit ?? '',
    port,
    tmdbApiKey,
    tmdbBaseUrl: 'https://api.themoviedb.org/3',
    qbtBaseUrl: `http://${qbtHost}:${qbtPort}`,
    plexBaseUrl: `http://${plexHost}:${plexPort}`,
    plexToken: mainServer ? '' : text('PLEX_TOKEN'),
    jellyfinBaseUrl,
    jellyfinApiKey: mainServer ? '' : text('JELLYFIN_API_KEY'),
    jellyfinPublicUrl,
    deletePin,
    accessMode,
    accessOwners,
    accessMembers,
    publicUrl,
    // A trial copy is only ever reached from this PC (the script checks it).
    listenHost: trial || accessMode === 'tailscale' ? '127.0.0.1' : '',
    mediaDrive: text('MEDIA_DRIVE') || path.parse(rootDir).root || '/',
    lowDiskGB,
    seedRemoveMinutes,
    stopSeedingWhenDone: /^(1|true|yes)$/i.test(text('STOP_SEEDING_WHEN_DONE')),
    cleanCaptions: /^(1|true|yes)$/i.test(text('CLEAN_CAPTIONS')),
    takesDownloads: !/^(0|false|no)$/i.test(text('TAKES_DOWNLOADS')),
    mediaFolders,
    mainServer,
    tvDownloadFolder: text('TV_DOWNLOAD_FOLDER'),
    firstDriveFolder,
    firstDriveKeepGB,
    allowedHosts,
    searchSourcesDir,
    computerName: text('COMPUTER_NAME').slice(0, 30) || os.hostname(),
    otherComputers,
    warnings,
  });
}

module.exports = { loadConfig, TMDB_KEY_PLACEHOLDER };
