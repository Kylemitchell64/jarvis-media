'use strict';

const express = require('express');
const { listActivity } = require('../activity');
const { route, intParam, textParam, rateLimit } = require('../security');
const { capabilities } = require('../access');
const { AppError } = require('../errors');

const TOKEN_ID = /^[a-f0-9]{12}$/;

/**
 * The signed-in person, their notifications, read-only access tokens and the
 * audit log. Permissions are enforced by access.authorizeMiddleware(); the
 * owner-only routes here are owner-only because they are not in its RULES.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../access').createAccess>} deps.access
 * @param {ReturnType<typeof import('../audit').createAudit>} deps.audit
 * @param {ReturnType<typeof import('../notifications').createNotifications>} deps.notifications
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<typeof import('../prefs').createPrefs>} deps.prefs
 * @param {ReturnType<typeof import('../jellyfin').createJellyfin>} deps.jellyfin
 * @param {() => number} [deps.now]
 */
function accessRoutes({ access, audit, notifications, config, prefs, jellyfin, now = Date.now }) {
  const router = express.Router();

  /** @param {import('express').Response} res @returns {import('../access').User} */
  const userOf = (res) => res.locals.user;

  router.get('/me', route(async (_req, res) => {
    const user = userOf(res);
    res.json({
      id: user.id,
      name: user.name,
      login: user.login,
      role: user.role,
      via: user.via,
      can: capabilities(user),
      library: (await prefs.get(user)).library,
      access: { mode: access.mode, publicUrl: config.publicUrl || null },
      // The Tailscale account new devices sign in with: shown to the owner only.
      tailscaleAccount: user.role === 'owner' ? (config.accessOwners[0] || '') : '',
    });
  }));

  // The library the Library tab reads from: Plex, or Jellyfin where Jellyfin is set up.
  router.put('/me/library', route(async (req, res) => {
    const library = req.body?.library;
    if (library === 'jellyfin' && !jellyfin?.configured) throw new AppError(409, 'Jellyfin is not set up on this PC');
    res.json(await prefs.setLibrary(userOf(res), library));
  }));

  router.get('/notifications', route(async (req, res) => {
    const limit = intParam(req.query.limit, 'limit', { min: 1, max: 200, fallback: 50 });
    res.json(await notifications.list(userOf(res), limit));
  }));

  router.post('/notifications/read', route(async (_req, res) => {
    res.json(await notifications.markAllRead(userOf(res)));
  }));

  router.post('/notifications/test', rateLimit({ windowMs: 60 * 1000, max: 3, now }), route(async (_req, res) => {
    await notifications.send('Test notification: notifications are working.', { audience: 'owner' });
    res.json({ sent: true });
  }));

  router.get('/access/tokens', route(async (_req, res) => {
    res.json({ tokens: await access.listTokens() });
  }));

  router.post('/access/tokens', rateLimit({ windowMs: 60 * 1000, max: 5, now }), route(async (req, res) => {
    const label = textParam(req.body?.label, 'label', { max: 60 });
    res.status(201).json(await access.createToken(label));
  }));

  router.delete('/access/tokens/:id', route(async (req, res) => {
    const id = textParam(req.params.id, 'id', { max: 12 });
    if (!TOKEN_ID.test(id)) {
      res.status(400).json({ error: 'Not a token id' });
      return;
    }
    res.json(await access.revokeToken(id));
  }));

  // The activity feed: the audit log as plain sentences (owner).
  router.get('/activity', route(async (req, res) => {
    const limit = intParam(req.query.limit, 'limit', { min: 1, max: 100, fallback: 50 });
    res.json({ items: await listActivity(audit, limit) });
  }));

  router.get('/audit', route(async (req, res) => {
    const limit = intParam(req.query.limit, 'limit', { min: 1, max: 500, fallback: 200 });
    res.json({ entries: await audit.list(limit) });
  }));

  return router;
}

module.exports = { accessRoutes };
