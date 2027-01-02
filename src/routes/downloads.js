'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const express = require('express');
const { TtlCache } = require('../cache');
const { parseQuality, rankResult, bitrateMbps } = require('../quality');
const { route, intParam, textParam } = require('../security');
const { AppError } = require('../errors');
const { replaceFile } = require('../replaceFile');
const { isSafeTorrentLink } = require('../linkSafety');
const { torrentFileHash } = require('../torrentFile');
const { PROBE_TAG } = require('../audioProbe');
const { findPython, PYTHON_FLAGS, novaDir, isPluginName, pluginEnv } = require('../python');
const { createFolderBook, planTvSave, seasonOf } = require('../tvLayout');
const { THIS } = require('../computers');
const { parseEpisodes, releaseScope, isSeriesRelease, createEpisodeSkips } = require('../episodes');

const CATCHUP_SEARCH_CHECKS = 30;
const CATCHUP_SEARCH_CHECK_MS = 2000;
const CATCHUP_STATUS_MS = 5 * 60 * 1000;
const SAME_RELEASE_SIZE_RATIO = 0.03;
/** @param {string} s */
const squashName = (s) => String(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

const MAX_TORRENTS_LISTED = 50;
const MAX_RESULTS_SCANNED = 1000;
const MAX_RESULTS_SHOWN = 10;
const MAX_SEASON = 200;
const MAX_SEASON_PACKS = 10;
const MAX_SEASON_SINGLES = 20;
const MAX_SHOW_COMPLETE = 6;
const MAX_SHOW_BUNDLES = 4;
const MAX_SHOW_EPISODES = 5;
/** Longest episode runtime accepted, in minutes, and most episodes in one season. */
const MAX_EPISODE_RUNTIME = 300;
const MAX_SEASON_EPISODES = 1000;
const PROCESSED_CACHE_MS = 5 * 60 * 1000;
const SEEN_URL_MS = 60 * 60 * 1000;
const MAX_URL_LENGTH = 4096;
/** A magnet link another computer resolved can carry many trackers. */
const MAX_MAGNET_LENGTH = 16 * 1024;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const MAX_SEEN_URLS = 5000;
const GONE_CHECKS = 20;
const GONE_CHECK_MS = 1000;
const SEARCH_LIFETIME_MS = 60 * 1000;
const SEARCH_SWEEP_MS = 20 * 1000;
const ADD_CHECKS = 12;
const ADD_CHECK_MS = 1000;
const MAX_PAGE_LOOKUPS = 2;
/** Jackett may need FlareSolverr to get past a site's bot check, which takes a while. */
const JACKETT_TIMEOUT_MS = 45 * 1000;
const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;
const NOT_HANDED_OVER = "That site didn't hand over the torrent (it may be slow or down right now). Try another result.";
const GB = 1024 ** 3;
/** Every torrent Jarvis adds carries this tag, so cleanup never touches torrents added some other way. */
const JARVIS_TAG = 'jarvis';

/** The torrent fields the page uses; trackers (which can hold private passkeys), magnets and paths stay on the server. */
const TORRENT_FIELDS = ['hash', 'name', 'size', 'progress', 'state', 'dlspeed', 'upspeed', 'eta', 'num_seeds', 'num_complete',
  'num_leechs', 'num_incomplete', 'added_on', 'completion_on', 'downloaded', 'tags'];
/** @param {any} t */
const publicTorrent = (t) => Object.fromEntries(TORRENT_FIELDS.filter((k) => k in t).map((k) => [k, t[k]]));

/** qBittorrent answers a refused change with text such as "Forbidden" or "Fails.". @param {unknown} answer @param {string} action */
function assertAccepted(answer, action) {
  if (typeof answer === 'string' && /forbidden|not found|fail/i.test(answer)) {
    throw new AppError(502, `qBittorrent refused to ${action}: ${answer.slice(0, 100)}`);
  }
}

/** The filters /processed applies; /results uses them too, so nothing filtered out can still be added. @param {any} r */
function keepResult(r) {
  if (r.quality.cam || r.quality.source === 'REMUX' || r.quality.source === 'CAM' || r.quality.source === 'TS') return false;
  if (r.quality.sizeGB > 20) return false;
  return (Number(r.nbSeeders) || 0) >= 1;
}

/**
 * A download link from the local Jackett (server-tools\install-search-tools.ps1):
 * Jackett fetches the .torrent from the site for qBittorrent. Exactly this
 * local address and path, nothing else on this PC or the network; and like any
 * link it is only accepted if a search here handed it out.
 * @param {string} url
 */
const isJackettLink = (url) => {
  // eslint-disable-next-line no-control-regex
  if (typeof url !== 'string' || /[\s\u0000-\u001f\\]/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === '9117' && /^\/dl\/[a-z0-9-]+\/?$/i.test(u.pathname) && !u.username && !u.password;
  } catch {
    return false;
  }
};

/**
 * Is this release for that title? Its name must contain the whole title
 * (ignoring case and punctuation), and for a movie, a year in the name must be
 * within one of the movie's (so a remake or namesake doesn't slip in).
 * Without a title, everything matches.
 * @param {string} fileName @param {string} title @param {number} [year]
 */
function matchesTitle(fileName, title, year) {
  const want = squashName(title);
  if (!want) return true;
  const name = String(fileName || '');
  if (!squashName(name).includes(want)) return false;
  if (!year) return true;
  const years = [...name.matchAll(/(?:^|[^0-9])((?:19|20)\d\d)(?=[^0-9]|$)/g)].map((m) => Number(m[1]));
  return !years.length || years.some((y) => Math.abs(y - year) <= 1);
}

/** Wider than what an audio check opens: old recordings and disc images count as finished episodes too. */
const FINISHED_VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|mpe?g|wmv|mov|flv|iso|vob|ogm|divx|rmvb|3gp)$/i;

/** Where the part of a release name that says what it holds begins: S01, 1x02, Season, Complete, 1080p. */
const HOLDS = /^(?:s\d{1,2}(?:e\d+)*|\d{1,2}x\d+|seasons?|complete|aka|\d{3,4}p)$/i;
/** Words between a show's name and that part which do not make it another show ("House M.D.", "The Original Series"). */
const FILLER = /^(?:the|original|series|tv|show|mini|miniseries|limited|all|m|d|md|multi|dual|audio|eng|english|ita|internal|uncut|extended|remastered|hdtv|hevc|x26[45])$/i;
const COUNTRIES = /^(?:us|uk|au|nz|ca)$/i;

/**
 * Stricter, for when nobody looks before it is added: the release must start
 * with the title, with nothing after it that names another show. "The Walking
 * Dead: Daryl Dixon" also contains "The Walking Dead", and has more seeds. A
 * year or country in front of the season must be the show's own.
 * @param {string} fileName @param {string} title
 * @param {{ year?: number, country?: string }} [show] country: two letters, as TMDB gives it
 */
