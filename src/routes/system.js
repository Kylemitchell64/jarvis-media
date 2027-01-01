'use strict';

const express = require('express');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { TtlCache } = require('../cache');
const { route, intParam, mediaType } = require('../security');
const { AppError } = require('../errors');

const JELLYFIN_TTL_MS = 60 * 1000;
const JELLYFIN_CACHE_ENTRIES = 500;

const BYTES_PER_GB = 1024 ** 3;
const HEALTH_TTL_MS = 15 * 1000;
/** How long the status waits for TMDB when it asks after an outage. */
const TMDB_TRIAL_MS = 2000;
const TV_APK_NAME = 'jarvis-tv.apk';
const TV_VERSION_FILE = 'jarvis-tv.version';

/**
 * Health, disk space, notifications, My List, and the TV app download.
 *
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<typeof import('../tmdb').createTmdb>} deps.tmdb
 * @param {import('../http').CircuitBreaker} deps.tmdbBreaker
 * @param {ReturnType<typeof import('../plex').createPlex>} deps.plex
 * @param {ReturnType<typeof import('../qbt').createQbt>} deps.qbt
 * @param {ReturnType<typeof import('../jellyfin').createJellyfin>} [deps.jellyfin]
 * @param {{ send: (message: string) => Promise<boolean>, enabled: boolean }} deps.notifier
 * @param {ReturnType<typeof import('../watchlist').createWatchlists>} deps.watchlists
 * @param {Pick<ReturnType<typeof import('../taste').createRatings>, 'forUser'>} deps.ratings
 * @param {import('../pinGuard').PinGuard} deps.pinGuard
 * @param {() => Promise<string>} deps.getMachineId
 * @param {() => Promise<{ free: number, total: number } | null | undefined>} [deps.extraSpace] room on the extra drive
 * @param {() => boolean} [deps.driveFailing] whether a drive in this computer may fail soon
 * @param {() => boolean} [deps.getSeeding] the current stopSeedingWhenDone choice
 * @param {() => boolean} [deps.plexEvents] whether Plex's event stream is connected
 * @param {() => number} [deps.now]
 * @param {(dir: string) => Promise<{ bsize: number, blocks: number, bavail: number }>} [deps.statfs]
 * @param {() => number} [deps.lowDiskGB] the current low-disk threshold
 * @param {() => number} [deps.seedRemoveMinutes] the current minutes until finished downloads leave qBittorrent
 */
