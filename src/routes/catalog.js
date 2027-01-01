'use strict';

const express = require('express');
const { TTL } = require('../tmdb');
const { route, intParam, textParam, mediaType } = require('../security');
const { AppError } = require('../errors');
const { discoverParams, loadHomeRows } = require('../home');
const { personalRows } = require('../taste');

const MAX_TMDB_PAGE = 500; // TMDB refuses pages beyond this
const DETAIL_EXTRAS = 'credits,recommendations,content_ratings,release_dates,videos,watch/providers';
/** Lists of TMDB ids: "28", "28,12" (and) or "28|12" (or). */
const ID_LIST = /^\d{1,9}([,|]\d{1,9}){0,9}$/;

/** These routes have always treated anything that is not "tv" as "movie". */
const listType = (/** @type {unknown} */ value) => (value === 'tv' ? 'tv' : 'movie');

/**
 * @param {unknown} value
 * @param {string} name
 */
function idList(value, name) {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !ID_LIST.test(value)) throw new AppError(400, `${name} must be a list of ids`);
  return value;
}

/**
 * Browse and search, backed by TMDB.
 * @param {{ tmdb: ReturnType<typeof import('../tmdb').createTmdb>, ratings: Pick<ReturnType<typeof import('../taste').createRatings>, 'forUser'> }} deps
 */
function catalogRoutes({ tmdb, ratings }) {
  const router = express.Router();

  // Every home row in one answer: one round trip from a phone instead of nineteen.
  router.get('/home', route(async (_req, res) => {
    res.json({ rows: await personalRows(tmdb, await loadHomeRows(tmdb), await ratings.forUser(res.locals.user).list()) });
  }));

  router.get('/trending/:type', route(async (req, res) => {
    res.json(await tmdb.get(`/trending/${listType(req.params.type)}/week`));
  }));

  router.get('/popular/:type', route(async (req, res) => {
    res.json(await tmdb.get(`/${listType(req.params.type)}/popular`));
  }));

  router.get('/search', route(async (req, res) => {
    const query = textParam(req.query.q, 'query parameter q', { max: 200 });
    res.json(await tmdb.get('/search/multi', { query }, { ttlMs: TTL.search }));
  }));

  router.get('/details/:type/:id', route(async (req, res) => {
    const type = mediaType(req.params.type);
    const id = intParam(req.params.id, 'id');
    res.json(await tmdb.get(`/${type}/${id}`, { append_to_response: DETAIL_EXTRAS }, { ttlMs: TTL.details }));
  }));

  // A film series (TMDB collection): its parts in release order.
  router.get('/collection/:id', route(async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const data = await tmdb.get(`/collection/${id}`, {}, { ttlMs: TTL.details });
    const parts = (Array.isArray(data?.parts) ? data.parts : [])
      .filter((/** @type {any} */ p) => p?.id)
      .sort((/** @type {any} */ a, /** @type {any} */ b) => String(a.release_date || '9999').localeCompare(String(b.release_date || '9999')));
    res.json({ id, name: typeof data?.name === 'string' ? data.name : '', parts });
  }));

  router.get('/discover/:type', route(async (req, res) => {
    const type = listType(req.params.type);
    const provider = idList(req.query.provider, 'provider');
    res.json(await tmdb.get(`/discover/${type}`, discoverParams({
      genre: idList(req.query.genre, 'genre'),
      provider,
      page: intParam(req.query.page, 'page', { max: MAX_TMDB_PAGE, fallback: 1 }),
    })));
  }));

  router.get('/now-playing', route(async (_req, res) => {
    res.json(await tmdb.get('/movie/now_playing'));
  }));

  router.get('/top-rated/:type', route(async (req, res) => {
    const page = intParam(req.query.page, 'page', { max: MAX_TMDB_PAGE, fallback: 1 });
    res.json(await tmdb.get(`/${listType(req.params.type)}/top_rated`, { page }));
  }));

  return router;
}

module.exports = { catalogRoutes };
