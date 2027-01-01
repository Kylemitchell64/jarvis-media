'use strict';

/**
 * The real site on made-up data, for looking at the page and for browser tests.
 * It talks to nothing: TMDB, Plex and qBittorrent are faked, and settings and
 * data live in a temporary folder, so it is safe beside the live server.
 *
 *   node scripts/dev/preview.js [--port 8095] [--mode normal|empty|error|slow] [--role owner|member] [--jellyfin] [--computers on|off] [--today YYYY-MM-DD] [--root <checkout>]
 *
 * --jellyfin also fakes a Jellyfin server with a few made-up titles, so the
 * Library's Plex / Jellyfin choice shows up. --computers adds a made-up second
 * computer running Jarvis, switched on or off. --today sets the date the
 * holidays go by and gives the made-up shows holiday episodes; without it the
 * date is one outside every season, so that a run looks the same all year.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');

const OWNER = 'owner@example.com';
const MEMBER = 'member@example.com';
const OTHER_COMPUTER = 'https://desktop.example.ts.net';
const SLOW_MS = 4000;
/** Outside every holiday's season. */
const NO_HOLIDAY = '2026-06-10';
const TITLES = ['Harbour Lights', 'The Long Orchard', 'Paper Satellites', 'Northbound', 'A Quiet Engine', 'Glass River', 'Seven Lanterns',
  'The Cartographer', 'Low Tide', 'Ember Street', 'Winter Signal', 'The Second Garden', 'Half Past Never', 'Copper Sky', 'Lost and Found Again: The Very Long Title'];

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Made-up commits for the "Update available" line. Nothing here runs git, gh or the deploy script:
// the preview answers them itself, and the "update" only shows its running state for a while.
const PREVIEW_COMMIT = 'a1b2c3d';
const PREVIEW_HEAD = '1'.repeat(40);
const PREVIEW_GREEN = '2'.repeat(40);
const PREVIEW_TIP = '3'.repeat(40);
const PREVIEW_UPDATE_MS = 30 * 1000;

/**
 * The update check's git and gh, answered from a table, and a deploy that is
 * only pretended. The offer is always shown, so the page can be looked at.
 * @param {string} root
 */
function previewUpdate(root) {
  /** @type {Record<string, string>} */
  const answers = {
    'git rev-parse --abbrev-ref HEAD': 'main\n',
    'git status --porcelain': '',
    'git fetch --quiet origin main': '',
    'gh run list --workflow ci.yml --branch main --status success --limit 30 --json headSha': JSON.stringify([{ headSha: PREVIEW_GREEN }]),
    'git rev-list --max-count=30 origin/main': `${PREVIEW_TIP}\n${PREVIEW_GREEN}\n`,
    'git rev-parse HEAD': `${PREVIEW_HEAD}\n`,
    [`git merge-base --is-ancestor ${PREVIEW_HEAD} ${PREVIEW_GREEN}`]: '',
    [`git rev-list --count ${PREVIEW_HEAD}..${PREVIEW_GREEN}`]: '3\n',
    [`git log --max-count=5 --format=%s ${PREVIEW_HEAD}..${PREVIEW_GREEN}`]: 'Show the update line in Settings\nKeep the page build check\nSmaller home rows\n',
  };
  const started = { at: 0 };
  return {
    rootDir: root,
    platform: /** @type {const} */ ('win32'),
    run: async (/** @type {string} */ file, /** @type {string[]} */ args) => {
      const key = [file, ...args].join(' ');
      if (!(key in answers)) throw Object.assign(new Error('preview has no answer'), { code: 'NOANSWER' });
      return answers[key];
    },
    launch: () => {
      started.at = Date.now();
      return 4242;
    },
    isAlive: () => Date.now() - started.at < PREVIEW_UPDATE_MS,
  };
}

/** A file name TMDB_FILE accepts. @param {string} kind @param {number} n */
const imageName = (kind, n) => `${kind}${String(n).padStart(8, '0')}.jpg`;

