'use strict';

const express = require('express');
const path = require('node:path');
const { statfs: statfsNow } = require('node:fs/promises');
const { TtlCache } = require('./cache');
const { createRequest, CircuitBreaker } = require('./http');
const { createTmdb } = require('./tmdb');
const { createQbt } = require('./qbt');
const { createTorrentSync } = require('./qbtSync');
const { createPlex } = require('./plex');
const { createNotifications } = require('./notifications');
const { createWatchlists } = require('./watchlist');
const { createRatings } = require('./taste');
const { createPlexRatings } = require('./plexRatings');
const { createRequests } = require('./requests');
const { requestRoutes } = require('./routes/requests');
const { createAccess } = require('./access');
const { createAudit } = require('./audit');
const { createDiskWatch } = require('./diskWatch');
const { createAlerts } = require('./alerts');
const { createAlertRules } = require('./alertRules');
const { createServerBackup } = require('./serverBackup');
const { PinGuard } = require('./pinGuard');
const { AppError } = require('./errors');
const { hostGuard, originGuard, securityHeaders, rateLimit, errorHandler, hostnameOf } = require('./security');
const { catalogRoutes } = require('./routes/catalog');
const { downloadRoutes, JARVIS_TAG } = require('./routes/downloads');
const { createAudioProbe, findFfprobe, PROBE_TAG } = require('./audioProbe');
const { plexRoutes } = require('./routes/plex');
const { systemRoutes } = require('./routes/system');
const { accessRoutes } = require('./routes/access');
const { createStack } = require('./stack');
const { createPlexScanner } = require('./plexScan');
const { createJellyfin } = require('./jellyfin');
const { createJellyfinMatcher } = require('./jellyfinMatch');
const { jellyfinRoutes } = require('./routes/jellyfin');
const { createPrefs } = require('./prefs');
const { createHolidayStore } = require('./holidayStore');
const { createHolidayScanner, createWatchedShows } = require('./holidayShows');
const { createHolidayQueue } = require('./holidayQueue');
const { holidayRoutes } = require('./routes/holidays');
const { createSeedCleanup } = require('./seedCleanup');
const { createSeeding } = require('./seeding');
const { createSettings } = require('./settings');
const { readLogTail } = require('./logger');
const { createImportFolder } = require('./importFolder');
const { recentCrashes } = require('./crashLog');
const { qrSvg } = require('./qr');
const { createHistory } = require('./history');
const { createDriveHealth } = require('./driveHealth');
const { importRoutes } = require('./routes/imports');
const { createUpdate } = require('./update');
const { updateRoutes } = require('./routes/update');
const { createComputers, NO_DOWNLOADS } = require('./computers');
const { createTailnet } = require('./tailnet');
const { createShare, MOUNTS } = require('./share');
const { createDeviceMedia } = require('./deviceMedia');
const { createFirstDrive } = require('./firstDrive');
const { createBackups, OWN, DRIVE } = require('./backups');
const { createCaptions } = require('./captions');
const { createIncoming } = require('./incoming');
const { createRestart } = require('./restart');
const { createDeviceFiles } = require('./deviceFiles');
const { shareRoutes } = require('./routes/share');
const { setupRoutes } = require('./routes/setup');
const { createLiveTv } = require('./livetv');
const { createTvSchedule } = require('./tvSchedule');
const { createTvStream } = require('./tvStream');
const { createAds } = require('./ads');
const { createAdBreakScanner, findFfmpeg } = require('./adbreaks');
const { liveTvRoutes } = require('./routes/livetv');
const { updateConfigFile } = require('./configFile');
const { createSnapshot } = require('./snapshot');
const { createKeptCopies } = require('./keptCopies');
const { copyRoutes } = require('./routes/copies');
const { computerRoutes } = require('./routes/computers');

const LOG_LINES_DEFAULT = 200;
const LOG_LINES_MAX = 500;
const CRASH_DAYS = 30;
const { createSourceHealth } = require('./sourceHealth');
const { createRecycleBin } = require('./recycleBin');
const { createVpnCheck } = require('./vpn');
const { setPluginProxy } = require('./python');
const { createPlexMatcher } = require('./plexMatch');
const { staticAssets } = require('./staticAssets');
const { createImageCache } = require('./images');
const { imageRoutes } = require('./routes/images');
const { createWarmup } = require('./warmup');
const { createPlexEvents } = require('./plexEvents');

const INTER_FONT = require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2');
/** The file name stays the same across font updates, so a month, not forever. */
const FONT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const { jsonCompression } = require('./compression');

const JSON_BODY_LIMIT = '32kb';
/** The Tailscale app's download page: the first QR code on the Connect panel. */
const TAILSCALE_DOWNLOAD = 'https://tailscale.com/download';
/** A 10 MB .torrent as base64, sent by another computer's Jarvis. */
const RECEIVE_BODY_LIMIT = '15mb';
const API_REQUESTS_PER_MINUTE = 1200;
const THUMBS_PER_MINUTE = 900;
const TMDB_CACHE_ENTRIES = 800;

