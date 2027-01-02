'use strict';

const express = require('express');
const fsp = require('node:fs/promises');
const { isIPv4 } = require('node:net');
const { TtlCache } = require('../cache');
const { buildLibrary, buildOwned, filesOf, airedEpisodeCount, toHomeCards } = require('../library');
const { route } = require('../security');
const { tasteOf, keyOf } = require('../taste');
const { AppError, UpstreamError } = require('../errors');
const { createPlexPlayer } = require('../plexPlayer');
const { isPrivateIp } = require('../linkSafety');

// Without Plex's event stream these short lifetimes are how changes made in
// Plex itself show up; with it, every change drops the cache at once.
const LIBRARY_TTL_MS = 60 * 1000;
const HOME_TTL_MS = 60 * 1000;
const LIVE_TTL_MS = 10 * 60 * 1000;
/** How far ahead "Coming up" looks. */
const UPCOMING_DAYS = 21;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Recommendations start from this many titles watched (or added) most recently. */
const RECOMMEND_SEEDS = 6;
/** What a thumb down on a similar title takes off, in titles that suggest it. */
const SIMILAR_PENALTY = 2;
const RECOMMEND_LIMIT = 20;
const RECOMMEND_TTL_MS = 6 * 60 * 60 * 1000;
const AIRED_TTL_MS = 12 * 60 * 60 * 1000;
const HOME_ROW_SIZE = 24;
const THUMB_PATH = /^\/library\/metadata\/\d+\/(thumb|art)\/\d+$/;
const THUMB_MIN_WIDTH = 60;
const THUMB_MAX_WIDTH = 800;
const THUMB_DEFAULT_WIDTH = 240;
const THUMB_CACHE_SECONDS = 7 * 24 * 60 * 60; // the path carries a version number
const POSTER_ASPECT = 1.5;
const FILE_CHECK_ATTEMPTS = 10;
const FILE_CHECK_INTERVAL_MS = 300;
/** More than a TV's network interfaces come to. */
const MAX_ADDRESSES = 8;
const PLEX_SLUG = /^[a-z0-9-]{1,200}$/i;
/** Why a TV was not brought to the title, as said to the person at it. */
const NOT_OPENED = {
  'not-found': 'the Plex app on this TV did not show up as a player',
  unclear: 'more than one Plex player could be this TV',
  busy: 'something is playing on that TV',
  refused: 'the Plex app on this TV did not take the command',
};

/** @param {string} file */
const defaultFileExists = (file) => fsp.access(file).then(() => true, () => false);

/**
 * The Plex library: what is on disk, what to hide in the browse rows, posters,
 * and PIN-protected delete.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../plex').createPlex>} deps.plex
 * @param {ReturnType<typeof import('../tmdb').createTmdb>} deps.tmdb
 * @param {Pick<ReturnType<typeof import('../taste').createRatings>, 'forUser'>} deps.ratings
 * @param {import('../pinGuard').PinGuard} deps.pinGuard
 * @param {import('../logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {(file: string) => Promise<boolean>} [deps.fileExists]
 * @param {{ purge: (paths: string[], options?: { since?: number }) => Promise<unknown> }} [deps.recycleBin]
 * @param {(files: string[]) => boolean} [deps.isHidden] files on a computer that is off
 * @param {ReturnType<typeof import('../deviceFiles').createDeviceFiles>} [deps.deviceFiles]
 * @param {() => boolean} [deps.live] whether Plex's event stream is connected
 * @param {string} deps.plexBaseUrl
 * @param {() => void} [deps.onInvalidate] the library changed
 * @param {() => void} [deps.onListed] a new listing of the library was built
 * @param {(tmdbId: number) => void} [deps.onShowDelete] a show, or part of one, is about to be deleted
 */