/** @param {number} n @param {'movie' | 'tv'} type */
function title(n, type) {
  const name = TITLES[n % TITLES.length];
  const year = 1990 + (n % 36);
  const common = {
    id: 1000 + n, media_type: type, overview: `${name} is a made-up title for the preview. Two strangers follow a map that keeps changing, and neither of them drew it.`,
    poster_path: `/${imageName('poster', n)}`, backdrop_path: `/${imageName('backdrop', n)}`,
    vote_average: 5 + (n % 50) / 10, vote_count: 900, popularity: 100 - (n % 90), genre_ids: [18], original_language: 'en',
  };
  return type === 'tv' ? { ...common, name, first_air_date: `${year}-03-01` } : { ...common, title: name, release_date: `${year}-03-01` };
}

/** Where a list's ids start, so rows do not all look the same. @param {string} list */
const listOffset = (list) => [...list].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 400, 7);

// Every other film in theaters is out digitally too, so the row has some to leave out.
/** @param {number} id */
function releaseDates(id) {
  const recently = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
  return { results: [{ iso_3166_1: 'US', release_dates: (id % 2 ? [3, 4] : [3]).map((type) => ({ type, release_date: recently })) }] };
}

/** The films in theaters say so on their own page too, as TMDB's details would. @param {number} id */
const inTheatersList = (id) => {
  const first = 1000 + listOffset('/movie/now_playing?');
  return id >= first && id < first + 20;
};

/** One season of a made-up show, some of it about Christmas and Halloween. */
const holidaySeason = (/** @type {number} */ season) => ({
  episodes: ['The Map', 'The Christmas Lantern', 'Low Water', 'Halloween at the Harbour', 'The Last Crossing'].map((name, i) => ({
    episode_number: i + 1, season_number: season, name, air_date: `2020-0${season + 1}-0${i + 1}`, still_path: `/${imageName('backdrop', season * 10 + i)}`,
    overview: i === 4 ? 'They cross the river the week before Christmas.' : 'Two strangers follow a map.',
  })),
});

/** @param {string} pathname @param {URLSearchParams} query @param {boolean} [holidays] */
function tmdb(pathname, query, holidays = false) {
  const p = pathname.replace(/^\/3/, '');
  const type = /\/tv/.test(p) ? 'tv' : 'movie';
  if (p === '/search/multi' && /nothing/i.test(query.get('query') || '')) return { page: 1, results: [], total_pages: 1 };
  const dates = /^\/movie\/(\d+)\/release_dates$/.exec(p);
  if (dates) return { id: Number(dates[1]), ...releaseDates(Number(dates[1])) };
  const oneSeason = /^\/tv\/\d+\/season\/(\d+)$/.exec(p);
  if (oneSeason) return holidaySeason(Number(oneSeason[1]));
  const details = /^\/(movie|tv)\/(\d+)$/.exec(p);
  if (details) {
    const seasons = holidays ? (query.get('append_to_response') || '').split(',').filter((a) => a.startsWith('season/')) : [];
    const n = Number(details[2]) - 1000;
    return {
      ...Object.fromEntries(seasons.map((a) => [a, holidaySeason(Number(a.slice(7)))])),
      ...title(n, /** @type {'movie' | 'tv'} */ (details[1])), runtime: 117, episode_run_time: [48], genres: [{ id: 18, name: 'Drama' }], status: 'Released',
      credits: { cast: [1, 2, 3, 4, 5, 6].map((c) => ({ id: c, name: `Actor ${c}`, character: `Role ${c}`, profile_path: null })), crew: [] },
      videos: { results: [] }, recommendations: { results: [] }, similar: { results: Array.from({ length: 12 }, (_, i) => title(n + i + 1, 'movie')) },
      seasons: details[1] === 'tv' ? [1, 2].map((s) => ({ id: s, season_number: s, episode_count: 8, name: `Season ${s}`, air_date: '2020-01-01' })) : undefined,
      number_of_seasons: 2, 'watch/providers': { results: {} }, external_ids: {},
      release_dates: details[1] === 'movie' && inTheatersList(Number(details[2])) ? releaseDates(Number(details[2])) : { results: [] },
    };
  }
  // Offset per list, so rows do not all look the same.
  const filter = `${query.get('with_genres') || ''}${query.get('with_watch_providers') || ''}`;
  const offset = listOffset(`${p}?${filter}`);
  return { page: 1, total_pages: 5, results: Array.from({ length: 20 }, (_, i) => title(offset + i, type)) };
}