/**
 * Build the Express app. Everything that touches the outside world (network,
 * clock, registry, disk) is passed in, so tests can run the real routes
 * against fakes.
 *
 * @param {object} deps
 * @param {import('./config').Config} deps.config
 * @param {import('./logger').Logger} deps.logger
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {() => number} [deps.now]
 * @param {() => number} [deps.holidayNow] the date the holidays go by, so that it can be set on its own
 * @param {() => Promise<string>} [deps.readPlexToken]
 * @param {(file: string) => Promise<boolean>} [deps.fileExists]
 * @param {(dir: string) => Promise<{ bsize: number, blocks: number, bavail: number }>} [deps.statfs]
 * @param {string} [deps.machineName]
 * @param {Partial<Parameters<typeof createStack>[0]>} [deps.stackOptions] fakes for the stack supervisor
 * @param {Partial<Parameters<typeof import('./restart').createRestart>[0]>} [deps.restartOptions] fake restarts, for tests
 * @param {() => Promise<string>} [deps.driveHealthRun] fake drive health check, for tests
 * @param {{ status: () => Promise<{ state: string, checkedAt: number }> }} [deps.vpnCheck] fake for the WARP tunnel check
 * @param {{ purge: (paths: string[], options?: { since?: number }) => Promise<unknown> }} [deps.recycleBin] fake Recycle Bin for tests
 * @param {string} [deps.plexDir] where Plex's databases are, for tests
 * @param {(host: string) => Promise<string[]>} [deps.lookup] fake name lookup for tests
 * @param {ReturnType<typeof createTailnet>} [deps.tailnet] fake Tailscale status for tests
 * @param {Partial<Pick<Parameters<typeof createUpdate>[0], 'rootDir' | 'run' | 'launch' | 'isAlive' | 'platform' | 'request' | 'idle'>>} [deps.updateOptions] git, gh and the deploy script (on Linux, systemctl); faked by tests and the preview
 */