function plexRoutes({ ratings, plex, tmdb, pinGuard, logger, now = Date.now, sleep, fileExists = defaultFileExists, recycleBin, deviceFiles, isHidden, live = () => false, plexBaseUrl, onInvalidate, onListed, onShowDelete }) {
  const router = express.Router();
  const wait = sleep ?? ((/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const player = createPlexPlayer({ plex, baseUrl: plexBaseUrl, sleep: wait });
  /** @type {TtlCache<any>} */
  const homeCache = new TtlCache({ maxEntries: 4, now });

  /** @type {import('../library').Library | null} */
  let library = null;
  /** @type {Promise<import('../library').Library> | null} */
  let libraryInFlight = null;
  // Bumped on every delete so a listing that started before the delete cannot
  // be stored as the current library after it.
  let generation = 0;

  /** @param {{ fresh?: boolean }} [options] */
  function getLibrary({ fresh = false } = {}) {
    if (!fresh && library && now() - library.ts < (live() ? LIVE_TTL_MS : LIBRARY_TTL_MS)) return Promise.resolve(library);
    if (!libraryInFlight) {
      const startedIn = generation;
      const building = buildLibrary(plex.json, now, isHidden)
        .then((built) => {
          if (startedIn === generation) {
            library = built;
            onListed?.();
          }
          return built;
        })
        .finally(() => {
          if (libraryInFlight === building) libraryInFlight = null;
        });
      libraryInFlight = building;
    }
    return libraryInFlight;
  }

  /**
   * Forget the listing. While Plex scans it says so every few seconds, and a
   * large library takes longer than that to list: with `keepBuild` those who ask
   * still share the running one, which is not kept, so the next request reads again.
   * @param {{ keepBuild?: boolean }} [options]
   */
  function invalidate({ keepBuild = false } = {}) {
    generation += 1;
    library = null;
    if (!keepBuild) libraryInFlight = null; // it may still list what was just deleted
    homeCache.clear();
    onInvalidate?.();
  }

  /** One cached TMDB answer per show serves both the aired count and the next episode. @param {number} tmdbId */
  const showDetails = (tmdbId) => tmdb.get(`/tv/${tmdbId}`, {}, { ttlMs: AIRED_TTL_MS });
  /** @param {number} tmdbId */
  const airedLookup = async (tmdbId) => airedEpisodeCount(await showDetails(tmdbId));

  let machineId = '';
  async function getMachineId() {
    if (!machineId) machineId = String((await plex.json('/identity')).machineIdentifier || '');
    return machineId;
  }

  // ?fresh=1 (Library > Refresh) skips the one-minute cache.
  router.get('/plex/library', route(async (req, res) => {
    const lib = await getLibrary({ fresh: req.query.fresh === '1' });
    res.json({ movies: lib.movies, shows: lib.shows, canDelete: pinGuard.enabled });
  }));

  router.get('/plex/owned', route(async (_req, res) => {
    res.json(await buildOwned(await getLibrary(), airedLookup));
  }));

  // "Coming up": the next new episode of each show in Plex airing in the next three weeks.
  router.get('/plex/upcoming', route(async (_req, res) => {
    const lib = await getLibrary();
    const from = new Date(now()).toISOString().slice(0, 10);
    const until = new Date(now() + UPCOMING_DAYS * DAY_MS).toISOString().slice(0, 10);
    const found = await Promise.all(lib.shows.filter((show) => show.tmdbId).map(async (show) => {
      const tv = await showDetails(Number(show.tmdbId)).catch(() => null);
      const next = tv?.next_episode_to_air;
      const airDate = typeof next?.air_date === 'string' ? next.air_date : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(airDate) || airDate < from || airDate > until) return null;
      return {
        id: Number(show.tmdbId),
        media_type: 'tv',
        title: show.title,
        poster_path: typeof tv.poster_path === 'string' ? tv.poster_path : '',
        season: Number(next.season_number) || 0,
        episode: Number(next.episode_number) || 0,
        name: typeof next.name === 'string' ? next.name.slice(0, 200) : '',
        airDate,
      };
    }));
    const items = found.filter((x) => x !== null).sort((a, b) => a.airDate.localeCompare(b.airDate) || a.title.localeCompare(b.title));
    res.json({ items, days: UPCOMING_DAYS });
  }));

  // "Recommended for you": TMDB's recommendations for what was watched most
  // recently, merged; a title several of them suggest ranks first, and
  // anything already in Plex is left out. Each person's thumbs count too.
  router.get('/plex/recommendations', route(async (_req, res) => {
    const lib = await getLibrary();
    const rated = /** @type {import('../taste').Rated[]} */ (await ratings.forUser(res.locals.user).list());
    const { disliked, given, lower } = await tasteOf(tmdb, rated);
    const recent = (/** @type {Array<{ tmdbId?: string | number | null, lastViewedAt?: number, addedAt?: number }>} */ list) =>
      [...list].filter((x) => x.tmdbId).sort((a, b) => (b.lastViewedAt || b.addedAt || 0) - (a.lastViewedAt || a.addedAt || 0));
    const watched = [
      ...recent(lib.movies).map((m) => ({ type: 'movie', id: Number(m.tmdbId), at: m.lastViewedAt || m.addedAt || 0 })),
      ...recent(lib.shows).map((s) => ({ type: 'tv', id: Number(s.tmdbId), at: s.lastViewedAt || s.addedAt || 0 })),
    ].sort((a, b) => b.at - a.at).filter((s) => !given.has(keyOf(s.type, s.id))).slice(0, RECOMMEND_SEEDS)
      // Dropped without a refill: a rating read from Plex changes no request.
      .filter((s) => !disliked.has(keyOf(s.type, s.id)));
    const liked = rated.filter((r) => r.rating === 'up' && !r.fromPlex).slice(0, RECOMMEND_SEEDS).map((r) => ({ type: r.media_type, id: r.id }));
    const seeds = [...new Map([...watched, ...liked].map((s) => [keyOf(s.type, s.id), s])).values()];
    const owned = new Set([...lib.movies, ...lib.shows].filter((x) => x.tmdbId).map((x) => String(x.tmdbId)));
    /** @type {Map<string, { item: any, votes: number }>} */
    const scored = new Map();
    await Promise.all(seeds.map(async (seed) => {
      const answer = await tmdb.get(`/${seed.type}/${seed.id}/recommendations`, {}, { ttlMs: RECOMMEND_TTL_MS }).catch(() => null);
      for (const r of answer?.results || []) {
        if (!r?.id || !r.poster_path || owned.has(String(r.id))) continue;
        const type = r.media_type === 'tv' || (!r.media_type && seed.type === 'tv') ? 'tv' : 'movie';
        const key = keyOf(type, r.id);
        if (disliked.has(key)) continue;
        const entry = scored.get(key) || { item: { ...r, media_type: type }, votes: 0 };
        entry.votes += 1;
        scored.set(key, entry);
      }
    }));
    const score = (/** @type {[string, { votes: number }]} */ [key, e]) => e.votes - SIMILAR_PENALTY * (lower.get(key) || 0);
    const items = [...scored]
      .sort((a, b) => score(b) - score(a) || (b[1].item.popularity || 0) - (a[1].item.popularity || 0))
      .slice(0, RECOMMEND_LIMIT)
      .map(([, e]) => e.item);
    res.json({ items });
  }));

  // Now playing: what Plex is streaming right now, to whom, and whether the
  // mini PC is converting it. Owner only (not in the access rules): it says
  // who is watching what.
  router.get('/plex/playing', route(async (_req, res) => {
    const data = await plex.json('/status/sessions');
    const text = (/** @type {unknown} */ v, max = 120) => (typeof v === 'string' ? v.slice(0, max) : '');
    const items = (data.Metadata || []).map((/** @type {any} */ m) => {
      const episode = m.type === 'episode';
      const thumb = [m.grandparentThumb, m.thumb].find((t) => typeof t === 'string' && THUMB_PATH.test(t)) || '';
      const ts = m.TranscodeSession;
      const decision = !ts ? 'direct' : ts.videoDecision === 'transcode' ? 'video' : ts.audioDecision === 'transcode' ? 'audio' : 'direct';
      return {
        title: text(episode ? m.grandparentTitle : m.title),
        subtitle: episode ? `S${Number(m.parentIndex) || 0} E${Number(m.index) || 0} \u00b7 ${text(m.title)}` : text(String(m.year || '')),
        thumb,
        user: text(m.User?.title, 60),
        player: text(m.Player?.title || m.Player?.product, 60),
        state: ['playing', 'paused', 'buffering'].includes(m.Player?.state) ? m.Player.state : 'playing',
        progress: m.duration ? Math.min(1, Math.max(0, (Number(m.viewOffset) || 0) / Number(m.duration))) : 0,
        transcode: decision === 'direct' ? '' : decision,
      };
    });
    res.json({ items });
  }));

  // "Continue watching" and "Recently added" for the home screen.
  router.get('/plex/home', route(async (_req, res) => {
    res.json(await homeCache.wrap('home', { ttlMs: live() ? LIVE_TTL_MS : HOME_TTL_MS }, async () => {
      const [hidden, onDeck, recent, id] = await Promise.all([
        // The rows still show when the library itself cannot be read.
        getLibrary().then((lib) => lib.hidden, () => /** @type {Set<string>} */ (new Set())),
        plex.json('/library/onDeck'),
        plex.json(`/library/recentlyAdded?X-Plex-Container-Start=0&X-Plex-Container-Size=${HOME_ROW_SIZE * 2}`),
        getMachineId().catch(() => ''),
      ]);
      /** @type {Set<string>} */
      const seen = new Set();
      const cards = (/** @type {any} */ list) => toHomeCards(list.Metadata || []).filter((card) => !hidden.has(card.key) && !hidden.has(card.libraryKey));
      const recentlyAdded = cards(recent).filter((card) => {
        if (seen.has(card.libraryKey)) return false; // one card per show, not per season
        seen.add(card.libraryKey);
        return true;
      });
      return {
        machineId: id,
        continueWatching: cards(onDeck).slice(0, HOME_ROW_SIZE),
        recentlyAdded: recentlyAdded.slice(0, HOME_ROW_SIZE),
      };
    }));
  }));

  // Posters come through here so the browser never needs the Plex token.
  router.get('/plex/thumb', route(async (req, res) => {
    const thumbPath = String(req.query.path || '');
    if (!THUMB_PATH.test(thumbPath)) throw new AppError(400, 'Not a poster path');
    const requested = Number.parseInt(String(req.query.w || ''), 10) || THUMB_DEFAULT_WIDTH;
    const width = Math.min(Math.max(requested, THUMB_MIN_WIDTH), THUMB_MAX_WIDTH);
    // Always JPEG: Plex crashes when it makes a WebP of a poster in shades of grey (images.js).
    const upstream = await plex.raw(
      `/photo/:/transcode?width=${width}&height=${Math.round(width * POSTER_ASPECT)}&minSize=1&upscale=1&url=${encodeURIComponent(thumbPath)}`,
      { headers: { Accept: 'image/*' } }
    );
    if (!upstream.ok) {
      await upstream.arrayBuffer().catch(() => undefined);
      throw new UpstreamError('Plex', 'Plex could not produce that poster', { status: upstream.status === 404 ? 404 : 502 });
    }
    const type = upstream.headers.get('content-type') || '';
    res.set('Content-Type', type.startsWith('image/') ? type : 'image/jpeg');
    res.set('Cache-Control', `public, max-age=${THUMB_CACHE_SECONDS}, immutable`);
    res.send(Buffer.from(await upstream.arrayBuffer()));
  }));

  /**
   * The players that have this item (or an episode inside it) open right now.
   * Best effort: if Plex won't say, the delete just goes ahead.
   * @param {string} key
   * @returns {Promise<string[]>}
   */
  async function playingOn(key) {
    try {
      const mc = await plex.json('/status/sessions');
      const players = (mc.Metadata || [])
        .filter((/** @type {any} */ s) => [s.ratingKey, s.parentRatingKey, s.grandparentRatingKey].map(String).includes(key))
        .map((/** @type {any} */ s) => String(s.Player?.title || s.Player?.product || 'another device'));
      return [...new Set(players)];
    } catch {
      return [];
    }
  }

  /** @param {unknown} value @returns {string} a library key, digits only */
  function itemKey(value) {
    const key = String(value ?? '');
    if (!/^\d{1,12}$/.test(key)) throw new AppError(400, 'Missing item key');
    return key;
  }

  /** @param {string} key @param {string} [query] @returns {Promise<any>} */
  async function libraryItem(key, query = '') {
    const answer = await plex.raw(`/library/metadata/${key}${query}`);
    let item;
    if (answer.ok) item = ((await answer.json())?.MediaContainer?.Metadata || [])[0];
    else await answer.arrayBuffer().catch(() => undefined);
    if (item) return item;
    if (answer.ok || answer.status === 404) throw new AppError(404, 'That item is no longer in the Plex library');
    throw new UpstreamError('Plex', `Plex answered with an error (HTTP ${answer.status})`);
  }

  /**
   * The title's page on watch.plex.tv, which the Plex phone app opens at the
   * title. '' when Plex has no name for it there (an unmatched file).
   * @param {any} item @returns {Promise<string>}
   */
  async function watchPath(item) {
    const named = (/** @type {unknown} */ slug) => (typeof slug === 'string' && PLEX_SLUG.test(slug) ? slug : '');
    if (item.type === 'movie' || item.type === 'show') return named(item.slug) && `${item.type}/${item.slug}`;
    const episode = item.type === 'episode';
    if (!episode && item.type !== 'season') return '';
    const season = episode ? item.parentIndex : item.index;
    const showKey = String((episode ? item.grandparentRatingKey : item.parentRatingKey) ?? '');
    let slug = named(episode ? item.grandparentSlug : item.parentSlug);
    if (!slug && /^\d{1,12}$/.test(showKey)) slug = named((await libraryItem(showKey).catch(() => null))?.slug);
    if (!slug || !Number.isInteger(season) || (episode && !Number.isInteger(item.index))) return '';
    return `show/${slug}/season/${season}${episode ? `/episode/${item.index}` : ''}`;
  }

  /**
   * What "Play in Plex" should start for a library item. A movie or episode is
   * itself; a show or season can't be played as such (the Plex TV app says
   * "This format isn't supported"), so it's the next episode: the one in
   * Continue Watching, else the first unwatched, else the first.
   * @param {string} key @param {any} item
   */
  async function playable(key, item) {
    if (item.type !== 'show' && item.type !== 'season') return { key, type: item.type };
    // Plex sends OnDeck.Metadata as a single object here (a list elsewhere).
    const deck = item.OnDeck?.Metadata;
    const onDeck = Array.isArray(deck) ? deck[0] : deck;
    if (item.type === 'show' && onDeck?.ratingKey) return { key: String(onDeck.ratingKey), type: 'episode', title: onDeck.title };
    // Specials (season 0) are never the place to start, unless they're all there is.
    const all = (await plex.json(`/library/metadata/${key}/allLeaves`)).Metadata || [];
    const leaves = all.filter((/** @type {any} */ e) => Number(e.parentIndex) !== 0);
    const pool = leaves.length ? leaves : all;
    const next = pool.find((/** @type {any} */ e) => !Number(e.viewCount)) || pool[0];
    if (!next) return { key, type: item.type };
    return { key: String(next.ratingKey), type: 'episode', title: next.title };
  }

  // Everything the page needs when "Play in Plex" is pressed. The machineId and
  // the keys come from the same server, the one asked here.
  router.get('/plex/playable/:key', route(async (req, res) => {
    const key = itemKey(req.params.key);
    const item = await libraryItem(key, '?includeOnDeck=1');
    const [start, watch, id] = await Promise.all([playable(key, item), watchPath(item), getMachineId().catch(() => '')]);
    res.json({ ...start, machineId: id, watch });
  }));

  // What a title's page says about the copy on disk. Nothing found is an empty answer.
  router.get('/plex/info/:key', route(async (req, res) => {
    const item = await libraryItem(itemKey(req.params.key)).catch((err) => {
      if (err?.status === 404) return {};
      throw err;
    });
    const media = item.Media?.[0] || {};
    const subtitles = (media.Part?.[0]?.Stream || []).filter((/** @type {any} */ s) => s.streamType === 3).map((/** @type {any} */ s) => String(s.language || 'Unknown'));
    res.json({
      summary: String(item.summary || ''),
      video: String(media.videoCodec || '').toUpperCase(),
      audio: [String(media.audioCodec || '').toUpperCase(), media.audioChannels ? `${Number(media.audioChannels)}ch` : ''].filter(Boolean).join(' '),
      subtitles: [...new Set(subtitles)],
    });
  }));

  // The TV app has just opened Plex: bring the player on that TV to the title.
  router.post('/plex/show', route(async (req, res) => {
    const key = itemKey(req.body?.key);
    const reported = req.body?.addresses ?? [];
    if (!Array.isArray(reported) || reported.length > MAX_ADDRESSES || !reported.every((a) => typeof a === 'string' && isIPv4(a) && isPrivateIp(a))) {
      throw new AppError(400, 'Not a list of home network addresses');
    }
    const [item, id] = await Promise.all([libraryItem(key), getMachineId()]);
    const device = String(res.locals.user?.clientKey || req.ip);
    const result = await player.show({ key, machineId: id, addresses: [device, ...reported], device });
    if (result.opened || result.reason === 'replaced') return res.json(result);
    const title = item.grandparentTitle ? `${item.grandparentTitle}: ${item.title}` : item.title;
    // A TV app from before it reported its addresses can usually not be told apart.
    const hint = reported.length || result.reason === 'busy' ? '' : '. Updating the Jarvis TV app may help';
    res.json({ ...result, message: `Could not open ${title} in Plex: ${NOT_OPENED[result.reason || 'not-found']}${hint}` });
  }));

  /** @param {Response} answer Plex's, to a delete */
  async function accepted(answer) {
    await answer.arrayBuffer().catch(() => undefined);
    if (answer.ok) return;
    throw new AppError(
      502,
      answer.status === 400
        ? `Plex couldn't delete the file (HTTP 400). It's usually still open: stop it on any TV or phone playing it, wait a few seconds and try again. If it keeps failing, check Settings > Library > "Allow media deletion" in Plex.`
        : `Plex refused the delete (HTTP ${answer.status}). Check Settings > Library > "Allow media deletion" in Plex.`
    );
  }

  /**
   * This computer's copies of a title that another computer also holds files of.
   * Asked for one by one: Plex cannot delete the others, and would fail as a whole.
   * @param {any[]} leaves films or episodes
   */
  async function deleteOwnCopies(leaves) {
    /** Two episodes can be one file. @type {Set<string>} */
    const done = new Set();
    for (const leaf of leaves) {
      const own = (leaf.Media || []).filter((/** @type {any} */ m) => {
        const files = filesOf({ Media: [m] });
        return files.length && files.every((f) => !deviceFiles?.isOnDevice(f) && !done.has(f));
      });
      if (!own.length || !/^\d+$/.test(String(leaf.ratingKey))) continue;
      if (own.length === leaf.Media.length) await accepted(await plex.deleteItem(leaf.ratingKey));
      else for (const m of own) await accepted(await plex.deleteItem(`${leaf.ratingKey}/media/${Number(m.id)}`));
      for (const f of filesOf({ Media: own })) done.add(f);
    }
  }

  router.post('/plex/delete', route(async (req, res) => {
    const verdict = pinGuard.check(req.body?.pin, res.locals.user?.clientKey || req.ip);
    if (!verdict.ok) throw new AppError(verdict.status, verdict.error);

    const key = String(req.body?.key ?? '');
    if (!/^\d{1,12}$/.test(key)) throw new AppError(400, 'Missing item key');

    // Only keys that are in the Plex library right now can be deleted, and the
    // name the user confirmed must still be the name of that item.
    const lib = await getLibrary({ fresh: true });
    const item = lib.index.get(key);
    if (!item) throw new AppError(404, 'That item is no longer in the Plex library');
    if (req.body?.title && req.body.title !== item.title) {
      throw new AppError(409, 'The library changed. Refresh and try again.');
    }

    // "S01E01-E02.mkv" is two episodes in Plex and one file on the drive.
    const alsoGone = item.type !== 'episode' ? [] : [...lib.index].filter(([k, e]) => k !== key && e.type === 'episode' && e.files.some((f) => item.files.includes(f))).map(([, e]) => e.title);
    if (alsoGone.length && req.body?.sameFile !== true) {
      throw new AppError(409, `The same file also holds ${alsoGone.join(' and ')}. Reload the page to see both, then delete.`);
    }

    // Windows can't delete a file that's open, and Plex keeps a movie open
    // while it's playing or paused on a TV. Say where, instead of a bare error.
    const openOn = await playingOn(key);
    if (openOn.length) {
      throw new AppError(409, `${item.title} is open in Plex on ${openOn.join(' and ')}. Stop it there (Back out of the player), then delete.`);
    }

    // A show still being added would bring back what is deleted here.
    const show = lib.shows.find((s) => s.key === key || s.seasons.some((season) => season.key === key || season.episodes.some((e) => e.key === key)));
    if (show?.tmdbId) onShowDelete?.(Number(show.tmdbId));

    const startedAt = now();
    // Read again rather than taken from the library, which leaves out what is on a computer that is off.
    const leaves = deviceFiles?.enabled
      ? (await plex.json(`/library/metadata/${key}${item.type === 'show' || item.type === 'season' ? '/allLeaves' : ''}`)).Metadata || [] : [];
    const elsewhere = leaves.flatMap((/** @type {any} */ l) => filesOf(l).map((file) => ({ file, key: String(l.ratingKey) })))
      .filter((/** @type {{ file: string }} */ { file }) => deviceFiles?.isOnDevice(file) && !deviceFiles.isGone(file));
    if (deviceFiles && leaves.some((/** @type {any} */ l) => filesOf(l).some(deviceFiles.isOnDevice))) {
      try {
        if (elsewhere.length) await deviceFiles.remove(elsewhere, item.title);
        await deleteOwnCopies(leaves);
      } finally {
        invalidate();
      }
    } else {
      await accepted(await plex.deleteItem(key));
      invalidate();
    }

    // Plex removes the files itself; confirm they are really gone.
    const own = item.files.filter((f) => !deviceFiles?.isOnDevice(f));
    let left = own;
    for (let attempt = 0; attempt < FILE_CHECK_ATTEMPTS && left.length; attempt++) {
      const stillThere = await Promise.all(left.map((file) => fileExists(file)));
      left = left.filter((_file, i) => stillThere[i]);
      if (left.length) await wait(FILE_CHECK_INTERVAL_MS);
    }
    // Plex on Windows only moves the files to the Recycle Bin; empty them out
    // of it so the space is really freed.
    recycleBin?.purge(own, { since: startedAt }).catch(() => undefined);
    logger.info('deleted from library', {
      type: item.type,
      title: item.title,
      files: item.files.length,
      filesLeft: left.length,
      bytes: item.size,
    });

    res.json({
      success: true,
      type: item.type,
      title: item.title,
      files: item.files.length,
      filesLeft: left.length,
      freedBytes: left.length ? null : item.size,
    });
  }));

  return { router, getMachineId, invalidate, invalidateHome: () => homeCache.clear(), getLibrary };
}

module.exports = { plexRoutes, THUMB_PATH };