const GB = 1024 ** 3;
const plexMovies = Array.from({ length: 30 }, (_, n) => ({
  ratingKey: String(100 + n), title: TITLES[n % TITLES.length] + (n >= TITLES.length ? ' II' : ''), year: 1990 + n, thumb: `/library/metadata/${100 + n}/thumb/1`,
  duration: 6000000, addedAt: 1700000000 + n * 1000, viewCount: n % 3 ? 0 : 1, lastViewedAt: n % 3 ? undefined : 1700000000,
  Guid: [{ id: `tmdb://${1000 + n}` }], Media: [{ videoResolution: '1080', Part: [{ file: `C:\\preview\\${n}.mkv`, size: (2 + n % 6) * GB }] }],
}));

const JELLYFIN_MOVIES = 20;
const JELLYFIN_SHOWS = 6;

/** A 32-character item id: one letter for the kind of item, then its number. @param {string} kind @param {number} n */
const jellyfinId = (kind, n) => `${kind}${n.toString(16).padStart(31, '0')}`;

/** Jellyfin's made-up library. Its TMDB ids are the preview's, so "Play in Jellyfin" finds the same titles. @param {string} type */
function jellyfinItems(type) {
  const added = (/** @type {number} */ n) => new Date(1700000000000 + n * 86400000).toISOString();
  if (type === 'Movie') {
    return Array.from({ length: JELLYFIN_MOVIES }, (_, n) => ({
      Id: jellyfinId('a', n + 1), Type: 'Movie', Name: TITLES[n % TITLES.length] + (n >= TITLES.length ? ' II' : ''), ProductionYear: 1990 + n,
      ProviderIds: { Tmdb: String(1000 + n) }, DateCreated: added(n), ImageTags: n % 5 ? { Primary: 'tag' } : {},
      MediaSources: [{ Size: (2 + (n % 6)) * GB, MediaStreams: [{ Type: 'Video', Height: n % 4 ? 1080 : 2160 }] }],
    }));
  }
  if (type === 'Series') {
    return Array.from({ length: JELLYFIN_SHOWS }, (_, n) => ({
      Id: jellyfinId('b', n + 1), Type: 'Series', Name: TITLES[(n + 3) % TITLES.length], ProductionYear: 2005 + n,
      ProviderIds: { Tmdb: String(1000 + n) }, DateCreated: added(n), ImageTags: { Primary: 'tag' },
    }));
  }
  if (type === 'Episode') {
    /** @type {object[]} */
    const episodes = [];
    for (let show = 0; show < JELLYFIN_SHOWS; show++) {
      for (let season = 1; season <= 2; season++) {
        for (let ep = 1; ep <= 4; ep++) {
          episodes.push({
            Id: jellyfinId('c', show * 100 + season * 10 + ep), Type: 'Episode', Name: `Episode ${ep}`, SeriesId: jellyfinId('b', show + 1),
            ParentIndexNumber: season, IndexNumber: ep, MediaSources: [{ Size: GB / 2 }],
          });
        }
      }
    }
    return episodes;
  }
  return [];
}

/** @param {URL} url @param {boolean} empty */
function jellyfin(url, empty) {
  if (url.pathname === '/System/Info') return json({ Id: 'f'.repeat(32), Version: '12.4.0' });
  const poster = /^\/Items\/([0-9a-f]{32})\/Images\/Primary$/.exec(url.pathname);
  if (poster) return picture(`poster${Number.parseInt(poster[1].slice(-2), 16)}.jpg`);
  if (url.pathname !== '/Items') throw new TypeError('fetch failed');
  const all = empty ? [] : jellyfinItems(String(url.searchParams.get('IncludeItemTypes')));
  const start = Number(url.searchParams.get('StartIndex') || 0);
  const limit = Number(url.searchParams.get('Limit') || 100);
  return json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length, StartIndex: start });
}

/** Two shows for Live TV. */
const plexEpisodes = Array.from({ length: 12 }, (_, n) => ({
  ratingKey: String(500 + n), type: 'episode', grandparentTitle: TITLES[n % 2], grandparentThumb: `/library/metadata/${n % 2}/thumb/1`,
  title: `Part ${n + 1}`, parentIndex: 1, index: n + 1, duration: 1300000, Media: [{ Part: [{ file: `C:\\preview\\tv\\${n}.mkv` }] }],
}));

