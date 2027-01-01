'use strict';

const express = require('express');
const { route, intParam, mediaType } = require('../security');
const { AppError } = require('../errors');
const { HOLIDAYS, holidayById } = require('../holidays');

/** @param {{ title: string, year: string }} r */
const label = (r) => (r.year ? `${r.title} (${r.year})` : r.title);

/** The title, and the holidays whose episodes were named with it. @param {{ title: string, year: string }} r @param {string[]} holidays */
const asked = (r, holidays) => (holidays.length ? `${label(r)}, including ${holidays.join(' and ')} episodes` : label(r));

/**
 * Requests: members ask for a title, the owner approves or declines.
 * Approving records the decision and tells whoever asked; it does not add
 * anything by itself.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../requests').createRequests>} deps.requests
 * @param {{ send: (message: string, options?: { level?: 'info' | 'success' | 'warning', audience?: any }) => Promise<boolean> }} deps.notifier
 */
function requestRoutes({ requests, notifier }) {
  const router = express.Router();
  /** Only the owner sees who asked by login, and when. @param {import('../access').User} user @param {any} r */
  const shownTo = (user, r) => (user.role === 'owner' ? r : { ...r, askers: r.askers.map((/** @type {any} */ a) => ({ name: a.name })) });

  router.get('/requests', route(async (_req, res) => {
    const user = res.locals.user;
    res.json({ items: (await requests.list(user)).map((r) => shownTo(user, r)) });
  }));

  router.put('/requests/:type/:id', route(async (req, res) => {
    const type = mediaType(req.params.type);
    const id = intParam(req.params.id, 'id');
    const user = res.locals.user;
    const { request, created, joined } = await requests.ask(user, type, id, req.body);
    if ((created || joined) && user.role !== 'owner') {
      const holiday = holidayById(String(req.body?.holiday));
      await notifier.send(`${user.name} asked for ${asked(request, holiday ? [holiday.name] : [])}.`, { audience: 'owner' });
    }
    res.json({ request: shownTo(user, request) });
  }));

  router.delete('/requests/:type/:id', route(async (req, res) => {
    const type = mediaType(req.params.type);
    const id = intParam(req.params.id, 'id');
    res.json(await requests.withdraw(res.locals.user, type, id));
  }));

  // Owner only: not in the member rules in src/access.js.
  router.post('/requests/:type/:id/decision', route(async (req, res) => {
    const type = mediaType(req.params.type);
    const id = intParam(req.params.id, 'id');
    if (typeof req.body?.approve !== 'boolean') throw new AppError(400, 'approve must be true or false');
    const before = (await requests.list(res.locals.user)).find((r) => r.media_type === type && r.id === id);
    const request = await requests.decide(type, id, req.body.approve);
    for (const asker of request.askers) {
      const names = HOLIDAYS.filter((h) => (asker.holidays?.[h.id] ?? 0) > (before?.decidedAt ?? 0)).map((h) => h.name);
      const what = asked(request, names);
      const message = req.body.approve
        ? `Approved: ${what}. It shows up in the library once it has been added.`
        : `Not this time: ${what}.`;
      await notifier.send(message, { level: req.body.approve ? 'success' : 'info', audience: `user:${asker.id}` });
    }
    res.json({ request });
  }));

  return router;
}

module.exports = { requestRoutes };