function isReleaseOf(fileName, title, { year, country } = {}) {
  const want = squashName(title);
  const words = String(fileName || '')
    .replace(/^\s*(?:\[[^\]]*\]|www\.\S+(?:\s+-)?)\s*/i, '') // "[Group] " and "www.site.org - " are not part of the name
    .replace(/\([^()\d]*\)/g, ' ') // nor is "(the name in another language)"
    .replace(/((?:19|20)\d\d)[\s.]*[-\u2013][\s.]*(?:(?:19|20)\d\d|present)(?!\d)/gi, '$1') // the years it ran: the first is the show's
    .replace(/['\u2019]/g, '')
    .split(/[^\p{L}\p{M}\p{N}&]+/u).filter(Boolean);
  if (/^(?:marvels?|dcs?|bbc)$/i.test(words[0] || '') && !want.startsWith(squashName(words[0]))) words.shift();
  let seen = '';
  while (words.length && seen.length < want.length) seen += squashName(/** @type {string} */ (words.shift()));
  if (!want || seen !== want) return false;
  const home = String(country || '').toLowerCase().replace('gb', 'uk');
  for (const word of words) {
    if (HOLDS.test(word)) return true;
    if (/^(?:19|20)\d\d$/.test(word)) {
      if (year && Math.abs(Number(word) - year) > 1) return false;
    } else if (COUNTRIES.test(word)) {
      if (home && word.toLowerCase() !== home) return false;
    } else if (!FILLER.test(word)) return false;
  }
  return true;
}

/**
 * Minutes of video a result of a season search holds: its episodes, or the
 * whole season for a pack. 0 (no bitrate) when that is unknown. A pack with
 * extras reads a little high, which is fine for comparing like with like.
 * @param {{ season: number, episodes: number[] } | null} eps
 * @param {number} season
 * @param {number} episodeRuntime minutes per episode
 * @param {number} seasonEpisodes episodes aired in the season
 * @returns {number}
 */
function seasonRuntime(eps, season, episodeRuntime, seasonEpisodes) {
  if (season < 0 || !episodeRuntime || !eps || eps.season !== season) return 0;
  const count = eps.episodes.length || seasonEpisodes;
  return count * episodeRuntime;
}

/**
 * The same release is often listed by several sites (and by Jackett again).
 * Keep the first (best-ranked) copy of each: same name, ignoring punctuation,
 * site tags and the file extension, and about the same size.
 */
function firstOfEachRelease() {
  /** Sizes seen per release name. @type {Map<string, number[]>} */
  const seen = new Map();
  return (/** @type {any} */ r) => {
    const name = String(r.fileName || '')
      .toLowerCase()
      .replace(/\.(mkv|mp4|avi|torrent)$/, '')
      .replace(/\[[^[\]]*\]/g, '') // site tags: [Example.Site], and the ones Jackett adds
      .replace(/[^a-z0-9]/g, '');
    const size = Number(r.fileSize) || 0;
    const sizes = seen.get(name) || [];
    // Same name and within 3% in size: one release listed by two sites. (Fixed
    // 50 MB steps let 6.24 and 6.26 GB copies land in different steps.)
    if (sizes.some((s) => Math.abs(s - size) <= Math.max(s, size) * SAME_RELEASE_SIZE_RATIO)) return false;
    seen.set(name, [...sizes, size]);
    return true;
  };
}

/** @param {string} url */
const magnetHash = (url) => (/btih:([0-9a-f]{40})(?:&|$)/i.exec(url) || [])[1]?.toLowerCase();

/**
 * The hash qBittorrent will list a link under, when the link says it. A magnet
 * with a v2 hash too (btmh) is listed under that one, so its v1 hash is no use.
 * @param {{ target: string, torrentFile: ArrayBuffer | null }} link
 */
const listedHash = ({ target, torrentFile }) => {
  if (torrentFile) return torrentFileHash(torrentFile);
  return /btmh:/i.test(target) ? undefined : magnetHash(target);
};

/** @param {any} torrent @returns {string[]} */
const tagsOf = (torrent) => String(torrent?.tags || '').split(',').map((x) => x.trim());

/** @param {any} r */
const addable = (r) => typeof r?.fileUrl === 'string';

/** The info-hash in an http(s) download link such as /torrent/download/<hash>. @param {string} url */
const hashInLink = (url) => (/^https?:\/\/[^?#]*\/download\/([0-9a-f]{40})(?:[/?#]|$)/i.exec(url) || [])[1]?.toLowerCase();

/** Open trackers for a link that names only a hash; the DHT finds peers without them too. */
const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
];

/** Info-hashes whose trackers are remembered, and trackers kept per hash. */
const MAX_TRACKER_HASHES = 1000;
const MAX_TRACKERS_PER_HASH = 40;
const TRACKER_URL = /^(udp|https?):\/\/[^\s/?#]{1,253}(?::\d{1,5})?(?:\/[^\s]{0,200})?$/i;

/** The torrent's info-hash, if the link names it (a magnet, or a download link with it in the path). @param {string} url */
const infoHashOf = (url) => magnetHash(url) || hashInLink(url);

/**
 * The trackers a link announces to: a magnet's tr= entries, or the list a
 * hash-only link is turned into. Anything that isn't a plain tracker URL is dropped.
 * @param {string} url
 * @returns {string[]}
 */
function trackersOf(url) {
  if (hashInLink(url)) return [...TRACKERS];
  if (!/^magnet:\?/i.test(url)) return [];
  /** @type {string[]} */
  const found = [];
  for (const part of url.slice(url.indexOf('?') + 1).split('&')) {
    if (!/^tr=/i.test(part)) continue;
    let tracker;
    try { tracker = decodeURIComponent(part.slice(3).replace(/\+/g, ' ')); } catch { continue; }
    if (TRACKER_URL.test(tracker)) found.push(tracker);
  }
  return found;
}

/** @param {string} hash @param {string} name */
const magnetFor = (hash, name) =>
  `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}${TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;

/**
 * Some search plugins hand back the site's web page for a
 * result, not a magnet or .torrent link. qBittorrent's own search window copes
 * by running that plugin's download step, which reads the page and prints the
 * magnet link; adding through the Web API skips that step.
 * @param {string} url
 */
const isPageLink = (url) => /^https?:\/\/[^?#]*\.html?([?#]|$)/i.test(url);

/**
 * Do what qBittorrent's search window does for a page link: run its own
 * nova2dl.py helper with the plugin for that site, and take the magnet link
 * it prints. Only ever called with a link a search here returned.
 * @param {string} url
 * @param {string} engine the plugin's module name, e.g. "examplesite"
 * @returns {Promise<string | null>}
 */
function resolveWithPlugin(url, engine) {
  const nova = novaDir();
  const python = findPython();
  // Only an installed plugin, by its plain module name, and only a public link.
  if (!python || !isPluginName(engine) || !fs.existsSync(path.join(nova, 'engines', `${engine}.py`)) || !isSafeTorrentLink(url)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    execFile(python, [...PYTHON_FLAGS, path.join(nova, 'nova2dl.py'), engine, url],
      { cwd: nova, env: pluginEnv(), timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        const magnet = /(magnet:\?\S+)/.exec(String(stdout || ''));
        resolve(!err && magnet && isSafeTorrentLink(magnet[1]) ? magnet[1] : null);
      });
  });
}

/**
 * The paths a torrent's own files are at. A season pack saved straight into the
 * show's season folder names that folder as its content, and the folder holds
 * other episodes too.
 * @param {any} torrent
 * @param {() => Promise<any>} readFiles
 * @returns {Promise<string[]>}
 */
async function ownPaths(torrent, readFiles) {
  const content = String(torrent.content_path || '');
  const save = String(torrent.save_path || '');
  const plain = (/** @type {string} */ p) => p.replace(/[\\/]+$/, '').toLowerCase();
  if (!content || plain(content) !== plain(save)) return [content];
  const files = await readFiles().catch(() => null);
  const base = save.replace(/[\\/]+$/, '');
  const separator = base.includes('\\') ? '\\' : '/';
  return (Array.isArray(files) ? files : []).filter((f) => typeof f?.name === 'string').map((f) => `${base}${separator}${f.name.replace(/[\\/]/g, separator)}`);
}

/**
 * One release under the names different sites give it, as releaseKey in
 * public/app.js has it: without "[site]" tags and punctuation.
 * @param {string} name
 */
function releaseKey(name) {
  const text = name.toLowerCase();
  return text.replace(/\[[^[\]]*\]/g, '').replace(/[^\p{L}\p{N}]/gu, '') || text;
}

/** @typedef {{ tmdbId: number, from: number, to: number }} Seasons */

/** Whether two downloads hold the same season of a show. @param {Seasons} a @param {Seasons | null} b */
const overlap = (a, b) => !!b && a.tmdbId === b.tmdbId && a.from <= b.to && b.from <= a.to;

/**
 * Whether a finished torrent's files are gone: all it was to download.
 * @param {any} torrent
 * @param {() => Promise<any>} readFiles
 * @param {string | null} tvRoot the TV library's folder
 */
async function lostItsFiles(torrent, readFiles, tvRoot) {
  const content = String(torrent?.content_path || '');
  if (!(Number(torrent?.progress) >= 1) || !path.isAbsolute(content)) return false;
  // A drive that is not there says nothing about its files. On Linux its folder
  // may still be there, empty. A show's own folder can go with its last episode.
  const inTv = tvRoot && !path.relative(tvRoot, content).startsWith('..') && !path.isAbsolute(path.relative(tvRoot, content));
  const outlives = inTv ? tvRoot : String(torrent.save_path || path.dirname(content));
  const beside = await fs.promises.readdir(outlives).catch(() => null);
  if (!beside || (!beside.length && process.platform !== 'win32')) return false;
  const files = await Promise.resolve().then(readFiles).catch(() => null);
  const chosen = (Array.isArray(files) ? files : []).filter((f) => typeof f?.name === 'string' && f.priority !== 0);
  // Its videos, when it has any: Plex can delete those and leave a text file or the folder behind.
  const videos = chosen.filter((f) => FINISHED_VIDEO.test(f.name) && !/\bsample\b/i.test(f.name));
  const paths = videos.length && torrent.save_path
    ? videos.map((f) => path.join(String(torrent.save_path), f.name))
    : await ownPaths(torrent, async () => chosen);
  const missing = (/** @type {string} */ p) => fs.promises.access(p).then(() => false, (err) => err?.code === 'ENOENT');
  return paths.length > 0 && (await Promise.all(paths.map(missing))).every(Boolean);
}

/** Resolve once none of these exist (or after ~20 s). @param {string[]} files */
async function waitUntilGone(files) {
  // Which files it had is not known: give qBittorrent a moment.
  if (!files.length) await new Promise((resolve) => setTimeout(resolve, UNKNOWN_FILES_WAIT_MS));
  await Promise.all(files.map(waitUntilFileGone));
}

/** @param {string} file */
async function waitUntilFileGone(file) {
  if (!file) return;
  for (let i = 0; i < GONE_CHECKS; i++) {
    const exists = await fs.promises.access(file).then(() => true, () => false);
    if (!exists) return;
    await new Promise((resolve) => setTimeout(resolve, GONE_CHECK_MS));
  }
}
const SEEN_SAVE_DELAY_MS = 1000;
/** Wait before a scan when qBittorrent did not say which files a deleted torrent had. */
const UNKNOWN_FILES_WAIT_MS = 5000;
/** How long a link that qBittorrent is still fetching is waited for after Add gave up on it. */
const LATE_MS = 10 * 60 * 1000;
/**
 * States in which a torrent that is not at 100% takes no more space. Paused ones
 * wait until somebody starts them. A finished one that is checked again
 * (checkingUP) shows how far the check is, not what is still to download.
 */
const TAKES_NO_SPACE = /^(paused|stopped|checkingUP|checkingResumeData|missingFiles|error)/i;
/** How often to look whether a new pack's file list is there. */
const SKIPS_CHECK_MS = 5000;

/**
 * The links searches have handed out, each good for an hour. Kept in a file so
 * a server restart (an update, a reboot, the supervisor recovering a crash)
 * does not make Add refuse links a phone is already showing. qBittorrent
 * cannot vouch for them instead: its search jobs belong to the login session,
 * and a restarted server logs in again.
 *
 * @param {{ file?: string, now: () => number, logger?: import('../logger').Logger, sizes: Map<string, number> }} options
 *   sizes: bytes of each link, kept with it so the free-space check still knows them after a restart
 */
function createSeenUrls({ file, now, logger, sizes }) {
  /** url -> expiry time (ms). Insertion order is age order. @type {Map<string, number>} */
  const expiry = new Map();
  /** @type {NodeJS.Timeout | null} */
  let saveTimer = null;

  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const t = now();
      for (const [url, until] of Object.entries(saved?.links ?? {})) {
        if (typeof until !== 'number' || until <= t) continue;
        expiry.set(url, until);
        if (saved.sizes?.[url] > 0) sizes.set(url, Number(saved.sizes[url]));
      }
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') logger?.warn('seen-links file unreadable, starting empty', { error: String(err?.message || err) });
    }
  }

  function save() {
    saveTimer = null;
    if (!file) return;
    const t = now();
    for (const [url, until] of expiry) if (until <= t) expiry.delete(url);
    try {
      replaceFile(file, JSON.stringify({ links: Object.fromEntries(expiry), sizes: Object.fromEntries([...sizes].filter(([url]) => expiry.has(url))) }));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not save seen links', { error: String(err?.message || err) });
    }
  }

  return {
    /** @param {string[]} urls */
    add(urls) {
      if (!urls.length) return;
      const until = now() + SEEN_URL_MS;
      for (const url of urls) {
        expiry.delete(url); // re-insert so the newest are dropped last
        expiry.set(url, until);
      }
      while (expiry.size > MAX_SEEN_URLS) {
        const oldest = expiry.keys().next().value;
        if (oldest === undefined) break;
        expiry.delete(oldest);
      }
      if (file && !saveTimer) {
        saveTimer = setTimeout(save, SEEN_SAVE_DELAY_MS);
        saveTimer.unref();
      }
    },
    /** @param {string} url */
    has(url) {
      const until = expiry.get(url);
      return until !== undefined && until > now();
    },
    /** Write now (used by tests and on shutdown paths). */
    flush() {
      if (saveTimer) clearTimeout(saveTimer);
      save();
    },
  };
}

/**
 * qBittorrent status, search and add. Paths and answers are unchanged from the
 * original server.js; what is new is input validation and the rule that only a
 * URL the server itself returned from a search can be added.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../qbt').createQbt>} deps.qbt
 * @param {ReturnType<typeof import('../qbtSync').createTorrentSync>} [deps.torrents] the synced torrent list
 * @param {{ send: (message: string) => Promise<boolean> }} deps.notifier
 * @param {() => number} [deps.now]
 * @param {boolean} [deps.trial] a trial copy: no background search sweep
 * @param {string} [deps.seenFile] Where the accepted links are kept across restarts
 * @param {string} [deps.foldersFile] Where the show each TV folder is for is kept
 * @param {string} [deps.skipsFile] Which episodes of new packs are still to be skipped
 * @param {import('../logger').Logger} [deps.logger]
 * @param {import('../pinGuard').PinGuard} [deps.pinGuard] Required to delete a download
 * @param {(folder: string, reason: string) => Promise<unknown>} [deps.afterDelete] Lets Plex notice removed files
 * @param {{ purge: (paths: string[], options?: { since?: number }) => Promise<unknown> }} [deps.recycleBin] Empties deleted files out of the Recycle Bin
 * @param {(hash: string, info: { tmdbId: number, type: 'movie' | 'tv', title: string, year: number | null }) => void} [deps.onAdded] Remembers which title a download is for
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {(url: string, engine: string) => Promise<string | null>} [deps.resolvePage] page link -> magnet link
 * @param {() => Promise<{ freeGB: string | number }>} [deps.diskUsage] free space where downloads land
 * @param {string} [deps.mediaDrive] the folder or drive that free space is about
 * @param {number | (() => number)} [deps.lowDiskGB] keep at least this much free after an add
 * @param {() => Promise<string | null>} [deps.tvFolder] where TV downloads are saved
 * @param {ReturnType<typeof import('../firstDrive').createFirstDrive>} [deps.firstDrive] an extra drive, for what this computer has no room for
 * @param {() => Promise<import('../tvLayout').ShowFiles[]>} [deps.shows] the shows in the library, to find the folder one is in
 * @param {(url: string, options?: import('../http').RequestOptions) => Promise<Response>} [deps.jackett] fetches Jackett's download links
 * @param {ReturnType<typeof import('../audioProbe').createAudioProbe>} [deps.audioProbe] reads a result's audio tracks from the file
 * @param {ReturnType<typeof import('../computers').createComputers>} [deps.computers] other computers a download can go to
 */
function downloadRoutes({
  qbt, torrents, notifier, now = Date.now, seenFile, foldersFile, skipsFile, logger, pinGuard, afterDelete, recycleBin, onAdded, tvFolder, firstDrive, shows, jackett,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  resolvePage = resolveWithPlugin, diskUsage, mediaDrive, lowDiskGB = 10, audioProbe, trial = false, computers,
}) {
  const router = express.Router();
  /** @type {TtlCache<{ results: any[], rawCount: number }>} */
  const processedCache = new TtlCache({ maxEntries: 50, now });
  /** Size of each handed-out link, for the free-space check before adding. @type {Map<string, number>} */
  const sizes = new Map();
  /** URLs handed out in search results; the only ones /library/add accepts. */
  const seenUrls = createSeenUrls({ file: seenFile, now, logger, sizes });
  /** What each added torrent is said to need, for as long as qBittorrent does not know. @type {Map<string, number>} */
  const announced = new Map();
  const skips = createEpisodeSkips({ qbt, file: skipsFile, logger, now });
  /**
   * Trackers seen for each info-hash across every search result. Sites list
   * the same file with different trackers; behind WARP no peer can connect in,
   * so each extra tracker is another source of seeds to dial.
   * @type {Map<string, Set<string>>}
   */
  const trackersByHash = new Map();
  /** @param {any[]} results */
  const noteTrackers = (results) => {
    for (const r of results) {
      if (typeof r?.fileUrl !== 'string') continue;
      const hash = infoHashOf(r.fileUrl);
      const found = hash ? trackersOf(r.fileUrl) : [];
      if (!hash || !found.length) continue;
      const set = trackersByHash.get(hash) || new Set();
      for (const t of found) if (set.size < MAX_TRACKERS_PER_HASH) set.add(t);
      trackersByHash.delete(hash); // re-insert: most recently seen last
      trackersByHash.set(hash, set);
    }
    while (trackersByHash.size > MAX_TRACKER_HASHES) trackersByHash.delete(/** @type {string} */ (trackersByHash.keys().next().value));
  };
  /** @param {any[]} results */
  const remember = (results) => {
    const links = results.filter((r) => typeof r?.fileUrl === 'string');
    for (const r of links) {
      sizes.delete(r.fileUrl); // re-insert: most recently seen last, as in seenUrls
      sizes.set(r.fileUrl, Number(r.fileSize) || 0);
    }
    while (sizes.size > MAX_SEEN_URLS) sizes.delete(/** @type {string} */ (sizes.keys().next().value));
    seenUrls.add(links.map((r) => r.fileUrl));
  };

  router.get('/qbt/status', route(async (_req, res) => {
    try {
      const version = await qbt.call('/api/v2/app/version');
      // qBittorrent answers "Forbidden" as plain text when it refuses us.
      const connected = typeof version === 'string' && /^v?\d/.test(version);
      res.json(connected ? { connected, version } : { connected });
    } catch {
      res.json({ connected: false });
    }
  }));

  router.get('/qbt/transfers', route(async (_req, res) => {
    res.json(await qbt.call('/api/v2/transfer/info'));
  }));

  router.get('/qbt/torrents', route(async (_req, res) => {
    const list = torrents ? await torrents.list() : await qbt.call('/api/v2/torrents/info?sort=added_on&reverse=true');
    // Audio checks are short-lived scratch torrents, not downloads.
    const shown = Array.isArray(list) ? list.filter((t) => !tagsOf(t).includes(PROBE_TAG)) : [];
    res.json(shown.slice(0, MAX_TORRENTS_LISTED).map(publicTorrent));
  }));

  // Delete a download and its files, behind the same PIN (and lockout) as
  // deleting from Plex. Only a torrent qBittorrent has right now can be named.
  router.post('/qbt/delete', route(async (req, res) => {
    if (!pinGuard) throw new AppError(503, 'Deleting is turned off');
    const verdict = pinGuard.check(req.body?.pin, res.locals.user?.clientKey || req.ip);
    if (!verdict.ok) throw new AppError(verdict.status, verdict.error);
    const hash = String(req.body?.hash ?? '').toLowerCase();
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) throw new AppError(400, 'Missing download id');

    const found = await qbt.call(`/api/v2/torrents/info?hashes=${hash}`);
    const torrent = Array.isArray(found) ? found.find((t) => t?.hash === hash) : undefined;
    if (!torrent) throw new AppError(404, 'That download is no longer in qBittorrent');

    downloadStopped(hash);
    const paths = await ownPaths(torrent, () => qbt.call(`/api/v2/torrents/files?hash=${hash}`));
    const startedAt = now();
    const answer = await qbt.call('/api/v2/torrents/delete', {
      method: 'POST',
      headers: FORM,
      body: `hashes=${hash}&deleteFiles=true`,
    });
    assertAccepted(answer, 'delete it');
    logger?.info('deleted a download and its files', { name: torrent.name, bytes: torrent.size });
    // If Plex had it, a scan of that folder makes Plex drop it too. qBittorrent
    // removes the files a moment after it answers, so wait until they are gone:
    // a scan that still sees the file keeps the movie in Plex.
    waitUntilGone(paths)
      .then(async () => {
        if (afterDelete) await afterDelete(torrent.save_path, `deleted: ${torrent.name}`).catch(() => undefined);
        // qBittorrent can be set to move deleted files to the Recycle Bin.
        await recycleBin?.purge(paths, { since: startedAt });
      })
      .catch(() => undefined);
    torrents?.markStale(); // the next list shows the change
    res.json({ success: true, name: torrent.name, freedBytes: Number(torrent.size) || 0 });
  }));

  /**
   * qBittorrent 5 renamed pause/resume to stop/start; older versions answer 404 to the new names.
   * @param {string} hash @param {boolean} pause
   */
  async function setPaused(hash, pause) {
    const [modern, legacy] = pause ? ['stop', 'pause'] : ['start', 'resume'];
    const send = (/** @type {string} */ name) => qbt.call(`/api/v2/torrents/${name}`, { method: 'POST', headers: FORM, body: `hashes=${hash}` });
    let answer = await send(modern);
    if (answer === 'Not Found') answer = await send(legacy);
    assertAccepted(answer, pause ? 'pause it' : 'resume it');
  }

  // Pause or resume a download.
  router.post('/qbt/pause', route(async (req, res) => {
    const hash = String(req.body?.hash ?? '').toLowerCase();
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) throw new AppError(400, 'Missing download id');
    const pause = req.body?.paused !== false;
    if (pause) downloadStopped(hash);
    await setPaused(hash, pause);
    torrents?.markStale(); // the next list shows the change
    res.json({ success: true, paused: pause });
  }));

  // Take a torrent out of qBittorrent. Finished: the file is kept (stops
  // seeding; it stays in Plex). Unfinished: the partial file is useless, so it
  // is deleted too, but only once the page has shown the warning and the user
  // confirmed (confirmPartial). No PIN, so nothing finished may be lost here: a
  // season can hold episodes that are done, or that the library had already.
  router.post('/qbt/remove', route(async (req, res) => {
    const hash = String(req.body?.hash ?? '').toLowerCase();
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) throw new AppError(400, 'Missing download id');
    const found = await qbt.call(`/api/v2/torrents/info?hashes=${hash}`);
    const torrent = Array.isArray(found) ? found.find((t) => t?.hash === hash) : undefined;
    if (!torrent) throw new AppError(404, 'That download is no longer in qBittorrent');
    const finished = Number(torrent.progress) >= 1;
    if (!finished && req.body?.confirmPartial !== true) {
      throw new AppError(409, 'That download is not finished. Removing it deletes the partial file; confirm to go ahead.');
    }
    const paths = finished ? [] : await ownPaths(torrent, () => qbt.call(`/api/v2/torrents/files?hash=${hash}`));
    if (!finished) {
      // While it checks files it finds on the drive, progress is about the check.
      if (/^checking/i.test(String(torrent.state || ''))) throw new AppError(409, 'qBittorrent is still checking its files. Try again in a few minutes.');
      const files = await qbt.call(`/api/v2/torrents/files?hash=${hash}`);
      const done = (Array.isArray(files) ? files : []).filter((f) => Number(f?.progress) >= 1 && FINISHED_VIDEO.test(String(f.name)) && !/\bsample\b/i.test(String(f.name)));
      if (done.length) {
        throw new AppError(409, `${done.length === 1 ? 'One video of it is' : `${done.length} videos of it are`} finished and would be deleted too. Pause it to keep them, or use Delete, which asks for the PIN.`);
      }
    }
    downloadStopped(hash);
    const startedAt = now();
    assertAccepted(await qbt.call('/api/v2/torrents/delete', {
      method: 'POST',
      headers: FORM,
      body: `hashes=${hash}&deleteFiles=${finished ? 'false' : 'true'}`,
    }), 'remove it');
    if (!finished) {
      waitUntilGone(paths)
        .then(() => recycleBin?.purge(paths, { since: startedAt }))
        .catch(() => undefined);
    }
    logger?.info(finished ? 'removed a torrent from qBittorrent (files kept)' : 'stopped an unfinished download and deleted its partial file', {
      name: torrent.name,
      progress: torrent.progress,
    });
    // A finished download removed before the minute-by-minute Plex check saw
    // it would never be scanned in; ask Plex now.
    if (finished && afterDelete) afterDelete(torrent.save_path, `removed from qBittorrent: ${torrent.name}`).catch(() => undefined);
    torrents?.markStale(); // the next list shows the change
    res.json({ success: true, name: torrent.name, partialDeleted: !finished });
  }));

  // A plugin whose site hangs never finishes, so its search stays "Running"
  // and keeps its Python processes alive. qBittorrent allows 5 running
  // searches per session; once stuck ones fill those, new searches fail or
  // come back thin. Delete each search a minute after it starts (the page has
  // long stopped asking by then; added links are remembered separately).
  /** @type {Map<number, number>} search id -> started at */
  const searches = new Map();
  const sweepSearches = async () => {
    for (const [id, startedAt] of searches) {
      if (now() - startedAt < SEARCH_LIFETIME_MS) continue;
      searches.delete(id);
      // Stop first so the plugin processes end, then forget the search.
      await qbt.call('/api/v2/search/stop', { method: 'POST', headers: FORM, body: `id=${id}` }).catch(() => undefined);
      await qbt.call('/api/v2/search/delete', { method: 'POST', headers: FORM, body: `id=${id}` }).catch(() => undefined);
    }
  };
  // A trial copy never starts this timer: it would stop searches on the live qBittorrent.
  if (!trial) {
    const sweepTimer = setInterval(() => { sweepSearches().catch(() => undefined); }, SEARCH_SWEEP_MS);
    sweepTimer.unref();
    setInterval(() => { skips.check().catch(() => undefined); checkLate().catch(() => undefined); }, SKIPS_CHECK_MS).unref();
  }

  router.post('/library/search', route(async (req, res) => {
    const query = textParam(req.body?.query, 'query', { max: 200 });
    await sweepSearches();
    const started = await qbt.call('/api/v2/search/start', {
      method: 'POST',
      headers: FORM,
      body: `pattern=${encodeURIComponent(query)}&plugins=enabled&category=all`,
    });
    if (Number.isInteger(started?.id)) searches.set(started.id, now());
    res.json(started);
  }));

  /**
   * A search call that says plainly when qBittorrent no longer has that search
   * (it was started before a qBittorrent or session restart), instead of
   * handing the page "Not Found" to poll until it gives up.
   * @param {string} endpoint
   */
  const searchCall = async (endpoint) => {
    const answer = await qbt.call(endpoint);
    if (answer === 'Not Found') throw new AppError(410, 'That search expired. Tap Find Downloads again.');
    return answer;
  };

  router.get('/library/search/:id/status', route(async (req, res) => {
    const id = intParam(req.params.id, 'search id', { min: 0 });
    res.json(await searchCall(`/api/v2/search/status?id=${id}`));
  }));

  router.get('/library/search/:id/processed', route(async (req, res) => {
    const id = intParam(req.params.id, 'search id', { min: 0 });
    // The movie's runtime (from TMDB, sent by the page) gives each file's bitrate.
    const runtime = intParam(req.query.runtime, 'runtime', { min: 0, max: 1000, fallback: 0 });
    // The title (and a movie's year): sites match loosely, so a search for
    // "Corporate Retreat" also brings back "Corporate Love Story".
    const title = textParam(req.query.title, 'title', { max: 300, required: false }) || '';
    const year = intParam(req.query.year, 'year', { min: 0, max: 3000, fallback: 0 });
    // A search for one season of a show: keep only that season, packs first.
    const season = intParam(req.query.season, 'season', { min: 0, max: MAX_SEASON, fallback: -1 });
    // A whole-show search: how many seasons have aired, so "S01-S03" is known to be all of them.
    const seasonCount = intParam(req.query.seasons, 'seasons', { min: 0, max: MAX_SEASON, fallback: -1 });
    // A season search: an episode's runtime and how many have aired give a
    // pack's or an episode's bitrate the way a movie's runtime does.
    const episodeRuntime = intParam(req.query.epRuntime, 'episode runtime', { min: 0, max: MAX_EPISODE_RUNTIME, fallback: 0 });
    const seasonEpisodes = intParam(req.query.episodes, 'episodes', { min: 0, max: MAX_SEASON_EPISODES, fallback: 0 });
    // A film search: episodes of a series that shares the name are not it.
    const film = req.query.type === 'movie';
    const cacheKey = `${id}:${film}:${runtime}:${title}:${year}:${season}:${seasonCount}:${episodeRuntime}:${seasonEpisodes}`;
    const cached = processedCache.peek(cacheKey)?.value;
    // The page asks about once a second: when nothing was found since, spare qBittorrent the whole list.
    if (cached) {
      const status = await qbt.call(`/api/v2/search/status?id=${id}`).catch(() => null);
      const total = Number((Array.isArray(status) ? status[0] : status)?.total);
      if (Math.min(total, MAX_RESULTS_SCANNED) === cached.rawCount) return res.json({ results: cached.results, total: cached.rawCount });
    }
    // A whole show finds well over 100 results; packs from slower sites came after the first 100.
    const raw = await searchCall(`/api/v2/search/results?id=${id}&limit=${MAX_RESULTS_SCANNED}&offset=0`);
    if (!Array.isArray(raw?.results)) return res.json(cached ? { results: cached.results } : { results: [] });

    if (cached && raw.results.length === cached.rawCount) {
      return res.json({ results: cached.results, total: cached.rawCount });
    }

    // Before duplicates are dropped: their trackers still help the copy that's kept.
    noteTrackers(raw.results);
    const ranked = raw.results
      .filter((/** @type {any} */ r) => typeof r?.fileName === 'string' && addable(r))
      .map((/** @type {any} */ r) => {
        const withQuality = { ...r, quality: parseQuality(r.fileName, Number(r.fileSize) || 0) };
        const eps = parseEpisodes(r.fileName);
        return {
          ...withQuality, ...rankResult(withQuality, runtime), eps,
          // Shown for a season, not ranked on: the movie targets would sink most TV encodes.
          ...(runtime ? {} : { bitrateMbps: bitrateMbps(Number(r.fileSize) || 0, seasonRuntime(eps, season, episodeRuntime, seasonEpisodes)) }),
          scope: releaseScope(r.fileName, Math.max(seasonCount, 0)),
        };
      })
      .filter(keepResult)
      .filter((/** @type {any} */ r) => matchesTitle(r.fileName, title, year))
      .filter((/** @type {any} */ r) => !film || !isSeriesRelease(r.fileName, title))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => b.rank - a.rank)
      .filter(firstOfEachRelease());
    let processed;
    if (season >= 0) {
      // Single episodes outrank packs on seeds, so a plain top 10 had no packs left.
      const ofSeason = ranked.filter((/** @type {any} */ r) => r.eps && r.eps.season === season && seasonOf(r.fileName) === season);
      const packs = ofSeason.filter((/** @type {any} */ r) => !r.eps.episodes.length).slice(0, MAX_SEASON_PACKS);
      const singles = ofSeason.filter((/** @type {any} */ r) => r.eps.episodes.length).slice(0, MAX_SEASON_SINGLES);
      processed = [...packs, ...singles];
    } else if (seasonCount >= 0) {
      // The whole show: complete packages first, then bundles of several
      // seasons, then single seasons, then episodes.
      /** @param {string} kind @param {number} max */
      const take = (kind, max) => ranked.filter((/** @type {any} */ r) => r.scope.kind === kind).slice(0, max);
      processed = [
        ...take('complete', MAX_SHOW_COMPLETE), ...take('seasons', MAX_SHOW_BUNDLES),
        ...take('season', MAX_SEASON_PACKS), ...take('episode', MAX_SHOW_EPISODES),
        ...take('unknown', MAX_SHOW_EPISODES),
      ];
    } else {
      processed = ranked.slice(0, MAX_RESULTS_SHOWN);
    }

    remember(processed);
    processedCache.set(cacheKey, { results: processed, rawCount: raw.results.length }, PROCESSED_CACHE_MS);
    res.json({ results: processed, total: raw.results.length });
  }));

  /** @param {string} [tag] @returns {Promise<Set<string>>} hashes of the torrents qBittorrent has (with that tag) */
  const listHashes = async (tag) => new Set((await listTorrents(tag)).map((t) => t?.hash).filter(Boolean));
  /** @param {string} [tag] @returns {Promise<any[]>} */
  const listTorrents = async (tag) => {
    const list = await qbt.call(`/api/v2/torrents/info${tag ? `?tag=${tag}` : ''}`);
    // An unreadable list is not an empty one: what is in it must be left alone.
    if (!Array.isArray(list)) throw new AppError(502, 'qBittorrent did not give its list of downloads. Try again.');
    return list;
  };

  /** Which drive a folder is on, or null when it cannot be told. @param {unknown} folder */
  const driveOf = (folder) => (typeof folder === 'string' && folder ? fs.promises.stat(folder).then((s) => s.dev, () => null) : Promise.resolve(null));

  /** Bytes that downloads under way will still take on the drive the free space is about. @param {any[]} list */
  const stillToCome = async (list) => {
    const hashes = new Set(list.map((t) => t?.hash));
    for (const hash of announced.keys()) if (!hashes.has(hash)) announced.delete(hash);
    const drive = await driveOf(mediaDrive);
    let sum = 0;
    for (const t of list) {
      if (Number(t?.progress) >= 1 || TAKES_NO_SPACE.test(String(t?.state || '')) || tagsOf(t).includes(PROBE_TAG)) continue;
      // Where it is put together, which can be another drive than where it goes.
      const where = String(t?.download_path || t?.save_path || '');
      // Not asked of the extra drive, which may hang.
      if (firstDrive?.holds(where)) continue;
      const other = await driveOf(where);
      if (drive !== null && other !== null && other !== drive) continue;
      // A magnet without its file list has no size yet.
      const left = Number(t?.size) > 0 ? Number(t.amount_left) : announced.get(t?.hash);
      sum += Math.max(0, left || 0);
    }
    return sum;
  };

  /** @param {any[]} list what qBittorrent has @param {number} bytes */
  const assertRoom = async (list, bytes) => {
    const disk = await diskUsage?.().catch(() => null);
    if (!disk) return;
    const needGB = bytes / GB;
    const promisedGB = (await stillToCome(list)) / GB;
    const keepFreeGB = typeof lowDiskGB === 'function' ? lowDiskGB() : lowDiskGB;
    if (Number(disk.freeGB) - promisedGB - needGB >= keepFreeGB) return;
    const promised = promisedGB >= 0.1 ? `downloads under way still need ${promisedGB.toFixed(1)} GB, ` : '';
    throw new AppError(507, `Not enough free space: ${disk.freeGB} GB free, ${promised}this needs about ${needGB.toFixed(1)} GB, and ${keepFreeGB} GB is kept free. Delete something first.`);
  };

  /**
   * @param {Set<string>} before
   * @param {string | undefined} known the info-hash, if the link or file tells it
   * @param {string} tag
   * @returns {Promise<string | null>}
   */
  const waitForNewTorrent = async (before, known, tag) => {
    for (let i = 0; i < ADD_CHECKS; i++) {
      // Only Jarvis's own (tagged) adds count, so a torrent added some other
      // way at the same moment is not mistaken for this one.
      const current = await listHashes(tag).catch(() => new Set());
      if (known && current.has(known)) return known;
      // With a known hash, a new one that differs is somebody else's.
      const fresh = known ? undefined : [...current].find((h) => !before.has(h));
      if (fresh) return fresh;
      await sleep(ADD_CHECK_MS);
    }
    return null;
  };

  /** @param {string} tag */
  const forgetTag = (tag) => qbt.call('/api/v2/torrents/deleteTags', { method: 'POST', headers: FORM, body: `tags=${tag}` }).catch(() => undefined);

  /**
   * Links qBittorrent was still fetching when Add gave up on them.
   * Only in memory: after a restart such a torrent still downloads, but without
   * its link to a title and with every episode of a pack.
   * `holds` is set for a package of several seasons.
   * @type {Map<string, { at: number, release: string, holds: Seasons | null, arrived: (hash: string) => void }>} by the tag they were added with
   */
  const late = new Map();
  /** Releases that were added since, from another site. @type {Set<string>} */
  const releasesSince = new Set();
  /** The seasons of shows that were added since. @type {Seasons[]} */
  const seasonsSince = [];
  /** @type {Promise<void> | null} */
  let checkingLate = null;
  const checkLate = () => {
    checkingLate ??= lookForLate().finally(() => { checkingLate = null; });
    return checkingLate;
  };
  async function lookForLate() {
    for (const [tag, link] of late) {
      const [hash] = await listHashes(tag).catch(() => []);
      const waiting = now() - link.at < LATE_MS;
      if (!hash && waiting) continue;
      const twice = releasesSince.has(link.release) || seasonsSince.some((s) => overlap(s, link.holds));
      if (hash && twice) {
        // Paused, not removed: which of the two to keep is the owner's choice.
        const problem = await setPaused(hash, true).then(() => '', (/** @type {any} */ err) => String(err?.message || err));
        if (problem && waiting) continue; // tried again at the next look
        if (problem) logger?.warn('a slow link arrived after the same release was added from another site, and could not be paused', { hash, error: problem });
        else logger?.warn('a slow link arrived after the same release was added from another site, so it was paused', { hash });
      } else if (hash) {
        link.arrived(hash);
      }
      late.delete(tag);
      await forgetTag(tag);
    }
    if (!late.size) {
      releasesSince.clear();
      seasonsSince.length = 0;
    }
  }

  /** Page lookups in progress: repeated taps share one Python run, and at most two run at once. @type {Map<string, Promise<string | null>>} */
  const pageLookups = new Map();
  /** @param {string} url @param {string} engine */
  const lookUpPage = (url, engine) => {
    const running = pageLookups.get(url);
    if (running) return running;
    if (pageLookups.size >= MAX_PAGE_LOOKUPS) throw new AppError(429, 'Still fetching another link. Try again in a few seconds.');
    const lookup = resolvePage(url, engine).finally(() => pageLookups.delete(url));
    pageLookups.set(url, lookup);
    return lookup;
  };

  /**
   * Give a download the trackers every other site listed for the same file
   * (same info-hash). qBittorrent ignores ones it already has.
   * @param {string | undefined} hash
   * @param {string} target the link it was added with
   */
  async function shareTrackers(hash, target) {
    const extra = hash ? [...(trackersByHash.get(hash) || [])].filter((t) => !trackersOf(target).includes(t)) : [];
    if (!hash || !extra.length) return;
    try {
      await qbt.call('/api/v2/torrents/addTrackers', {
        method: 'POST', headers: FORM, body: `hash=${hash}&urls=${encodeURIComponent(extra.join('\n'))}`,
      });
      logger?.info('added trackers other sites list for the same file', { hash, count: extra.length });
    } catch (/** @type {any} */ err) {
      logger?.warn('could not add extra trackers', { hash, error: String(err?.message || err) });
    }
  }

  /**
   * Get what a Jackett download link stands for: Jackett answers with a
   * redirect to a magnet link, or with the .torrent file itself.
   *
   * Jarvis fetches it, not qBittorrent: behind WARP qBittorrent sends every
   * fetch through the tunnel's proxy, which cannot reach 127.0.0.1, so each
   * Jackett add timed out. Jackett itself still reaches the site through WARP.
   * @param {string} url
   * @returns {Promise<{ link: string } | { file: ArrayBuffer }>}
   */
  async function fromJackett(url) {
    if (!jackett) throw new AppError(422, NOT_HANDED_OVER);
    /** @type {Response} */
    let res;
    try {
      res = await jackett(url, { redirect: 'manual', timeoutMs: JACKETT_TIMEOUT_MS, retries: 1 });
    } catch (/** @type {any} */ err) {
      logger?.warn('Jackett did not hand over a torrent', { error: String(err?.message || err) });
      throw new AppError(422, NOT_HANDED_OVER);
    }
    const location = res.headers.get('location') || '';
    if (res.status >= 300 && res.status < 400 && location) {
      await res.arrayBuffer().catch(() => undefined);
      return { link: location };
    }
    const file = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    // A .torrent is a bencoded dictionary: it starts with "d" (0x64). Anything
    // else (an error page) is not a torrent.
    if (res.ok && new Uint8Array(file)[0] === 0x64 && file.byteLength <= MAX_TORRENT_FILE_BYTES) return { file };
    logger?.warn('Jackett answered without a torrent', { status: res.status, bytes: file.byteLength });
    throw new AppError(422, NOT_HANDED_OVER);
  }

  /**
   * Turn a search result's link into what qBittorrent can take: a magnet or
   * web link, or the .torrent file itself. Used by Add and by Check audio.
   * @param {string} url @param {string} title @param {unknown} engineInput
   * @returns {Promise<{ target: string, torrentFile: ArrayBuffer | null }>}
   */
  async function resolveLink(url, title, engineInput) {
    // The site has no login, so without this anyone on the network could make
    // the PC fetch an arbitrary URL or file through qBittorrent.
    if (!seenUrls.has(url)) {
      throw new AppError(403, 'That search has expired. Tap Find Downloads again, then add it.');
    }
    let target = url;
    /** The .torrent itself, when Jackett handed over a file instead of a magnet link. @type {ArrayBuffer | null} */
    let torrentFile = null;
    const linkHash = hashInLink(url);
    if (isJackettLink(url)) {
      const got = await fromJackett(url);
      if ('file' in got) torrentFile = got.file;
      else target = got.link;
    } else if (linkHash) {
      // .../download/<info-hash> links: the hash is the torrent, so
      // skip the site (its domain changes and was unreachable) and use a magnet.
      target = magnetFor(linkHash, title);
    } else if (isPageLink(url)) {
      const engine = textParam(engineInput, 'engine', { max: 40, required: false }) || '';
      const magnet = await lookUpPage(url, engine);
      if (!magnet) throw new AppError(422, "Couldn't get a download link from that site. Try another result.");
      logger?.info('turned a page link into a magnet link with its search plugin', { page: url });
      target = magnet;
    }
    if (!torrentFile && !isSafeTorrentLink(target)) {
      logger?.warn('refused an unsafe torrent link from a search result', { link: target.slice(0, 200) });
      throw new AppError(422, "That result's link points somewhere unsafe (not a magnet or a public web address). Try another result.");
    }
    return { target, torrentFile };
  }

  /**
   * Add one search result (the Add button, and Catch up), on this computer or
   * on another one. The link is always checked and resolved here, where it was
   * found; the other computer gets the magnet link or the .torrent itself.
   * @param {any} input url, title, engine, tmdbId, mediaType, year, releaseName, season, wantEpisodes, computer
   * @param {{ sizeBytes?: number, stop?: () => void }} [known] how much of it will be downloaded, when
   *   that is less than all; `stop` throws when the add is no longer wanted
   * @returns {Promise<{ success: true, hash?: string, duplicate?: boolean }>}
   */
  async function addTorrent(input, known = {}) {
    const url = textParam(input?.url, 'torrent url', { max: MAX_URL_LENGTH });
    const title = textParam(input?.title, 'title', { max: 300, required: false }) || 'Unknown';
    const elsewhere = otherComputer(input);
    if (elsewhere) await elsewhere.assertOnline(input.computer);
    const { target, torrentFile } = await resolveLink(url, title, input?.engine);
    const sizeBytes = known.sizeBytes ?? (sizes.get(url) || 0);
    if (!elsewhere) return addResolved(input, { title, target, torrentFile, sizeBytes, stop: known.stop });
    known.stop?.();
    const answer = await elsewhere.send(input.computer, {
      title, sizeBytes,
      ...(torrentFile ? { torrent: Buffer.from(torrentFile).toString('base64') } : { magnet: target }),
      tmdbId: input.tmdbId, mediaType: input.mediaType, year: input.year,
      releaseName: input.releaseName, season: input.season, wantEpisodes: input.wantEpisodes,
    });
    logger?.info('sent a download to another computer', { computer: input.computer, title });
    return answer;
  }

  /**
   * The other computers, when the request names one. "this" or nothing: this one.
   * @param {any} input
   */
  function otherComputer(input) {
    const id = input?.computer;
    if (id === undefined || id === null || id === THIS) return null;
    if (!computers) throw new AppError(404, 'There is no computer by that name in the settings.');
    computers.find(id);
    return computers;
  }

  /** The add in progress. @type {Promise<unknown>} */
  let adding = Promise.resolve();

  const folderBook = createFolderBook(foldersFile);
  /** @param {string} tvRoot @param {import('../tvLayout').ShowFiles[]} known */
  function noteFolders(tvRoot, known) {
    try {
      folderBook.learn(tvRoot, known);
    } catch (/** @type {any} */ err) {
      logger?.warn('could not write down which show a TV folder is for', { error: String(err?.message || err) });
    }
  }

  /**
   * Give qBittorrent a checked link or .torrent.
   * @param {any} input
   * @param {{ title: string, target: string, torrentFile: ArrayBuffer | null, sizeBytes: number, stop?: () => void }} resolved
   * @returns {Promise<{ success: true, hash?: string, duplicate?: boolean }>}
   */
  function addResolved(input, resolved) {
    // One at a time: "the new one in the list" must be this one.
    const add = adding.then(() => {
      const task = () => addNow(input, resolved);
      return audioProbe ? audioProbe.aside(listedHash(resolved), task) : task();
    });
    adding = add.catch(() => undefined);
    return add;
  }

  /** @type {typeof addResolved} */
  async function addNow(input, { title, target, torrentFile, sizeBytes, stop }) {
    // Which title this is for, so Plex can be matched to it once it's in.
    const tmdbId = Number(input?.tmdbId);
    const year = Number(input?.year);
    /** @param {string | undefined} hash */
    const linkTitle = (hash) => {
      if (!hash || !onAdded || !Number.isInteger(tmdbId) || tmdbId <= 0) return;
      onAdded(hash, {
        tmdbId,
        type: input?.mediaType === 'tv' ? 'tv' : 'movie',
        title,
        year: Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
      });
    };
    // A season added for some missing episodes: don't download the ones already in the library.
    const season = Number(input?.season);
    const want = Array.isArray(input?.wantEpisodes) ? input.wantEpisodes.map(Number).filter((/** @type {number} */ n) => Number.isInteger(n) && n > 0 && n < 1000) : [];
    const picked = input?.mediaType === 'tv' && Number.isInteger(season) && season >= 0 && want.length > 0;
    /** @param {string} hash @param {boolean} [listed] it was in qBittorrent already */
    const skipOwned = async (hash, listed = false) => {
      if (!picked) return;
      const failed = (/** @type {any} */ err) => {
        if (err instanceof AppError) throw err;
        logger?.warn('could not choose the episodes of a pack', { hash, error: String(err?.message || err) });
        return false;
      };
      if (!listed) {
        skips.add(hash, season, want, true).catch(failed);
        return;
      }
      if (!await skips.include(hash, season, want, (bytes) => assertRoom(list, bytes)).catch(failed)) return;
      // Until its list says it is unfinished again, the Plex check would take the old end for the new one.
      for (let i = 0; i < ADD_CHECKS; i++) {
        const [torrent] = await qbt.call(`/api/v2/torrents/info?hashes=${hash}`).catch(() => []) || [];
        if (!(Number(torrent?.progress) >= 1)) break;
        await sleep(ADD_CHECK_MS);
      }
      torrents?.markStale();
    };
    const list = await listTorrents();
    stop?.(); // the wait for its turn may have been long
    const known = listedHash({ target, torrentFile });
    const before = new Set(list.map((t) => t?.hash).filter(Boolean));
    if (known && before.has(known)) {
      const readFiles = () => qbt.call(`/api/v2/torrents/files?hash=${known}`);
      const there = list.find((t) => t.hash === known);
      const tvRoot = firstDrive?.holds(String(there?.content_path || '')) ? firstDrive.tv : await tvFolder?.().catch(() => null) ?? null;
      if (await lostItsFiles(there, readFiles, tvRoot)) {
        // Deleted in Plex or by hand while it was still listed: only the entry is left.
        assertAccepted(await qbt.call('/api/v2/torrents/delete', { method: 'POST', headers: FORM, body: `hashes=${known}&deleteFiles=false` }), 'add it again');
        for (let i = 0; i < ADD_CHECKS && (await listHashes()).has(known); i++) await sleep(ADD_CHECK_MS);
        before.delete(known);
        logger?.info('a finished download had lost its files, so it is added again', { title });
      } else {
        await skipOwned(known, true);
        linkTitle(known);
        await shareTrackers(known, target);
        return { success: true, duplicate: true, hash: known };
      }
    }
    // Made on this computer's own disk and moved to the extra drive after; straight to it only without room here.
    let toFirst = false;
    try {
      await assertRoom(list, sizeBytes);
    } catch (err) {
      toFirst = Boolean(firstDrive?.enabled) && Boolean(await firstDrive?.takes(sizeBytes, list));
      if (!toFirst) throw err;
    }

    // TV goes in the TV library's folder: Plex's Movies library skips episodes,
    // so a season saved with the movies never shows up anywhere.
    /** @type {Record<string, string>} */
    const fields = { tags: JARVIS_TAG };
    // Without a hash to look for, a tag of its own tells this one from others still on their way.
    const ownTag = known ? JARVIS_TAG : `${JARVIS_TAG}-add-${crypto.randomBytes(6).toString('hex')}`;
    if (!known) fields.tags = `${JARVIS_TAG},${ownTag}`;
    if (toFirst && firstDrive) {
      Object.assign(fields, { autoTMM: 'false', downloadPath: firstDrive.incomplete, useDownloadPath: 'true', sequentialDownload: 'true' });
      if (input?.mediaType !== 'tv') fields.savepath = firstDrive.movies;
    }
    // Laid out like the rest of the library: <TV>\<Show>\Season NN\<episodes>.
    if (input?.mediaType === 'tv' && tvFolder) {
      const tvRoot = toFirst && firstDrive ? firstDrive.tv : await tvFolder().catch(() => null);
      if (tvRoot) {
        const releaseName = textParam(input?.releaseName, 'release name', { max: 500, required: false }) || '';
        const id = Number.isInteger(tmdbId) && tmdbId > 0 ? tmdbId : null;
        const inPlex = await shows?.().catch(() => []) ?? [];
        noteFolders(tvRoot, inPlex);
        const plan = await planTvSave({
          tvRoot, title, releaseName,
          tmdbId: id,
          year: Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
          shows: [...inPlex, ...folderBook.shows()],
        });
        if (id) {
          const folder = plan.season === null ? plan.savepath : path.dirname(plan.savepath);
          noteFolders(tvRoot, [{ tmdbId: id, files: [path.join(folder, 'planned')] }]);
        }
        Object.assign(fields, { savepath: plan.savepath, autoTMM: 'false', contentLayout: plan.contentLayout });
        logger?.info('saving a TV download in the TV library', { title, folder: plan.savepath });
      } else {
        logger?.warn('no TV folder found (no TV library in Plex?), so this show is saved with the movies', { title });
      }
    }
    // Nothing is downloaded until the episodes that were not picked are off. qBittorrent makes a
    // full-size file for each one it starts on, and Plex shows that empty file as an episode.
    if (picked) Object.assign(fields, torrentFile ? { stopped: 'true', paused: 'true' } : { stopCondition: 'MetadataReceived' });
    /** @type {string | FormData} */
    let body;
    if (torrentFile) {
      // Upload the file itself (multipart): fetch sets the boundary header.
      body = new FormData();
      body.append('torrents', new Blob([torrentFile], { type: 'application/x-bittorrent' }), 'download.torrent');
      for (const [k, v] of Object.entries(fields)) body.append(k, v);
    } else {
      body = new URLSearchParams({ urls: target, ...fields }).toString();
    }
    stop?.(); // last look: after this it is in qBittorrent
    const answer = await qbt.call('/api/v2/torrents/add', { method: 'POST', headers: torrentFile ? {} : FORM, body });
    let duplicate = false;
    // qBittorrent 5.1+ answers with JSON counts; older versions with "Ok." / "Fails.".
    if (answer && typeof answer === 'object') {
      const ok = Number(answer.success_count) || 0;
      const pending = Number(answer.pending_count) || 0;
      const failed = Number(answer.failure_count) || 0;
      // A failure here is almost always "already in the list".
      if (!ok && !pending && failed) duplicate = true;
      else if (!ok && !pending) throw new AppError(400, 'qBittorrent refused it');
    } else {
      const text = typeof answer === 'string' ? answer.toLowerCase() : '';
      if (text.includes('conflict') || text.includes('fails')) duplicate = true;
      // An empty answer confirms nothing either way; the check below decides.
      else if (text !== 'ok.' && text !== 'ok' && text !== '') {
        throw new AppError(400, typeof answer === 'string' && answer ? answer.slice(0, 200) : 'qBittorrent refused it');
      }
    }
    if (duplicate) {
      linkTitle(known || undefined);
      await shareTrackers(known, target);
      return { success: true, duplicate: true, hash: known };
    }

    // "Accepted" is not "added": for a link qBittorrent must fetch first, it
    // can fail afterwards (a site that hands out a web page instead of a
    // torrent). Wait until the torrent is really in the list.
    const arrived = (/** @type {string} */ found) => {
      announced.set(found, sizeBytes);
      linkTitle(found);
      skipOwned(found);
    };
    const releaseName = String(input?.releaseName || title);
    const release = `${tmdbId || title} ${releaseKey(releaseName)}`;
    const scope = releaseScope(releaseName);
    // A name that does not say which seasons it holds may hold any of them.
    const seasons = input?.mediaType === 'tv' && tmdbId > 0 ? { tmdbId, from: scope.from ?? 0, to: scope.to ?? Infinity } : null;
    // Several seasons in one: a season of it that was added since would be there twice.
    const holds = /^(seasons|complete)$/.test(scope.kind) ? seasons : null;
    const hash = await waitForNewTorrent(before, known, ownTag);
    if (!hash) {
      // It may still come: the page tries the same release from another site meanwhile.
      if (!known) late.set(ownTag, { at: now(), release, holds, arrived });
      // qBittorrent took the link but could not use it (a site handing out a web page instead of a torrent).
      throw new AppError(422, NOT_HANDED_OVER);
    }
    if (late.size) {
      releasesSince.add(release);
      if (seasons) seasonsSince.push(seasons);
    }
    if (!known) forgetTag(ownTag);
    arrived(hash);
    await shareTrackers(hash, target);
    notifier.send(`Asset "${title}" has been successfully added to the download queue.`).catch(() => false);
    return { success: true, hash };
  }

  // Read a result's audio tracks from the file itself (see audioProbe.js).
  router.post('/library/check-audio', route(async (req, res) => {
    if (!audioProbe) throw new AppError(503, 'Checking audio is not available on this PC.');
    const url = textParam(req.body?.url, 'torrent url', { max: MAX_URL_LENGTH });
    const known = infoHashOf(url);
    const ready = known ? audioProbe.cached(known) : null;
    if (ready) { res.json(ready); return; }
    const title = textParam(req.body?.title, 'title', { max: 300, required: false }) || 'Unknown';
    const { target, torrentFile } = await resolveLink(url, title, req.body?.engine);
    const hash = listedHash({ target, torrentFile }) || null;
    res.json(await audioProbe.probe({ target, torrentFile, hash }, () => listHashes()));
  }));

  router.post('/library/add', route(async (req, res) => {
    const added = await addTorrent(req.body || {});
    torrents?.markStale(); // the next list shows the new download
    res.json(added);
  }));

  // A download sent here by the Jarvis on another computer in the config. It
  // checked the link, but the same safety rules are applied again. Browsers
  // cannot use this: they still need a link from a search on this server.
  router.post('/computers/receive', route(async (req, res) => {
    if (!computers || !(await computers.isFromComputer(req, res.locals.user))) {
      throw new AppError(403, 'Only another computer listed in the settings can send downloads here.');
    }
    const title = textParam(req.body?.title, 'title', { max: 300, required: false }) || 'Unknown';
    let target = '';
    /** @type {ArrayBuffer | null} */
    let torrentFile = null;
    if (typeof req.body?.torrent === 'string') {
      const file = Uint8Array.from(Buffer.from(req.body.torrent, 'base64'));
      if (file[0] !== 0x64 || file.byteLength > MAX_TORRENT_FILE_BYTES) throw new AppError(422, NOT_HANDED_OVER);
      torrentFile = file.buffer;
    } else {
      target = textParam(req.body?.magnet, 'torrent url', { max: MAX_MAGNET_LENGTH }) || '';
      if (!isSafeTorrentLink(target)) throw new AppError(422, "That result's link points somewhere unsafe. Try another result.");
    }
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes) || 0);
    const added = await addResolved(req.body, { title, target, torrentFile, sizeBytes });
    torrents?.markStale();
    res.json(added);
  }));

  /**
   * Run one search to the end (for Catch up and Add whole show) and return
   * its results for this title, ranked best first, each with its episodes
   * and the part of the show it holds.
   * @param {string} pattern @param {string} title @param {{ year?: number, country?: string }} show @param {number} [seasonCount]
   * @param {() => void} [stop] throws when the results are no longer wanted
   * @returns {Promise<any[]>}
   */
  async function searchRanked(pattern, title, show, seasonCount = 0, stop = undefined) {
    stop?.();
    const started = await qbt.call('/api/v2/search/start', {
      method: 'POST', headers: FORM, body: `pattern=${encodeURIComponent(pattern)}&plugins=enabled&category=all`,
    });
    const id = started?.id;
    if (!Number.isInteger(id)) throw new AppError(502, 'qBittorrent would not start a search');
    // Not in `searches`: this one is deleted below, and the sweep could take it before its results are read.
    try {
      for (let i = 0; i < CATCHUP_SEARCH_CHECKS; i++) {
        await sleep(CATCHUP_SEARCH_CHECK_MS);
        stop?.();
        const status = await qbt.call(`/api/v2/search/status?id=${id}`).catch(() => null);
        const state = Array.isArray(status) ? status[0]?.status : status?.status;
        if (/stopped/i.test(String(state || ''))) break;
      }
      const raw = await qbt.call(`/api/v2/search/results?id=${id}&limit=${MAX_RESULTS_SCANNED}&offset=0`);
      return (Array.isArray(raw?.results) ? raw.results : [])
        .filter((/** @type {any} */ r) => typeof r?.fileName === 'string' && addable(r) && isReleaseOf(r.fileName, title, show))
        .map((/** @type {any} */ r) => {
          const withQuality = { ...r, quality: parseQuality(r.fileName, Number(r.fileSize) || 0) };
          return {
            ...withQuality, ...rankResult(withQuality, 0),
            eps: parseEpisodes(r.fileName), scope: releaseScope(r.fileName, seasonCount),
          };
        })
        .filter(keepResult)
        .sort((/** @type {any} */ a, /** @type {any} */ b) => b.rank - a.rank);
    } finally {
      await qbt.call('/api/v2/search/delete', { method: 'POST', headers: FORM, body: `id=${id}` }).catch(() => undefined);
    }
  }

  /**
   * The best single download that holds every season of a show, if any.
   * @param {string} title @param {{ year?: number, country?: string }} show @param {number} seasonCount @param {() => void} [stop]
   */
  async function bestComplete(title, show, seasonCount, stop) {
    const ranked = await searchRanked(title, title, show, seasonCount, stop);
    const best = ranked.find((/** @type {any} */ r) => r.scope.kind === 'complete');
    if (best) remember([best]);
    return best || null;
  }

  /**
   * Search one season of a show and pick what to add: the best season pack,
   * or (when there's no pack, or only an episode or two is missing) the best
   * release of each missing episode.
   * @param {string} title @param {{ year?: number, country?: string }} show @param {number} season @param {number[]} missing
   * @param {() => void} [stop]
   */
  async function bestForSeason(title, show, season, missing, stop) {
    const missingSet = new Set(missing);
    const candidates = (await searchRanked(`${title} S${String(season).padStart(2, '0')}`, title, show, 0, stop))
      .filter((/** @type {any} */ r) => r.eps && r.eps.season === season && seasonOf(r.fileName) === season);
    const packs = candidates.filter((/** @type {any} */ r) => !r.eps.episodes.length);
    /** @type {any[]} */
    const picks = [];
    if (packs.length && missing.length > 2) {
      picks.push(packs[0]);
    } else {
      for (const ep of missing) {
        const best = candidates.find((/** @type {any} */ r) => r.eps.episodes.includes(ep) && r.eps.episodes.every((/** @type {number} */ e) => missingSet.has(e)));
        if (best && !picks.includes(best)) picks.push(best);
      }
      const covered = new Set(picks.flatMap((r) => r.eps.episodes));
      if (packs.length && missing.some((e) => !covered.has(e))) picks.splice(0, picks.length, packs[0]);
    }
    remember(picks);
    return picks;
  }

  /**
   * A show being added season by season, by Catch up or Add whole show. One
   * per show, kept a few minutes after it ends so the result can be read.
   * @typedef {object} ShowJob
   * @property {number} tmdbId
   * @property {string} title
   * @property {boolean} active
   * @property {string} message
   * @property {number} at
   * @property {number} season how far it is: the season it is on, counted from 1
   * @property {number} seasons
   * @property {string} cancelled why it is to add nothing more, or ''
   * @property {Set<number>} added seasons it added something for
   * @property {Set<string>} hashes the downloads it added
   * @property {Set<string>} stoppedMeanwhile downloads stopped while an add was under way
   * @property {Promise<unknown> | null} adding the add under way
   */
  /** @type {Map<number, ShowJob>} */
  const jobs = new Map();
  /** @param {ShowJob} job @param {boolean} active @param {string} message */
  const setJob = (job, active, message) => {
    if (!job.cancelled) Object.assign(job, { active, message, at: now() });
  };
  /** @param {ShowJob} job */
  const stopIfCancelled = (job) => () => {
    if (job.cancelled) throw new AppError(409, job.cancelled);
  };

  /**
   * Add nothing more for this job. Resolves once an add already under way is
   * over, so the message counts it and nothing arrives afterwards.
   * @param {ShowJob} job @param {string} why
   */
  async function cancelJob(job, why) {
    if (!job.active) return;
    if (!job.cancelled) {
      job.cancelled = why;
      Object.assign(job, { message: 'Cancelling…', at: now() });
    }
    await job.adding?.catch(() => undefined);
    const count = job.added.size;
    const result = count
      ? `${count} of ${job.seasons} season${job.seasons === 1 ? '' : 's'} had been added; downloads already started stay.`
      : 'Nothing had been added.';
    Object.assign(job, { active: false, message: `${job.cancelled} ${result}`, at: now() });
  }

  /** A download was stopped or deleted: the job that added it adds no more. @param {string} hash */
  function downloadStopped(hash) {
    for (const job of jobs.values()) {
      if (job.hashes.has(hash)) cancelJob(job, 'Cancelled because one of its downloads was stopped or deleted.').catch(() => undefined);
      else if (job.adding) job.stoppedMeanwhile.add(hash);
    }
  }

  /** The show, or part of it, was deleted from the library. @param {number} tmdbId */
  function showDeleted(tmdbId) {
    const job = jobs.get(tmdbId);
    if (job) cancelJob(job, 'Cancelled because the show was deleted.').catch(() => undefined);
  }

  /**
   * One add of a job, noting what it added.
   * @param {ShowJob} job @param {number[]} seasons @param {any} input
   */
  async function addForJob(job, seasons, input) {
    stopIfCancelled(job)();
    job.stoppedMeanwhile.clear();
    job.adding = addTorrent(input, { stop: stopIfCancelled(job) }).then((result) => {
      for (const s of seasons) job.added.add(s);
      // One that was there already is not this job's download.
      if (result.hash && !result.duplicate) {
        job.hashes.add(result.hash);
        if (job.stoppedMeanwhile.has(result.hash)) job.cancelled ||= 'Cancelled because one of its downloads was stopped or deleted.';
      }
    });
    try {
      await job.adding;
    } finally {
      job.adding = null;
    }
    if (job.cancelled) {
      await cancelJob(job, job.cancelled);
      stopIfCancelled(job)();
    }
  }

  // The shows being added right now.
  router.get('/library/catchup', route(async (_req, res) => {
    res.json([...jobs.values()].filter((j) => j.active)
      .map(({ tmdbId, title, message, season, seasons }) => ({ tmdbId, title, message, season, seasons })));
  }));

  router.get('/library/catchup/:tmdbId', route(async (req, res) => {
    const tmdbId = intParam(req.params.tmdbId, 'show id');
    const job = jobs.get(tmdbId);
    if (!job || (!job.active && now() - job.at > CATCHUP_STATUS_MS)) return res.json({ active: false, message: '' });
    res.json({ active: job.active, message: job.message });
  }));

  // Cancel a show's job. Harmless when it has ended.
  router.delete('/library/catchup/:tmdbId', route(async (req, res) => {
    const job = jobs.get(intParam(req.params.tmdbId, 'show id'));
    if (!job?.active) return res.json({ success: true, cancelled: false, message: 'Nothing was being added for this show.' });
    await cancelJob(job, 'Cancelled.');
    res.json({ success: true, cancelled: true, message: job.message });
  }));

  /**
   * Catch up a show: for each season with missing episodes, find and add the
   * best download, skipping the episodes already in the library.
   */
  router.post('/library/catchup', route(async (req, res) => {
    const tmdbId = Number(req.body?.tmdbId);
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) throw new AppError(400, 'Missing show id');
    const title = textParam(req.body?.title, 'title', { max: 300 });
    const year = Number(req.body?.year) || undefined;
    const show = { year, country: /^[A-Z]{2}$/.test(req.body?.country) ? req.body.country : undefined };
    const seasons = (Array.isArray(req.body?.seasons) ? req.body.seasons : [])
      .map((/** @type {any} */ s) => ({
        season: Number(s?.season),
        missing: (Array.isArray(s?.missing) ? s.missing : []).map(Number).filter((/** @type {number} */ n) => Number.isInteger(n) && n > 0 && n < 1000),
      }))
      .filter((/** @type {{ season: number, missing: number[] }} */ s) => Number.isInteger(s.season) && s.season >= 1 && s.season < 200 && s.missing.length)
      .slice(0, 60);
    if (!seasons.length) throw new AppError(400, 'Nothing is missing');
    const computer = req.body?.computer;
    await otherComputer(req.body)?.assertOnline(computer);
    if (jobs.get(tmdbId)?.active) throw new AppError(409, `Already catching up ${title}.`);
    /** @type {ShowJob} */
    const job = {
      tmdbId, title: String(title), active: true, message: 'Starting…', at: now(), season: 0, seasons: seasons.length,
      cancelled: '', added: new Set(), hashes: new Set(), stoppedMeanwhile: new Set(), adding: null,
    };
    jobs.set(tmdbId, job);
    const stop = stopIfCancelled(job);
    res.status(202).json({ success: true, seasons: seasons.length });

    // Add whole show: every season wanted in full. One complete package beats a download per season.
    const whole = req.body?.whole === true;

    (async () => {
      const added = [];
      const notFound = [];
      /** Seasons where some of the picks could not be added. @type {number[]} */
      const incomplete = [];
      if (whole) {
        setJob(job, true, 'Searching for a complete package…');
        try {
          const pack = await bestComplete(title, show, seasons.length, stop);
          if (pack) {
            setJob(job, true, 'Found a complete package. Adding it…');
            await addForJob(job, seasons.map((/** @type {{ season: number }} */ s) => s.season),
              { computer, url: pack.fileUrl, title, engine: pack.engineName, tmdbId, mediaType: 'tv', year, releaseName: pack.fileName });
            logger?.info('added a whole show as one complete package', { title, release: pack.fileName });
            setJob(job, false, `Added a complete package of every season (${pack.quality?.label || 'best quality'}).`);
            notifier.send(`"${title}": the complete show has been added to downloads.`).catch(() => false);
            return;
          }
        } catch (/** @type {any} */ err) {
          stop();
          logger?.warn('whole show: no complete package could be added, adding season by season', { title, error: String(err?.message || err) });
        }
      }
      for (const [n, s] of seasons.entries()) {
        stop();
        job.season = n + 1;
        setJob(job, true, `${whole ? 'No complete package, so building one: finding' : 'Finding'} season ${s.season} (${n + 1} of ${seasons.length})…`);
        try {
          const picks = await bestForSeason(title, show, s.season, s.missing, stop);
          if (!picks.length) { notFound.push(s.season); continue; }
          let failed = 0;
          for (const pick of picks) {
            try {
              await addForJob(job, [s.season], {
                computer, url: pick.fileUrl, title, engine: pick.engineName, tmdbId, mediaType: 'tv', year,
                releaseName: pick.fileName, season: s.season, wantEpisodes: s.missing,
              });
              added.push(pick.fileName);
            } catch (/** @type {any} */ err) {
              stop();
              // One site that does not answer must not cost the other episodes
              failed += 1;
              logger?.warn('catch up: a download could not be added', { title, release: pick.fileName, error: String(err?.message || err) });
            }
          }
          if (failed === picks.length) notFound.push(s.season);
          else if (failed) incomplete.push(s.season);
        } catch (/** @type {any} */ err) {
          stop();
          logger?.warn('catch up: a season could not be added', { title, season: s.season, error: String(err?.message || err) });
          notFound.push(s.season);
        }
      }
      logger?.info('caught up a show', { title, added: added.length, notFound, incomplete });
      const missingText = (notFound.length ? ` Nothing found for season ${notFound.join(', ')}.` : '')
        + (incomplete.length ? ` Some episodes of season ${incomplete.join(', ')} could not be added.` : '');
      setJob(job, false, `Added ${added.length} download${added.length === 1 ? '' : 's'}.${missingText}`);
      notifier.send(`Catch up "${title}": ${added.length} download${added.length === 1 ? '' : 's'} added.${missingText}`).catch(() => false);
    })().catch((/** @type {any} */ err) => {
      if (job.cancelled) {
        logger?.info('stopped adding a show', { title, why: job.cancelled, seasonsAdded: job.added.size });
        return cancelJob(job, job.cancelled);
      }
      logger?.warn('catch up stopped', { title, error: String(err?.message || err) });
      setJob(job, false, "Couldn't finish adding this show. Try again in a minute.");
    });
  }));

  /** Write lazily saved state (the accepted links) before the server stops. */
  const flush = () => seenUrls.flush();
  return Object.assign(router, { flush, bestForSeason, addTorrent, downloadStopped, showDeleted });
}

module.exports = { ownPaths, lostItsFiles, downloadRoutes, isReleaseOf, JARVIS_TAG };