/** @param {string} pathname @param {boolean} empty */
function plex(pathname, empty) {
  if (pathname === '/identity') return { machineIdentifier: 'preview' };
  if (pathname === '/library/sections') return { Directory: [{ key: '1', type: 'movie', title: 'Movies' }, { key: '2', type: 'show', title: 'Shows' }] };
  if (pathname === '/library/sections/2/all' && !empty) return { Metadata: plexEpisodes };
  if (pathname === '/library/sections/1/all' && !empty) return { Metadata: plexMovies };
  if (pathname === '/library/onDeck' && !empty) return { Metadata: [{ ...plexMovies[4], type: 'movie', viewOffset: 1800000, duration: 7000000 }] };
  return { Metadata: [] };
}

/** The second computer's Jarvis. @param {URL} url @param {boolean} on */
function otherComputer(url, on) {
  if (!on) throw new TypeError('fetch failed');
  if (url.pathname === '/api/health') return json({ version: 'preview', features: {} });
  if (url.pathname === '/api/computers/pair') return json({ name: 'Desktop' });
  if (url.pathname === '/api/disk') return json({ freeGB: '412.7', usedGB: '500.0', totalGB: '912.7', percentUsed: '55', low: false });
  if (url.pathname === '/api/qbt/torrents') return json(qbtData(false).list.slice(0, 1).map((t) => ({ ...t, hash: 'd'.repeat(40), name: `${TITLES[4]} (1994) 1080p`, added_on: 1700000009 })));
  return json({ success: true, hash: 'e'.repeat(40), name: TITLES[4], freedBytes: 4 * GB });
}

