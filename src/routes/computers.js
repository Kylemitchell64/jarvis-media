'use strict';

const express = require('express');
const { route } = require('../security');
const { AppError } = require('../errors');
const { THIS } = require('../computers');

const MAX_FILES = 200;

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
 * @param {ReturnType<typeof import('../share').createShare>} deps.share
 * @param {import('../logger').Logger} [deps.logger]
 * @param {(hash: string) => void} [deps.onStopped] a download there was paused, removed or deleted
 * @param {() => Promise<{ freeGB: string, totalGB: string, low: boolean, downloads?: boolean, extraGB?: string, extraTotalGB?: string }>} deps.diskUsage
 */
function computerRoutes({ computers, share, diskUsage, logger, onStopped }) {
  const router = express.Router();

  router.get('/computers', route(async (_req, res) => {
    if (!computers.enabled) return res.json({ computers: [] });
    const [disk, others] = await Promise.all([diskUsage().catch(() => null), computers.list()]);
    res.json({ computers: [{ id: THIS, name: computers.name, online: true, freeGB: disk ? disk.freeGB : null, low: Boolean(disk?.low), downloads: disk?.downloads !== false, ...(disk ? { totalGB: disk.totalGB } : {}), ...(disk?.extraGB ? { extraGB: disk.extraGB, extraTotalGB: disk.extraTotalGB } : {}) }, ...others] });
  }));

  router.get('/computers/:id/torrents', route(async (req, res) => {
    res.json(await computers.torrents(req.params.id));
  }));

  router.post('/computers/:id/pause', route(async (req, res) => {
    const hash = hashOf(req.body);
    const paused = req.body?.paused !== false;
    const answer = await computers.pause(req.params.id, { hash, paused });
    if (paused) onStopped?.(hash);
    res.json(answer);
  }));

  router.post('/computers/:id/remove', route(async (req, res) => {
    const hash = hashOf(req.body);
    const answer = await computers.remove(req.params.id, { hash, confirmPartial: req.body?.confirmPartial === true });
    onStopped?.(hash);
    res.json(answer);
  }));

  router.post('/computers/:id/delete', route(async (req, res) => {
    const hash = hashOf(req.body);
    const answer = await computers.delete(req.params.id, { hash, pin: String(req.body?.pin ?? '').slice(0, 100) });
    onStopped?.(hash);
    res.json(answer);
  }));

  router.get('/computers/found', route(async (_req, res) => {
    res.json(await computers.candidates());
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

  // On a contributor: its main server deletes a title. The owner gave the PIN there.
  router.post('/computers/delete-files', route(async (req, res) => {
    if (!(await computers.isFromMainServer(req, res.locals.user))) throw new AppError(403, 'Only the main server set on this computer can delete its files.');
    const files = req.body?.files;
    if (!Array.isArray(files) || !files.length || files.length > MAX_FILES || !files.every((f) => typeof f === 'string')) throw new AppError(400, 'Missing files');
    const deleted = await share.remove(files.map((f) => f.split('/')));
    logger?.info('deleted files for the main server', { title: String(req.body?.title ?? '').slice(0, 200), files: deleted });
    res.json({ success: true, deleted });
  }));

  return router;
}

module.exports = { computerRoutes };
