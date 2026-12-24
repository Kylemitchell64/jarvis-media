'use strict';

const express = require('express');
const { route } = require('../security');

/**
 * "Update available" for the owner. Both routes are owner-only: they are not
 * in RULES in src/access.js, so the access check refuses everyone else.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../update').createUpdate>} deps.update
 */
function updateRoutes({ update }) {
  const router = express.Router();

  router.get('/update', route(async (_req, res) => {
    res.json(await update.status());
  }));

  // Starts the deploy script and answers at once; the page follows it through GET.
  router.post('/update', route(async (_req, res) => {
    res.status(202).json(await update.startUpdate());
  }));

  return router;
}

module.exports = { updateRoutes };