/** @param {string} name */
function picture(name) {
  const n = Number(/(\d+)/.exec(name)?.[1] || 0);
  const [w, h] = name.includes('backdrop') ? [1280, 720] : [342, 513];
  const hue = (n * 47) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="hsl(${hue} 45% 42%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360} 50% 16%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${w * 0.7}" cy="${h * 0.35}" r="${h * 0.16}" fill="hsl(${hue} 60% 70% / .5)"/></svg>`;
  return new Response(svg, { headers: { 'content-type': 'image/svg+xml' } });
}

/** @param {boolean} empty */
function qbtData(empty) {
  const list = empty ? [] : [0.35, 1].map((progress, i) => ({
    hash: String(i + 1).repeat(40), name: `${TITLES[i]} (${1990 + i}) 1080p`, progress, size: 4 * GB, dlspeed: progress < 1 ? 6e6 : 0, upspeed: 0, eta: progress < 1 ? 600 : 0,
    state: progress < 1 ? 'downloading' : 'stalledUP', num_seeds: 12, num_leechs: 3, num_complete: 40, added_on: 1700000000 + i, completion_on: progress < 1 ? -1 : 1700000500, tags: 'jarvis', category: '', save_path: 'C:\\preview', content_path: 'C:\\preview\\x', ratio: 0,
  }));
  return { list, sync: { rid: 1, full_update: true, torrents: Object.fromEntries(list.map(({ hash, ...t }) => [hash, t])), server_state: {} } };
}

/**
 * @param {{ root?: string, port?: number, mode?: string, role?: string }} [options]
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
async function startPreview({ root = path.join(__dirname, '..', '..'), port = 0, mode = 'normal', role = 'owner', jellyfin: withJellyfin = false, computers = '', today = '' } = {}) {
  const { loadConfig } = require(path.join(root, 'src', 'config'));
  const { createApp } = require(path.join(root, 'src', 'app'));
  const { silentLogger } = require(path.join(root, 'src', 'logger'));
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-preview-'));
  const config = {
    ...loadConfig({ TMDB_API_KEY: 'preview', DELETE_PIN: '4321', PLEX_TOKEN: 'preview', ACCESS_MODE: 'tailscale', ACCESS_OWNERS: OWNER, ACCESS_MEMBERS: '*', PUBLIC_URL: 'https://jarvis.example.ts.net', JELLYFIN_API_KEY: withJellyfin ? 'preview' : '', JELLYFIN_PUBLIC_URL: 'https://jarvis.example.ts.net:8920' }, { rootDir, version: 'preview', commit: PREVIEW_COMMIT }),
    publicDir: path.join(root, 'public'),
    ...(computers ? { computerName: 'Laptop', otherComputers: [{ id: 'desktop', name: 'Desktop', url: OTHER_COMPUTER }] } : {}),
  };
  const empty = mode === 'empty';
  const qbt = qbtData(empty);
  /** @type {typeof fetch} */
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
    if (mode === 'error') throw new TypeError('fetch failed');
    if (url.origin === OTHER_COMPUTER) return otherComputer(url, computers !== 'off');
    if (url.host === 'image.tmdb.org') return picture(url.pathname);
    if (url.port === '8096') {
      if (!withJellyfin) throw new TypeError('fetch failed'); // not set up: as if nothing listens there
      return jellyfin(url, empty);
    }
    if (url.host === 'api.themoviedb.org') return json(empty ? { results: [] } : tmdb(url.pathname, url.searchParams, Boolean(today)));
    if (url.port === '32400') {
      // Live TV gets a list, but no pictures behind it.
      if (url.pathname.endsWith('.m3u8')) return new Response(`#EXTM3U\n#EXT-X-TARGETDURATION:10\n${'#EXTINF:10,\n0.ts\n'.repeat(130)}#EXT-X-ENDLIST\n`);
      if (url.pathname.endsWith('.ts')) return new Response('', { status: 404 });
      const name = url.searchParams.get('url') || '';
      if (/thumb/.test(url.pathname + name)) return picture(url.pathname + name);
      // Posters come through the fake TMDB instead, as when Plex cannot resize.
      if (url.pathname.startsWith('/photo/')) return new Response('', { status: 500 });
      return json({ MediaContainer: plex(url.pathname, empty) });
    }
    if (url.pathname.endsWith('/sync/maindata')) return json(qbt.sync);
    if (url.pathname.endsWith('/torrents/info')) return json(qbt.list);
    if (url.pathname.endsWith('/auth/login')) return new Response('Ok.');
    if (url.pathname.endsWith('/app/version')) return new Response('v5.0.0'); // /api/health reads it
    if (url.pathname.startsWith('/api/v2/')) return json({});
    throw new TypeError('fetch failed');
  };
  // The date is set, and still runs on from there.
  const offset = Date.parse(`${today || NO_HOLIDAY}T12:00:00`) - Date.now();
  const { app, services } = createApp({
    holidayNow: () => Date.now() + offset,
    config, logger: silentLogger, fetchImpl, fileExists: async () => false, readPlexToken: async () => 'preview',
    statfs: async () => ({ bsize: 4096, blocks: 125000000, bavail: 60000000 }), machineName: 'PREVIEW',
    stackOptions: { listProcesses: async () => [], launch: async () => undefined },
    driveHealthRun: async () => '{}', vpnCheck: { status: async () => ({ state: 'on', checkedAt: Date.now() }) }, recycleBin: { purge: async () => undefined },
    updateOptions: previewUpdate(root),
    tailnet: { status: async () => ({ self: 'jarvis.example.ts.net', computers: [new URL(OTHER_COMPUTER).hostname, 'spare.example.ts.net'].map((host) => ({ host, name: host.split('.')[0], os: 'linux', online: true })) }) },
  });
  // As after the warm-up: the first visit already has the release dates Now in Theaters needs.
  if (mode === 'normal') await require(path.join(root, 'src', 'home')).loadHomeRows(services.tmdb, { wait: true });
  const server = http.createServer((req, res) => {
    // What Tailscale Serve would add.
    req.headers['tailscale-user-login'] = role === 'member' ? MEMBER : OWNER;
    req.headers['tailscale-user-name'] = role === 'member' ? 'Member' : 'Owner';
    app(req, res);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await services.audit.idle();
      await services.notifier.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

if (require.main === module) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '8095' }, mode: { type: 'string' }, role: { type: 'string' }, root: { type: 'string' }, computers: { type: 'string' }, today: { type: 'string' }, jellyfin: { type: 'boolean', default: false } } });
  startPreview({ ...values, port: Number(values.port) }).then(({ url }) => console.log(`Preview at ${url}`));
}

module.exports = { startPreview };
