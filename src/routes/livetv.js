'use strict';

const express = require('express');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { route, rateLimit } = require('../security');
const { AppError, UpstreamError } = require('../errors');

const STREAM_ID = /^jarvis-tv-[0-9a-f]{24}$/;
const AD_ID = /^[0-9a-f]{12}$/;
const PIECE = /^\d{1,6}\.ts$/;

/**
 * Live TV (see livetv.js) for everyone who may browse. Streams go through here,
 * so no Plex address or token reaches the page, and only the person who started
 * a stream can read it.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../livetv').createLiveTv>} deps.liveTv
 * @param {Pick<ReturnType<typeof import('../ads').createAds>, 'file'>} [deps.ads]
 * @param {() => number} [deps.now]
 */
function liveTvRoutes({ liveTv, ads, now = Date.now }) {
  const router = express.Router();
  /** @param {import('../livetv').Slot} s */
  const shown = (s) => ({ show: s.show, season: s.season, episode: s.episode, title: s.title, thumb: s.thumb, start: s.start, end: s.end });
  /** @param {unknown} id */
  const streamId = (id) => {
    if (typeof id !== 'string' || !STREAM_ID.test(id)) throw new AppError(400, 'Not a stream');
    return id;
  };

  router.get('/livetv', route(async (_req, res) => {
    const guide = await liveTv.guide();
    res.json({ time: guide.time, now: guide.now && shown(guide.now), next: guide.next.map(shown) });
  }));

  router.post('/livetv/tune', rateLimit({ windowMs: 60 * 1000, max: 20, now }), route(async (_req, res) => {
    const { id, start, slot, pods, moment, time } = await liveTv.tune(res.locals.user.id);
    res.json({ id, start, time, src: id && `/api/livetv/stream/${id}/index.m3u8`, now: shown(slot), pods, moment });
  }));

  router.post('/livetv/stop', route(async (req, res) => {
    await liveTv.stop(streamId(req.body?.id), res.locals.user.id);
    res.json({ success: true });
  }));

  router.get('/livetv/ad/:id', route(async (req, res, next) => {
    const file = AD_ID.test(String(req.params.id)) && await ads?.file(String(req.params.id));
    if (!file) throw new AppError(404, 'That ad is not there.');
    // Browsers ask for a part of the file at a time; sendFile answers that.
    res.sendFile(file, { dotfiles: 'allow', maxAge: '1h' }, (err) => { if (err && !res.headersSent) next(new AppError(404, 'That ad is not there.')); });
  }));

  router.get('/livetv/stream/:id/index.m3u8', (req, res) => {
    const list = liveTv.list(streamId(req.params.id), res.locals.user.id);
    res.set('Cache-Control', 'no-store').type('application/vnd.apple.mpegurl').send(list);
  });

  router.get('/livetv/stream/:id/:file', route(async (req, res) => {
    const file = String(req.params.file);
    if (!PIECE.test(file)) throw new AppError(400, 'Not part of a stream');
    const upstream = await liveTv.piece(streamId(req.params.id), res.locals.user.id, file);
    if (!upstream.ok || !upstream.body) {
      await upstream.arrayBuffer().catch(() => undefined);
      throw new UpstreamError('Plex', 'That part of the stream is not ready');
    }
    res.set('Cache-Control', 'no-store').type('video/mp2t');
    // A player that is closed mid-piece is not an error.
    await pipeline(Readable.fromWeb(/** @type {any} */ (upstream.body)), res).catch(() => undefined);
  }));

  return router;
}

module.exports = { liveTvRoutes };