function createApp({ config, logger, fetchImpl, sleep, now, readPlexToken, fileExists, statfs, machineName, stackOptions, driveHealthRun, vpnCheck, plexDir, lookup, tailnet = createTailnet(), updateOptions = {}, restartOptions = {}, holidayNow = now, recycleBin: bin = createRecycleBin({ logger, sleep, now }) }) {
  /** @param {string} service */
  // A trial copy contacts no upstream service at all (see http.js).
  const requestFor = (service) => createRequest({ service, fetchImpl, sleep, trial: config.trial });

  const tmdbBreaker = new CircuitBreaker({ service: 'TMDB', now });
  const tmdb = createTmdb({
    apiKey: config.tmdbApiKey,
    baseUrl: config.tmdbBaseUrl,
    request: requestFor('TMDB'),
    cache: new TtlCache({ maxEntries: TMDB_CACHE_ENTRIES, now }),
    breaker: tmdbBreaker,
  });
  const qbt = createQbt({ baseUrl: config.qbtBaseUrl, request: requestFor('qBittorrent') });
  // One incremental copy of the torrent list, shared by Downloads and the Plex scanner.
  const torrents = createTorrentSync({ qbt, now });
  const plex = createPlex({
    baseUrl: config.plexBaseUrl,
    request: requestFor('Plex'),
    token: config.plexToken,
    // A contributor may still have a signed-in Plex installed; it is not used.
    readToken: config.mainServer ? async () => '' : readPlexToken,
  });
  const jellyfin = createJellyfin({
    baseUrl: config.jellyfinBaseUrl,
    apiKey: config.jellyfinApiKey,
    publicUrl: config.jellyfinPublicUrl,
    request: requestFor('Jellyfin'),
    logger,
  });
  const notifier = createNotifications({ file: path.join(config.dataDir, 'notifications.json'), now, logger, trial: config.trial });
  const watchlists = createWatchlists({ dataDir: config.dataDir, firstOwner: config.accessOwners[0], now, logger });
  const ratings = createRatings({ dataDir: config.dataDir, firstOwner: config.accessOwners[0], now, logger });
  const prefs = createPrefs({ dataDir: config.dataDir, logger });
  const access = createAccess({
    mode: config.accessMode,
    owners: config.accessOwners,
    members: config.accessMembers,
    tokenFile: path.join(config.dataDir, 'access-tokens.json'),
    now,
    logger,
  });
  const audit = createAudit({ file: path.join(config.dataDir, 'audit.log'), now, logger });
  const pinGuard = new PinGuard({ pin: config.deletePin, now });
  const stack = createStack({ rootDir: config.rootDir, logger, now, trial: config.trial, ...stackOptions });
  const tunnel = stack.services.some((s) => /sing-box\.exe$/i.test(s.process));
  const vpn = vpnCheck || createVpnCheck({ configured: tunnel, now });
  // Plugins Jarvis runs itself go through the tunnel too (and fail, not leak, when it's down).
  setPluginProxy(tunnel ? 'socks5h://127.0.0.1:40000' : '');
  // plexApi is created below; the callbacks only run later, after a scan.
  const plexMatcher = createPlexMatcher({
    plex, logger, now,
    dataFile: path.join(config.dataDir, 'download-titles.json'),
    onFixed: () => plexApi.invalidate(),
  });
  // plexApi is created below; getLibrary only runs later.
  const jellyfinMatcher = createJellyfinMatcher({ jellyfin, getLibrary: () => plexApi.getLibrary(), logger });
  const plexScanner = createPlexScanner({
    plex, qbt, logger, now,
    noPlex: Boolean(config.mainServer),
    listCompleted: torrents.completed,
    onScanned: () => plexApi.invalidate(),
    onDownloadScanned: (torrent) => plexMatcher.afterScan(torrent),
    handledFile: path.join(config.dataDir, 'plex-scanned.json'),
    // Jellyfin watches the same folders; tell it whenever Plex is told.
    onFolder: (folder, added) => {
      jellyfin.folderChanged(folder).catch((e) => logger?.warn('Jellyfin did not take a folder change', { error: String(e?.message || e) }));
      jellyfinMatcher.afterScan();
      if (added) captions.wake();
    },
    onAll: () => {
      jellyfin.scanAll().catch((e) => logger?.warn('Jellyfin did not start a scan', { error: String(e?.message || e) }));
      jellyfinMatcher.afterScan();
    },
  });
  // Settings the owner changes from the page; read live by what uses them.
  const settings = createSettings({ config, configFile: path.join(config.rootDir, 'jarvis-config.json'), logger });
  const seedCleanup = createSeedCleanup({
    qbt, notifier, logger, now,
    afterMinutes: settings.seedRemoveMinutes,
    tag: JARVIS_TAG,
    noticedFile: path.join(config.dataDir, 'stalled-reported.json'),
    isScannedIn: (hash) => plexScanner.isHandled(hash),
  });
  // Stop sharing finished downloads right away, or share until seedCleanup removes them.
  const seeding = createSeeding({
    qbt, logger, stopWhenDone: config.stopSeedingWhenDone,
    configFile: path.join(config.rootDir, 'jarvis-config.json'),
  });
  const sourceHealth = createSourceHealth({
    qbt, notifier, logger, now,
    dataFile: path.join(config.dataDir, 'source-health.json'),
    sourcesFile: path.join(config.searchSourcesDir, 'sources.json'),
  });

  // Other computers running Jarvis that a download can be sent to.
  const computers = createComputers({ name: config.computerName, others: config.otherComputers, mainServer: config.mainServer, request: requestFor('The other computer'), lookup, now, logger,
    tailnet,
    shareOnlyFile: path.join(config.dataDir, 'share-only.json'),
    save: (others) => updateConfigFile(path.join(config.rootDir, 'jarvis-config.json'), (cfg) => {
      cfg.computers = { ...cfg.computers, others };
    }, logger),
  });
  const deviceFiles = createDeviceFiles({
    computers, plex, now, logger, exists: fileExists,
    dataFile: path.join(config.dataDir, 'deleted-files.json'),
    onChange: () => plexApi.invalidate(),
  });
  /**
   * The first folder of a Plex library that is on this computer. Another computer's folder is
   * mounted read-only and can come first: a download saved there never leaves the incomplete folder.
   * @param {'movie' | 'show'} type
   * @returns {Promise<string | null>}
   */
  const ownPlexFolder = async (type) => {
    const sections = (await plex.json('/library/sections')).Directory || [];
    return sections.filter((/** @type {any} */ s) => s.type === type)
      .flatMap((/** @type {any} */ s) => (s.Location || []).map((/** @type {any} */ l) => String(l.path)))
      .find((/** @type {string} */ p) => !MOUNTS.test(`${p}/`) && !firstDrive.holds(p)) || null;
  };
  // downloads.tvFolder in the config, the media folders there, or else the Plex TV library's first folder on this computer.
  const tvFolder = async () => {
    if (config.tvDownloadFolder) return config.tvDownloadFolder;
    if (config.mediaFolders.length) return config.mediaFolders.find((m) => m.type === 'show')?.paths[0] || null;
    return ownPlexFolder('show');
  };
  const firstDrive = createFirstDrive({
    folder: config.firstDriveFolder, keepFreeGB: config.firstDriveKeepGB,
    qbt, tvFolder, tag: JARVIS_TAG, notTag: PROBE_TAG, logger, now, statfs,
    onRescued: (hash) => plexScanner.forget(hash),
    onChange: () => { if (!config.trial && !config.mainServer) deviceMedia.check(); },
  });
  /** This computer's own library folder for films or shows. @param {'movie' | 'tv'} kind */
  const ownFolder = async (kind) => {
    if (kind === 'tv') return tvFolder();
    if (config.mediaFolders.length) return config.mediaFolders.find((m) => m.type === 'movie')?.paths[0] || null;
    return ownPlexFolder('movie');
  };
  const roomAt = async (/** @type {string} */ folder) => {
    const s = await (statfs || statfsNow)(folder);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  };
  const BYTES_PER_GB = 1024 ** 3;
  let extraRoom = { free: 0, total: 0 };
  // Whether nobody is watching. Not known counts as watching.
  const idle = () => Promise.all([plex.json('/status/sessions').then((mc) => (mc.Metadata || []).length > 0), jellyfin.playing()])
    .then((watching) => !watching.some(Boolean), () => false);
  const downloadList = async () => {
    const list = await qbt.call('/api/v2/torrents/info');
    if (!Array.isArray(list)) throw new Error('qBittorrent did not say what it has');
    return list;
  };
  const mediaSections = async () => ((await plex.json('/library/sections')).Directory || []).filter((/** @type {any} */ s) => /^(movie|show)$/.test(s.type) && /^\d+$/.test(String(s.key)));
  const rootsOf = (/** @type {any} */ s) => (s.Location || []).map((/** @type {any} */ l) => String(l.path));
  /** Every film and episode Plex lists, by library. */
  const libraries = async () => Promise.all((await mediaSections()).map(async (/** @type {any} */ s) => ({
    kind: /** @type {'movie' | 'tv'} */ (s.type === 'show' ? 'tv' : 'movie'),
    roots: rootsOf(s),
    items: (await plex.json(`/library/sections/${s.key}/all?type=${s.type === 'show' ? 4 : 1}`)).Metadata || [],
  })));
  // Before a restart or a rewrite of files, Live TV and other computers count too. liveTv and share are created below.
  const nothingPlaying = async () => !liveTv.watching() && !share.inUse() && idle();
  const ffmpeg = findFfmpeg();
  // Captions without descriptions of sounds.
  const captions = createCaptions({
    enabled: settings.cleanCaptions, libraries, ffmpeg, logger, now,
    idle: nothingPlaying,
    roots: async () => (await mediaSections()).flatMap(rootsOf),
    downloads: async () => (config.takesDownloads ? downloadList() : []),
    scanFolder: (folder, reason) => plexScanner.scanFolder(folder, reason, false),
    dataFile: path.join(config.dataDir, 'captions.json'),
    workDir: path.join(config.rootDir, 'cache', 'captions'),
  });
  // What Jarvis put beside videos goes with them.
  const tidyCaptions = (/** @type {string[]} */ paths) => captions.deleted(paths).catch((e) => logger?.warn('could not tidy up captions after a delete', { error: String(e?.message || e) }));
  // Every delete from the page ends here.
  const recycleBin = {
    purge: async (/** @type {string[]} */ paths, /** @type {{ since?: number } | undefined} */ options = undefined) => {
      await tidyCaptions(paths);
      return bin.purge(paths, options);
    },
  };
  // Where titles are stored, and copying watched ones to another drive.
  const backups = createBackups({
    logger, now, notify: (text) => { notifier.send(text).catch(() => false); },
    places: async () => {
      const [movies, tv, extra, others] = await Promise.all([ownFolder('movie').catch(() => null), ownFolder('tv').catch(() => null), firstDrive.look(), computers.enabled ? computers.list() : []]);
      /** @type {import('./backups').Place[]} */
      const list = [];
      if (movies && tv) {
        const room = await roomAt(tv).catch(() => null);
        list.push({ id: OWN, name: `${computers.name} (internal)`, computer: computers.name, how: 'direct', failing: driveHealth.failing(false), online: Boolean(room), receives: true, free: room?.free ?? 0, total: room?.total, keep: settings.lowDiskGB() * BYTES_PER_GB, movies, tv, incomplete: path.join(tv, '.jarvis-moving') });
      }
      // One that does not answer for a moment is still connected, and has about the room it had.
      if (extra) extraRoom = extra;
      if (firstDrive.enabled) list.push({ id: DRIVE, name: `${computers.name} (external)`, computer: computers.name, how: 'direct', failing: driveHealth.failing(true), online: extra !== null && !firstDrive.away(), receives: true, busy: extra === undefined, ...extraRoom, keep: firstDrive.keepFreeGB * BYTES_PER_GB, movies: firstDrive.movies, tv: firstDrive.tv, incomplete: firstDrive.incomplete });
      for (const c of others) list.push({ id: c.id, name: c.name, how: 'network', failing: Boolean(c.failing), online: c.online, receives: Boolean(c.receives), free: Number(c.freeGB || 0) * BYTES_PER_GB, total: Number(c.totalGB || 0) * BYTES_PER_GB, keep: settings.lowDiskGB() * BYTES_PER_GB });
      return list;
    },
    placeOf: (file) => (firstDrive.holds(file) ? DRIVE : /^\/mnt\/jarvis\/([a-z0-9-]+)\//.exec(file)?.[1] || OWN),
    downloads: downloadList,
    idle,
    libraries,
    jellyfinFiles: async () => {
      const { movies, episodes } = await jellyfin.listLibrary();
      const filesOfItem = (/** @type {any} */ item) => (item.MediaSources || []).map((/** @type {any} */ s) => String(s?.Path || '')).filter(Boolean);
      return [...movies.map((/** @type {any} */ m) => ({ title: String(m.Id), files: filesOfItem(m) })), ...episodes.map((/** @type {any} */ e) => ({ title: String(e.SeriesId), files: filesOfItem(e) }))];
    },
    onDeleted: tidyCaptions,
    watchedElsewhere: () => jellyfin.watchedFiles().catch(() => null),
    send: async (id, { file, ...what }) => {
      const from = await share.pathOf(file);
      if (!from) throw new Error('that file cannot be shared');
      return computers.offerFile(id, { ...what, share: from });
    },
    deleteItem: plex.deleteItem,
    scanFolder: (folder, reason) => plexScanner.scanFolder(folder, reason),
    dataFile: path.join(config.dataDir, 'drive-backups.json'),
  });
  // Titles that another computer sends here to keep.
  const incoming = createIncoming({
    computers, logger,
    folderFor: ownFolder,
    space: roomAt,
    keepFreeGB: () => settings.lowDiskGB(),
    scanFolder: (folder, reason) => plexScanner.scanFolder(folder, reason),
  });
  // Their media in this computer's libraries. The callbacks only run later.
  const deviceMedia = createDeviceMedia({
    computers, plex, jellyfin, now, logger, drive: firstDrive,
    scanFolder: (folder, reason) => plexScanner.scanFolder(folder, reason),
    onChange: () => {
      plexApi.invalidate();
      jellyfinApi.invalidate();
    },
    dataFile: path.join(config.dataDir, 'device-titles.json'),
  });

  // Each computer keeps a nightly copy of the others' own data, in case a drive dies.
  const keptCopies = createKeptCopies({ computers, dir: path.join(config.dataDir, 'kept'), logger, now, statfs });
  const snapshot = createSnapshot({ dataDir: config.dataDir, workDir: path.join(config.rootDir, 'cache', 'snapshot'), plexDir, logger, now });

  // plexApi is created below; the callbacks only run once the stream is up.
  const plexEvents = createPlexEvents({
    plex, logger,
    onLibraryChange: () => plexApi.invalidate({ keepBuild: true }),
    onHomeChange: () => plexApi.invalidateHome(),
  });
  /** On a computer that is off, or just deleted there. @param {string[]} files */
  const isHidden = (files) => {
    const left = files.filter((f) => !deviceFiles.isGone(f));
    return left.length ? deviceMedia.hidden(left) : files.length > 0;
  };
  // The owner's thumbs and Plex's ratings (plexRatings.js); everyone else's lists as they are.
  const thumbs = createPlexRatings({
    ratings, plex, dataDir: config.dataDir, now, logger,
    library: () => plexApi.getLibrary(),
    changed: () => plexApi.invalidate(),
  });
  const plexApi = plexRoutes({ ratings: thumbs, plex, tmdb, pinGuard, logger, now, sleep, fileExists, recycleBin, deviceFiles, isHidden, live: plexEvents.connected, plexBaseUrl: config.plexBaseUrl, onInvalidate: () => backups.forgetListings(), onListed: () => { thumbs.flush(); }, onShowDelete: (tmdbId) => downloads.showDeleted(tmdbId) });
  const jellyfinApi = jellyfinRoutes({ jellyfin, isHidden, now });
  const system = systemRoutes({
    config, tmdb, tmdbBreaker, plex, qbt, jellyfin, notifier, watchlists, ratings: thumbs, pinGuard, now, statfs,
    getMachineId: plexApi.getMachineId,
    plexEvents: plexEvents.connected,
    getSeeding: () => seeding.stopWhenDone,
    driveFailing: () => driveHealth.failing(), extraSpace: firstDrive.space,
    lowDiskGB: settings.lowDiskGB,
    seedRemoveMinutes: settings.seedRemoveMinutes,
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(hostGuard({ allowedHosts: config.allowedHosts, machineName, tailnet: config.accessMode === 'tailscale' }));
  // A trial copy (JARVIS_TRIAL=1) changes nothing: every request that is not a
  // read gets this answer, before any route runs.
  if (config.trial) {
    app.use((req, _res, next) => {
      if (req.method === 'GET' || req.method === 'HEAD') return next();
      next(new AppError(405, 'This is a trial copy that only checks a new version starts. Changes are refused here; use the live site.'));
    });
  }
  // http://jarvis/ (MagicDNS short name, plain HTTP) -> the HTTPS address, so
  // the page runs in a secure context (needed to install it as an app).
  if (config.accessMode === 'tailscale' && config.publicUrl) {
    app.use((req, res, next) => {
      const host = hostnameOf(req.headers.host);
      if ((req.method === 'GET' || req.method === 'HEAD') && host && !host.includes('.') && host !== 'localhost' && !req.path.startsWith('/api/')) {
        return res.redirect(302, config.publicUrl + req.originalUrl);
      }
      next();
    });
  }
  // Opening the site or the TV app starts anything in the stack that is down.
  app.use((_req, _res, next) => {
    stack.touch();
    next();
  });
  app.use(securityHeaders());
  const receiveBody = express.json({ limit: RECEIVE_BODY_LIMIT });
  app.use('/api/computers/receive', (req, res, next) => (computers.enabled ? receiveBody(req, res, next) : next()));
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(originGuard());

  app.get('/tv.apk', system.tvApkHandler);
  // The web font, from the npm package: the page fetches nothing from another site.
  app.get('/fonts/inter-latin.woff2', (_req, res) => {
    res.sendFile(INTER_FONT, { maxAge: FONT_MAX_AGE_MS, headers: { 'Content-Type': 'font/woff2' } });
  });

  // The page, its scripts and styles: compressed once, and linked as
  // /file?v=<hash> so phones cache them for good and only re-check the page.
  // Vue is served from node_modules, so the page works without a CDN.
  app.use(staticAssets({
    publicDir: config.publicDir,
    extra: { '/vendor/vue.js': require.resolve('vue/dist/vue.global.prod.js') },
  }));

  // Everything else in public/ (icons, images). "no-cache" means "check with
  // the server first": phones pick up a new version on the next visit.
  app.use(express.static(config.publicDir, {
    setHeaders: (res) => res.set('Cache-Control', 'no-cache'),
  }));

  const api = express.Router();
  // JSON answers go out compressed (posters and other binaries do not).
  api.use(jsonCompression());
  // Write down every change, refused ones included; then who is asking, and may they.
  api.use(audit.middleware());
  api.use(access.identifyMiddleware());
  // Counted per person or device, before the check of what they may do: refused ones count too.
  const thumbLimiter = rateLimit({ windowMs: 60 * 1000, max: THUMBS_PER_MINUTE, now });
  const apiLimiter = rateLimit({ windowMs: 60 * 1000, max: API_REQUESTS_PER_MINUTE, now });
  api.use((req, res, next) => {
    // A library page asks for many posters at once, so they get their own, larger allowance.
    if (req.path === '/plex/thumb' || req.path === '/jellyfin/thumb' || req.path.startsWith('/img/')) return thumbLimiter(req, res, next);
    return apiLimiter(req, res, next);
  });
  api.use(access.authorizeMiddleware());
  api.use(accessRoutes({ access, audit, notifications: notifier, config, prefs, jellyfin, now }));
  api.use(catalogRoutes({ tmdb, ratings: thumbs }));
  api.use(requestRoutes({
    requests: createRequests({ file: path.join(config.dataDir, 'requests.json'), now, logger }),
    notifier,
  }));
  // TMDB posters and backdrops, resized to WebP by Plex and kept on disk.
  const images = createImageCache({
    // Not under data/: the pre-deploy backup copies data/, and a cache needs no backup.
    dir: path.join(config.rootDir, 'cache', 'images'),
    plex,
    request: requestFor('TMDB images'),
    logger,
  });
  api.use(imageRoutes({ images }));
  const warmup = createWarmup({ tmdb, images, logger, now });
  const audioProbe = createAudioProbe({
    qbt, sleep, now, logger,
    ffprobe: findFfprobe(process.env.FFPROBE_PATH),
    // AUDIO_CHECK_DIR: a folder both can use, when qBittorrent runs as another user.
    scratchDir: process.env.AUDIO_CHECK_DIR || path.join(config.dataDir, 'audio-check'),
  });
  /** @type {import('./tvLayout').ShowFiles[]} */
  let knownShows = [];
  const downloads = downloadRoutes({
    qbt, torrents, notifier, now, logger, pinGuard, sleep, recycleBin, trial: config.trial, computers,
    jackett: requestFor('Jackett'),
    onAdded: (hash, info) => {
      plexScanner.forget(hash);
      plexMatcher.remember(hash, info);
    },
    // While Plex is not answering, the last it said: a new season then still finds its show's folder.
    shows: async () => {
      try {
        const { shows, index } = await plexApi.getLibrary();
        knownShows = shows.map((s) => ({ tmdbId: s.tmdbId, files: index.get(s.key)?.files || [] }));
      } catch (/** @type {any} */ err) {
        logger?.warn('Plex did not say which folder each show is in; using what it said last', { known: knownShows.length, error: String(err?.message || err) });
      }
      return knownShows;
    },
    tvFolder, firstDrive,
    seenFile: path.join(config.dataDir, 'seen-links.json'),
    foldersFile: path.join(config.dataDir, 'show-folders.json'),
    skipsFile: path.join(config.dataDir, 'episode-skips.json'),
    afterDelete: (folder, reason) => plexScanner.scanFolder(folder, reason),
    diskUsage: system.diskUsage,
    mediaDrive: config.mediaDrive,
    lowDiskGB: settings.lowDiskGB,
    audioProbe,
  });
  // A computer that only shares files has no qBittorrent: say so, instead of an error about one.
  if (!config.takesDownloads) {
    api.get('/qbt/torrents', (_req, res) => { res.json([]); });
    api.use(['/qbt', '/library', '/computers/receive', '/holidays/plan', '/holidays/:holiday/plan'], (_req, _res, next) => next(new AppError(409, `This computer ${NO_DOWNLOADS}`)));
  }
  api.use(downloads);
  const share = createShare({
    now,
    sections: async () => (config.mediaFolders.length ? config.mediaFolders : (await plex.json('/library/sections')).Directory || [])
      .map((/** @type {any} */ s) => ({ type: String(s.type), paths: s.paths || (s.Location || []).map((/** @type {any} */ l) => String(l.path)) })),
  });
  api.use(computerRoutes({ computers, share, diskUsage: system.diskUsage, logger, onStopped: downloads.downloadStopped }));
  api.use(shareRoutes({ computers, share }));
  api.use(incoming.router);
  api.use(createRestart({ name: computers.name, idle: nothingPlaying, logger, ...restartOptions }).router);
  if (!config.mainServer) api.use(backups.router);
  // Which computer and drive each title is on: the Library's filter and a title's page. Members too.
  api.get('/places', async (req, res) => {
    res.json(await backups.spread(req.query.source === 'jellyfin' && jellyfin.configured ? 'jellyfin' : 'plex', { fresh: req.query.fresh === '1' }));
  });
  api.use(copyRoutes({ snapshot, keptCopies, computers }));
  api.use(setupRoutes({ rootDir: config.rootDir }));
  // The import folder for the owner's own rips, next to the Movies library.
  const importFolder = createImportFolder({
    moviesFolder: async () => {
      if (config.mediaFolders.length) return config.mediaFolders.find((m) => m.type === 'movie')?.paths[0] || null;
      return ownPlexFolder('movie');
    },
    scan: (folder, reason) => plexScanner.scanFolder(folder, reason),
    logger,
  });
  api.use(importRoutes({ importFolder }));
  // "Update available" (owner): the same check as the update script, and the button that runs it.
  const update = createUpdate({
    rootDir: config.rootDir,
    dataDir: config.dataDir,
    logFile: path.join(config.rootDir, 'logs', 'update.log'),
    runningCommit: config.commit,
    logger,
    now,
    request: requestFor('GitHub'),
    idle: nothingPlaying,
    ...updateOptions,
  });
  api.use(updateRoutes({ update }));
  // The addresses phones and TVs on the home network use (connect.html).
  api.get('/connect', async (_req, res) => {
    const addresses = [];
    for (const list of Object.values(require('node:os').networkInterfaces())) {
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) addresses.push(a.address);
      }
    }
    const tvApk = await require('node:fs/promises').access(path.join(config.rootDir, 'tv', 'jarvis-tv.apk')).then(() => true, () => false);
    res.json({ urls: addresses.map((ip) => `http://${ip}:${config.port}`), port: config.port, tvApk });
  });
  // The QR codes on the Connect panel: the Tailscale download page, then this
  // site's public address. Only the code's name comes from the request; the text
  // it encodes is fixed here or read from the config.
  api.get('/connect/qr/:target', (req, res, next) => {
    const target = req.params.target;
    if (target !== 'tailscale' && target !== 'jarvis') {
      next(new AppError(404, 'No such code'));
      return;
    }
    const text = target === 'tailscale' ? TAILSCALE_DOWNLOAD : config.publicUrl;
    if (!text) {
      next(new AppError(404, 'There is no public address for Jarvis yet'));
      return;
    }
    res.type('image/svg+xml').set('Cache-Control', 'private, max-age=300').send(qrSvg(text));
  });
  // The WARP tunnel for torrents and searches: the dot next to qBittorrent's.
  api.get('/vpn/status', async (_req, res, next) => {
    try {
      const s = await vpn.status();
      res.json({ state: s.state, checkedAt: new Date(s.checkedAt).toISOString() });
    } catch (err) {
      next(err);
    }
  });
  // What happens when a download finishes: chosen on the Downloads tab (and by Setup).
  api.get('/settings/seeding', (_req, res) => {
    res.json({ stopSeedingWhenDone: seeding.stopWhenDone, seedRemoveMinutes: settings.seedRemoveMinutes() });
  });
  api.put('/settings/seeding', async (req, res, next) => {
    try {
      if (typeof req.body?.stopSeedingWhenDone !== 'boolean') {
        res.status(400).json({ error: 'stopSeedingWhenDone must be true or false' });
        return;
      }
      res.json({ ...(await seeding.set(req.body.stopSeedingWhenDone)), seedRemoveMinutes: settings.seedRemoveMinutes() });
    } catch (err) {
      next(err);
    }
  });
  // The Settings panel (owner): numbers that apply at once and are saved to jarvis-config.json.
  api.get('/settings', async (_req, res, next) => {
    try {
      res.json({ ...settings.get(), stopSeedingWhenDone: seeding.stopWhenDone, captionStatus: await captions.status() });
    } catch (err) {
      next(err);
    }
  });
  api.put('/settings', (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { values, saved } = settings.set(body);
      if (body.cleanCaptions === true) captions.wake(true);
      res.json({ ...values, stopSeedingWhenDone: seeding.stopWhenDone, saved });
    } catch (err) {
      next(err);
    }
  });
  // The server's own log for the Services panel (owner): the newest lines, redacted.
  api.get('/logs', async (req, res, next) => {
    try {
      const lines = Math.min(Math.max(Number.parseInt(String(req.query.lines || ''), 10) || LOG_LINES_DEFAULT, 1), LOG_LINES_MAX);
      res.json({ lines: await readLogTail(config.logFile, { lines, warningsOnly: req.query.level === 'warn' }) });
    } catch (err) {
      next(err);
    }
  });
  // Drive health for the Services panel (owner): the last check, or one now.
  api.get('/drives', async (_req, res, next) => {
    try {
      res.json(driveHealth.report() || (await driveHealth.check()) || { disks: [], ok: true, checkedAt: null });
    } catch (err) {
      next(err);
    }
  });
  // What is wrong now (alerts.js), for the Settings panel and the other computers' Jarvis.
  api.get('/alerts', async (_req, res, next) => {
    try {
      res.json(await alerts.report());
    } catch (err) {
      next(err);
    }
  });
  // The PC itself, for the Services panel (owner): memory, uptime, processor load.
  api.get('/system', (_req, res) => {
    const os = require('node:os');
    const GB = 1024 ** 3;
    res.json({
      memoryUsedGB: +((os.totalmem() - os.freemem()) / GB).toFixed(1),
      memoryTotalGB: +(os.totalmem() / GB).toFixed(1),
      uptimeHours: Math.round(os.uptime() / 3600),
      cpus: os.cpus().length,
      jarvisMemoryMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    });
  });
  // A week of processor, memory and free space, for the Settings panel (owner).
  api.get('/history', async (_req, res, next) => {
    try {
      res.json(await history.report());
    } catch (err) {
      next(err);
    }
  });
  // Crashes in the last month, for the Services panel (owner).
  api.get('/crashes', (_req, res) => {
    res.json({ crashes: recentCrashes(path.join(config.dataDir, 'crashes.jsonl'), CRASH_DAYS, now) });
  });
  // Search sources: the last daily check, or run one now.
  api.get('/sources', (_req, res) => {
    res.json(sourceHealth.lastReport() || { checkedAt: null, plugins: [], updates: [] });
  });
  // Each check runs every plugin (Python, real searches), so at most one per 10 minutes per device.
  api.post('/sources/check', rateLimit({ windowMs: 10 * 60 * 1000, max: 1, now, message: 'A source check ran recently; see GET /api/sources.' }), async (_req, res, next) => {
    try {
      res.json(await sourceHealth.check());
    } catch (err) {
      next(err);
    }
  });
  // The Library tab's Refresh: have Plex look for new and removed files.
  api.post('/plex/scan', rateLimit({ windowMs: 60 * 1000, max: 6, now }), async (_req, res, next) => {
    try {
      res.json({ success: true, sections: await plexScanner.scanAll() });
    } catch (err) {
      next(err);
    }
  });
  // Before system.router: its /jellyfin/:type/:id (Play in Jellyfin on a title page) would also match /jellyfin/item/:id.
  api.use(jellyfinApi.router);
  api.use(plexApi.router);
  const holidayStore = createHolidayStore({ file: path.join(config.dataDir, 'holidays.json'), now, logger });
  const holidayQueue = createHolidayQueue({ bestForSeason: downloads.bestForSeason, addTorrent: downloads.addTorrent, notifier, logger });
  api.use(holidayRoutes({
    store: holidayStore,
    scanner: createHolidayScanner({ tmdb, file: path.join(config.dataDir, 'holiday-scan.json'), now, logger }),
    watched: createWatchedShows({ getLibrary: () => plexApi.getLibrary(), watchlists, plex, tmdb, now }),
    queue: holidayQueue,
    now: holidayNow,
  }));
  const ads = createAds({ dir: path.join(config.dataDir, 'ads'), ffprobe: ffmpeg && ffmpeg.replace(/ffmpeg(?=(\.exe)?$)/, 'ffprobe'), now });
  const breaks = createAdBreakScanner({ ffmpeg, storeFile: path.join(config.dataDir, 'ad-breaks.json'), now, logger });
  const tvSchedule = createTvSchedule({ file: path.join(config.dataDir, 'livetv.json'), now, logger });
  const converter = createTvStream({ ffmpeg, dir: path.join(config.rootDir, 'cache', 'livetv'), logger });
  const liveTv = createLiveTv({ plex, schedule: tvSchedule, isHidden, ads, breaks, converter, now });
  api.use(liveTvRoutes({ liveTv, ads, now }));
  api.use(system.router);
  api.get('/stack', async (_req, res, next) => {
    try {
      res.json({ source: stack.source, error: stack.error, services: await stack.status() });
    } catch (err) {
      next(err);
    }
  });
  api.use((_req, _res, next) => next(new AppError(404, 'No such API route')));
  app.use('/api', api);

  app.use(errorHandler(logger));
  const driveHealth = createDriveHealth({ logger, now, ...(driveHealthRun ? { run: driveHealthRun } : {}) });
  const history = createHistory({ file: path.join(config.dataDir, 'history.json'), diskUsage: system.diskUsage, logger, now });
  const diskWatch = createDiskWatch({
    diskUsage: system.diskUsage, logger, now,
    lowDiskGB: settings.lowDiskGB,
    historyFile: path.join(config.dataDir, 'disk-history.json'),
  });
  const alerts = createAlerts({
    rules: createAlertRules({ diskWatch, driveHealth, serviceStatus: system.services, plex, stack, vpn, computers, tailnet, keptCopies, serverBackup: createServerBackup(), lowDiskGB: settings.lowDiskGB, now }),
    notifier, logger, now,
    file: path.join(config.dataDir, 'alerts.json'),
  });
  return { app, services: { tmdb, qbt, plex, notifier, access, audit, diskWatch, driveHealth, audioProbe, alerts, history, keptCopies, warmup, plexEvents, pinGuard, stack, plexScanner, deviceMedia, deviceFiles, liveTv, jellyfinMatcher, captions, seedCleanup, seeding, firstDrive, backups, sourceHealth, update, diskUsage: system.diskUsage, flushDownloads: downloads.flush, holidayStore, holidayQueue } };
}

module.exports = { createApp };
