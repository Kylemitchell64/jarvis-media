'use strict';

const express = require('express');
const { route, textParam, intParam } = require('../security');

/**
 * The import folder (owner only: not in the access rules).
 * @param {{ importFolder: ReturnType<typeof import('../importFolder').createImportFolder> }} deps
 */
function importRoutes({ importFolder }) {
  const router = express.Router();
  router.get('/import', route(async (_req, res) => {
    res.json(await importFolder.list());
  }));
  router.post('/import', route(async (req, res) => {
    const name = textParam(req.body?.name, 'name', { max: 400 });
    const title = textParam(req.body?.title, 'title', { max: 200 });
    const year = intParam(req.body?.year, 'year', { min: 1880, max: 2100 });
    res.json(await importFolder.importMovie({ name, title, year }));
  }));
  return router;
}

module.exports = { importRoutes };
