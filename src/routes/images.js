'use strict';

const express = require('express');
const { route } = require('../security');
const { AppError } = require('../errors');
const { PRESETS, TMDB_FILE } = require('../images');

/** A cached file's name is TMDB's, which never changes content. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** A pass-through fallback: retry later, when Plex may make the WebP. */
const FALLBACK_CACHE = 'public, max-age=3600';

/**
 * GET /img/:preset/:file  e.g. /img/poster/abc123.jpg
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../images').createImageCache>} deps.images
 */
function imageRoutes({ images }) {
  const router = express.Router();

  router.get('/img/:preset/:file', route(async (req, res) => {
    const preset = String(req.params.preset);
    const file = String(req.params.file);
    if (!Object.hasOwn(PRESETS, preset)) throw new AppError(404, 'No such image size');
    if (!TMDB_FILE.test(file)) throw new AppError(400, 'Not an image name');
    const webp = /\bimage\/webp\b/i.test(String(req.headers.accept || ''));
    let image;
    try {
      image = await images.get(preset, file, webp);
    } catch (err) {
      const status = /** @type {any} */ (err)?.status === 404 ? 404 : 502;
      throw new AppError(status, status === 404 ? 'No such image' : 'That image could not be loaded right now');
    }
    res.set({
      'Content-Type': image.type,
      'Cache-Control': image.cacheable ? IMMUTABLE : FALLBACK_CACHE,
      Vary: 'Accept',
    });
    res.send(image.body);
  }));

  return router;
}

module.exports = { imageRoutes };
