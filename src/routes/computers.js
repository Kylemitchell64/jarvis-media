'use strict';

const express = require('express');
const { route } = require('../security');
const { AppError } = require('../errors');
const { THIS } = require('../computers');

/** @param {any} body */
function hashOf(body) {
  const hash = String(body?.hash ?? '').toLowerCase();
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) throw new AppError(400, 'Missing download id');
  return hash;
}

/**
 * The other computers' downloads (see computers.js). Only these fields are
 * passed on. Adding goes through /library/add, which checks the link here.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import('../computers').createComputers>} deps.computers
 * @param {() => Promise<{ freeGB: string, low: boolean, downloads?: boolean }>} deps.diskUsage
 */
function computerRoutes({ computers, diskUsage }) {
  const router = express.Router();

  router.get('/computers', route(async (_req, res) => {
    if (!computers.enabled) return res.json({ computers: [] });
    const [disk, others] = await Promise.all([diskUsage().catch(() => null), computers.list()]);
    res.json({ computers: [{ id: THIS, name: computers.name, online: true, freeGB: disk ? disk.freeGB : null, low: Boolean(disk?.low), downloads: disk?.downloads !== false }, ...others] });
  }));

  router.get('/computers/:id/torrents', route(async (req, res) => {
    res.json(await computers.torrents(req.params.id));
  }));

  router.post('/computers/:id/pause', route(async (req, res) => {
    res.json(await computers.pause(req.params.id, { hash: hashOf(req.body), paused: req.body?.paused !== false }));
  }));

  router.post('/computers/:id/remove', route(async (req, res) => {
    res.json(await computers.remove(req.params.id, { hash: hashOf(req.body), confirmPartial: req.body?.confirmPartial === true }));
  }));

  router.post('/computers/:id/delete', route(async (req, res) => {
    res.json(await computers.delete(req.params.id, { hash: hashOf(req.body), pin: String(req.body?.pin ?? '').slice(0, 100) }));
  }));

  // Adding and removing devices, from Settings (owner).
  router.get('/computers/found', route(async (_req, res) => {
    res.json({ found: await computers.candidates() });
  }));
  router.post('/computers/add', route(async (req, res) => {
    res.json(await computers.add(req.body?.host));
  }));
  router.post('/computers/forget', route(async (req, res) => {
    res.json(await computers.forget(req.body?.id));
  }));
  // Asked by another device's Jarvis, never by a page.
  router.post('/computers/pair', route(async (req, res) => {
    res.json(await computers.pairWith(req, res.locals.user));
  }));
  router.post('/computers/unpair', route(async (req, res) => {
    res.json(await computers.unpairFrom(req, res.locals.user));
  }));

  return router;
}

module.exports = { computerRoutes };
