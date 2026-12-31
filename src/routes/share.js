'use strict';

const express = require('express');
const { route } = require('../security');
const { AppError } = require('../errors');

const BASE = '/api/share';
const METHODS = 'OPTIONS, GET, HEAD, PROPFIND';

/** @param {string} text */
const xml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** One file or folder in a WebDAV answer. @param {string[]} parts @param {import('../share').Entry} entry */
function describe(parts, entry) {
  const href = [BASE, ...parts.map(encodeURIComponent)].join('/') + (entry.folder ? '/' : '');
  return `<D:response><D:href>${xml(href)}</D:href><D:propstat><D:prop><D:displayname>${xml(entry.name)}</D:displayname>`
    + `<D:getlastmodified>${entry.modified.toUTCString()}</D:getlastmodified>`
    + (entry.folder ? '<D:resourcetype><D:collection/></D:resourcetype>' : `<D:resourcetype/><D:getcontentlength>${entry.size}</D:getcontentlength>`)
    + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
}

/**
 * This computer's media for the owner's other computers (see share.js), as the
 * small read-only part of WebDAV that rclone needs: list a folder, read a file.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../share').createShare>} deps.share
 * @param {ReturnType<typeof import('../computers').createComputers>} deps.computers
 */
function shareRoutes({ share, computers }) {
  const router = express.Router();
  const paths = ['/share', '/share/*path'];
  /** Express has decoded each part. A trailing slash leaves an empty one. @param {import('express').Request} req */
  const partsOf = (req) => /** @type {string[]} */ (/** @type {unknown} */ (req.params.path || [])).filter((p, i, all) => p || i < all.length - 1);

  router.all(paths, route(async (req, res, next) => {
    if (!(await computers.isFromComputer(req, res.locals.user))) throw new AppError(403, 'Only the owner\'s other computers can read these folders.');
    res.set({ DAV: '1', Allow: METHODS });
    if (!METHODS.split(', ').includes(req.method)) throw new AppError(405, 'These folders are read-only.');
    next();
  }));

  router.options(paths, (_req, res) => { res.status(204).end(); });

  router.propfind(paths, route(async (req, res) => {
    const depth = req.headers.depth;
    if (depth !== '0' && depth !== '1') throw new AppError(403, 'List one folder at a time.');
    const parts = partsOf(req);
    const self = await share.entry(parts);
    const inside = depth === '1' && self.folder ? await share.list(parts) : [];
    const answers = [describe(parts, self), ...inside.map((e) => describe([...parts, e.name], e))];
    res.status(207).type('application/xml').send(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${answers.join('')}</D:multistatus>`);
  }));

  router.get(paths, route(async (req, res, next) => {
    const { root, inside } = await share.file(partsOf(req));
    if (res.closed) return;
    if (req.method === 'GET') res.once('close', share.read());
    // Handles byte ranges and HEAD. A player that skips closes the connection, which is no error.
    res.sendFile(inside, { root, cacheControl: false }, (/** @type {any} */ err) => {
      if (err && !res.headersSent) next(new AppError(503, 'That file cannot be read right now.'));
    });
  }));

  return router;
}

module.exports = { shareRoutes };