function systemRoutes({ config, tmdb, tmdbBreaker, plex, qbt, jellyfin, notifier, watchlists, ratings, pinGuard, getMachineId, getSeeding, extraSpace, driveFailing = () => false, plexEvents = () => false, now = Date.now, statfs = fsp.statfs, lowDiskGB = () => config.lowDiskGB, seedRemoveMinutes = () => config.seedRemoveMinutes }) {
  const router = express.Router();
  const startedAt = now();
  const tvApkPath = path.join(config.rootDir, 'tv', TV_APK_NAME);
  /** @type {TtlCache<any>} */
  const healthCache = new TtlCache({ maxEntries: 2, now });

  /**
   * A fingerprint of the page's own files. Open pages (the TV app keeps one
   * open for hours) compare it with what they loaded and reload themselves
   * after an update, so a fix reaches every screen without anyone reloading.
   * @type {Promise<string> | null}
   */
  let buildPromise = null;
  const pageBuild = () => {
    buildPromise ??= (async () => {
      const hash = require('node:crypto').createHash('sha1');
      const names = (await fsp.readdir(config.publicDir).catch(() => [])).sort();
      for (const name of names) {
        const data = await fsp.readFile(path.join(config.publicDir, name)).catch(() => null);
        if (data) hash.update(name).update(data);
      }
      return hash.digest('hex').slice(0, 12);
    })();
    return buildPromise;
  };

  async function tvApkInfo() {
    try {
      const stat = await fsp.stat(tvApkPath);
      // "1.42", written by CI beside the APK; older downloads have none.
      const text = await fsp.readFile(path.join(path.dirname(tvApkPath), TV_VERSION_FILE), 'utf8').catch(() => '');
      const version = /^1\.\d{1,6}$/.test(text.trim()) ? text.trim() : '';
      return { available: true, sizeBytes: stat.size, modified: stat.mtimeMs, url: '/tv.apk', version };
    } catch {
      return { available: false };
    }
  }

  async function diskUsage() {
    const [stat, extra] = await Promise.all([statfs(config.mediaDrive), extraSpace?.()]);
    const total = stat.blocks * stat.bsize;
    const free = stat.bavail * stat.bsize;
    const used = total - free;
    // Strings with one decimal: the shape the page has always been given.
    return {
      freeGB: (free / BYTES_PER_GB).toFixed(1),
      usedGB: (used / BYTES_PER_GB).toFixed(1),
      totalGB: (total / BYTES_PER_GB).toFixed(1),
      percentUsed: total > 0 ? ((used / total) * 100).toFixed(0) : '0',
      low: free / BYTES_PER_GB < lowDiskGB(),
      ...(extra ? { extraGB: (extra.free / BYTES_PER_GB).toFixed(1), extraTotalGB: (extra.total / BYTES_PER_GB).toFixed(1) } : {}),
      // Read by the other computers: this one can be sent titles to keep (incoming.js).
      receives: true,
      // Read by the other computers, which then warn before backing up to this one.
      ...(driveFailing() ? { failing: true } : {}),
      // Read by the other computers, so they do not offer this one for downloads.
      ...(config.takesDownloads ? {} : { downloads: false }),
    };
  }

  /**
   * After an outage every page is served from the cache, so nothing would call
   * TMDB and it would be "down" until somebody opened a title that is not kept.
   * Not waited for beyond a moment: its retries can take most of a minute.
   */
  async function tmdbStatus() {
    if (!tmdb.configured) return 'unconfigured';
    if (tmdbBreaker.state === 'half-open') {
      const trial = tmdb.get('/configuration', {}, { refresh: true }).catch(() => undefined);
      await Promise.race([trial, new Promise((resolve) => { setTimeout(resolve, TMDB_TRIAL_MS).unref(); })]);
    }
    return tmdbBreaker.state === 'closed' ? 'ok' : 'down';
  }

  async function serviceStatus() {
    const [tmdbState, plexState, qbtState, jellyfinState] = await Promise.all([
      tmdbStatus(),
      (async () => {
        if (!(await plex.hasToken())) return 'unconfigured';
        return plex.json('/identity').then(() => 'ok', () => 'down');
      })(),
      config.takesDownloads ? qbt.call('/api/v2/app/version').then(
        (version) => (typeof version === 'string' && /^v?\d/.test(version) ? 'ok' : 'down'),
        () => 'down'
      ) : 'unconfigured',
      jellyfin ? jellyfin.status() : Promise.resolve('unconfigured'),
    ]);
    return { tmdb: tmdbState, plex: plexState, qbt: qbtState, jellyfin: jellyfinState };
  }

  // "Play in Jellyfin": the Jellyfin page for a TMDB title, when Jellyfin has it.
  const jellyfinCache = new TtlCache({ maxEntries: JELLYFIN_CACHE_ENTRIES, now });
  router.get('/jellyfin/:type/:id', route(async (req, res) => {
    const type = mediaType(req.params.type);
    const id = intParam(req.params.id, 'id');
    if (!jellyfin?.configured) return res.json({ found: false });
    const item = await jellyfinCache.wrap(`${type}:${id}`, { ttlMs: JELLYFIN_TTL_MS }, () => jellyfin.findByTmdb(type, id));
    res.json(item ? { found: true, url: item.url } : { found: false });
  }));

  const services = () => healthCache.wrap('services', { ttlMs: HEALTH_TTL_MS }, serviceStatus);

  // One call the page makes at startup to learn what this server can do.
  router.get('/health', route(async (_req, res) => {
    const [states, tv, machineId, build] = await Promise.all([services(), tvApkInfo(), getMachineId().catch(() => ''), pageBuild()]);
    res.json({
      ok: true,
      version: config.version,
      commit: config.commit,
      build,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      services: states,
      features: { delete: pinGuard.enabled, notifications: notifier.enabled, tvApp: tv.available, plexEvents: plexEvents() },
      plexMachineId: machineId,
      // On a contributor: where the library is, for the line at the top of its page.
      mainServer: config.mainServer,
      // Addresses for the Connect panel: tailnet-only, so nothing secret.
      connect: {
        jarvis: config.publicUrl || '',
        jellyfin: jellyfin?.configured ? config.jellyfinPublicUrl : '',
        // The tailnet's name: the site's host without the machine name.
        tailnet: config.publicUrl ? new URL(config.publicUrl).hostname.split('.').slice(1).join('.') : '',
      },
      lowDiskGB: lowDiskGB(),
      seedRemoveMinutes: seedRemoveMinutes(),
      stopSeedingWhenDone: getSeeding ? getSeeding() : config.stopSeedingWhenDone,
    });
  }));

  router.get('/disk', route(async (_req, res) => {
    res.json(await diskUsage());
  }));

  // --- My List (each person's own) ---

  // Thumbs up and down (taste.js) are lists of titles, read and changed the same way.
  for (const [at, lists] of /** @type {const} */ ([['/watchlist', watchlists], ['/ratings', ratings]])) {
    router.get(at, route(async (_req, res) => {
      res.json({ items: await lists.forUser(res.locals.user).list() });
    }));

    router.put(`${at}/:type/:id`, route(async (req, res) => {
      const type = mediaType(req.params.type);
      const id = intParam(req.params.id, 'id');
      res.json({ item: await lists.forUser(res.locals.user).add(type, id, req.body) });
    }));

    router.delete(`${at}/:type/:id`, route(async (req, res) => {
      const type = mediaType(req.params.type);
      const id = intParam(req.params.id, 'id');
      res.json(await lists.forUser(res.locals.user).remove(type, id));
    }));
  }

  // --- TV app ---

  router.get('/tv', route(async (_req, res) => {
    res.json(await tvApkInfo());
  }));

  /** Mounted at the site root so it is short to type with a TV remote. */
  const tvApkHandler = route(async (_req, res) => {
    const info = await tvApkInfo();
    if (!info.available) {
      throw new AppError(404, 'The TV app has not been downloaded to this PC yet. Run scripts\\get-tv-app.ps1.');
    }
    res.set('Content-Type', 'application/vnd.android.package-archive');
    res.set('Content-Disposition', `attachment; filename="${TV_APK_NAME}"`);
    res.set('Cache-Control', 'no-store');
    res.sendFile(tvApkPath);
  });

  return { router, tvApkHandler, diskUsage, services };
}

module.exports = { systemRoutes };
