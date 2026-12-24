'use strict';

const express = require('express');
const { route, intParam } = require('../security');
const { AppError } = require('../errors');

/**
 * This computer's data for another of the owner's computers to keep, and what
 * is kept here (snapshot.js, keptCopies.js).
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../snapshot').createSnapshot>} deps.snapshot
 * @param {ReturnType<typeof import('../keptCopies').createKeptCopies>} deps.keptCopies
 * @param {ReturnType<typeof import('../computers').createComputers>} deps.computers
 */
function copyRoutes({ snapshot, keptCopies, computers }) {
  const router = express.Router();

  router.get('/copies', route(async (_req, res) => {
    res.json({ copies: await keptCopies.report() });
  }));

  // Only a paired computer's Jarvis, never a page: it holds everybody's lists.
  router.use('/copy', route(async (req, res, next) => {
    if (!(await computers.isFromComputer(req, res.locals.user))) throw new AppError(403, 'Only the owner\'s other computers can read this.');
    res.set('Cache-Control', 'no-store');
    next();
  }));
  router.get('/copy', route(async (_req, res) => {
    res.json(await snapshot.manifest());
  }));
  router.get('/copy/:id/:index', route(async (req, res, next) => {
    const { root, name } = snapshot.file(String(req.params.id), intParam(req.params.index, 'index', { min: 0 }));
    res.sendFile(name, { root, cacheControl: false, headers: { 'Content-Type': 'application/octet-stream' } }, (/** @type {any} */ err) => {
      if (err && !res.headersSent) next(new AppError(503, 'That file cannot be read right now.'));
    });
  }));

  return router;
}

module.exports = { copyRoutes };
