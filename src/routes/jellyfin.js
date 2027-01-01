'use strict';

const express = require('express');
const { TtlCache } = require('../cache');
const { route } = require('../security');
const { AppError, UpstreamError } = require('../errors');
const { buildJellyfinLibrary } = require('../jellyfinLibrary');

// Jellyfin has no change feed like Plex's, so the library is re-read every minute.
const LIBRARY_TTL_MS = 60 * 1000;
const ITEM_ID = /^[0-9a-f]{32}$/i;
const THUMB_MIN_WIDTH = 60;
const THUMB_MAX_WIDTH = 800;
const THUMB_DEFAULT_WIDTH = 240;
// Jellyfin's poster address has no version in it, so a day, not a week.
const THUMB_CACHE_SECONDS = 24 * 60 * 60;
const NOT_SET_UP = 'Jellyfin is not set up on this PC';

/**
 * The Jellyfin library for the Library tab, its posters, and the "Play in
 * Jellyfin" address of one item. Read only: deleting is Plex's (see
 * routes/plex.js), so no route here changes anything in Jellyfin. Every answer
 * is built from validated ids, and no Jellyfin address or key goes out in one.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../jellyfin').createJellyfin>} deps.jellyfin
 * @param {(files: string[]) => boolean} [deps.isHidden] files on a computer that is off
 * @param {() => number} [deps.now]
 */
function jellyfinRoutes({ jellyfin, isHidden, now = Date.now }) {
  const router = express.Router();
  /** @type {TtlCache<{ movies: import('../library').Movie[], shows: import('../library').Show[] }>} */
  const libraryCache = new TtlCache({ maxEntries: 2, now });

  // ?fresh=1 (Library > Refresh) reads Jellyfin again; a failure still falls back to the last answer.
  router.get('/jellyfin/library', route(async (req, res) => {
    if (!jellyfin.configured) throw new AppError(409, NOT_SET_UP);
    const lib = await libraryCache.wrap('library', { ttlMs: LIBRARY_TTL_MS, refresh: req.query.fresh === '1' }, async () =>
      buildJellyfinLibrary(await jellyfin.listLibrary(), isHidden));
    res.json({ movies: lib.movies, shows: lib.shows, canDelete: false });
  }));

  // Posters come through here so the browser never needs the Jellyfin address or key.
  router.get('/jellyfin/thumb', route(async (req, res) => {
    const id = String(req.query.id || '');
    if (!ITEM_ID.test(id)) throw new AppError(400, 'Not a Jellyfin item id');
    const requested = Number.parseInt(String(req.query.w || ''), 10) || THUMB_DEFAULT_WIDTH;
    const width = Math.min(Math.max(requested, THUMB_MIN_WIDTH), THUMB_MAX_WIDTH);
    if (!jellyfin.configured) throw new AppError(409, NOT_SET_UP);
    const upstream = await jellyfin.image(id, width);
    if (!upstream.ok) {
      await upstream.arrayBuffer().catch(() => undefined);
      throw new UpstreamError('Jellyfin', 'Jellyfin has no poster for that title', { status: upstream.status === 404 ? 404 : 502 });
    }
    // A poster Jellyfin may not read breaks off after the headers.
    const body = await upstream.arrayBuffer().catch((err) => {
      throw new UpstreamError('Jellyfin', 'Jellyfin could not send that poster', { status: 502, cause: err });
    });
    const type = upstream.headers.get('content-type') || '';
    res.set('Content-Type', type.startsWith('image/') ? type : 'image/jpeg');
    res.set('Cache-Control', `public, max-age=${THUMB_CACHE_SECONDS}`);
    res.send(Buffer.from(body));
  }));

  // "Play in Jellyfin" from the Library tab: the item's page in Jellyfin.
  router.get('/jellyfin/item/:id', route(async (req, res) => {
    const id = String(req.params.id || '');
    if (!ITEM_ID.test(id)) throw new AppError(400, 'Not a Jellyfin item id');
    if (!jellyfin.configured) throw new AppError(409, NOT_SET_UP);
    const url = await jellyfin.openUrl(id);
    if (!url) throw new AppError(404, 'That item is not in the Jellyfin library');
    res.json({ url });
  }));

  router.get('/jellyfin/info/:id', route(async (req, res) => {
    const id = String(req.params.id || '');
    if (!ITEM_ID.test(id)) throw new AppError(400, 'Not a Jellyfin item id');
    if (!jellyfin.configured) throw new AppError(409, NOT_SET_UP);
    res.json(await jellyfin.titleInfo(id));
  }));

  return { router, invalidate: () => libraryCache.clear() };
}

module.exports = { jellyfinRoutes };
