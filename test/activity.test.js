'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { describe, listActivity } = require('../src/activity');
const { createAudit } = require('../src/audit');
const { startApp } = require('./helpers');

/** @param {Partial<import('../src/audit').AuditEntry>} e */
const entry = (e) => /** @type {import('../src/audit').AuditEntry} */ ({ at: '2026-12-19T10:00:00.000Z', user: 'u', name: 'Kid', role: 'member', via: 'tailscale', method: 'POST', path: '/', status: 200, ...e });

test('activity: changes become sentences; reads, searches and failures are left out', async () => {
  assert.deepEqual(describe(entry({ path: '/api/library/add', details: { title: 'Heat' } })), { at: '2026-12-19T10:00:00.000Z', who: 'Kid', text: 'added Heat' });
  assert.equal(describe(entry({ path: '/api/plex/delete', details: { title: 'Heat' } }))?.text, 'deleted Heat from Plex');
  assert.equal(describe(entry({ path: '/api/qbt/delete', details: { deleteFiles: false } }))?.text, 'cancelled a download');
  assert.equal(describe(entry({ path: '/api/requests/movie/9/decision', details: { approve: false } }))?.text, 'declined a request');
  assert.equal(describe(entry({ method: 'PUT', path: '/api/requests/tv/9', details: { title: 'The Wire' } }))?.text, 'asked for The Wire');
  assert.equal(describe(entry({ path: '/api/library/search' })), null);
  assert.equal(describe(entry({ path: '/api/notifications/read' })), null);
  assert.equal(describe(entry({ path: '/api/library/add', status: 507 })), null, 'a refused add did not happen');

  const audit = { list: async () => [entry({ path: '/api/library/search' }), entry({ path: '/api/library/add', details: { title: 'A' } }), entry({ path: '/api/library/add', details: { title: 'B' } })] };
  assert.deepEqual((await listActivity(audit, 1)).map((i) => i.text), ['added A']);
});

test('audit: a body made to break the record does not stop the server', async (t) => {
  const app = await startApp({ upstream: () => undefined });
  t.after(app.close);
  // Thrown inside a response event, this would be an uncaught exception.
  await app.api('/api/nothing-here', { method: 'POST', body: { hashes: [{ toString: 1 }, 'abc', 7] }, headers: { 'content-type': 'application/json' } });
  const { entries } = (await app.api('/api/audit')).data;
  assert.deepEqual(entries[0].details, { hashes: ['?', 'abc', '7'] });
});

test('audit: a change whose caller left before the answer is recorded, and a rotated log still counts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-audit-'));
  const file = path.join(dir, 'audit.log');
  fs.writeFileSync(`${file}.1`, `${JSON.stringify(entry({ path: '/api/library/add', details: { title: 'Before' } }))}\n`);
  const audit = createAudit({ file });
  const app = express();
  app.use(express.json(), audit.middleware());
  /** @type {Promise<void>} */
  const closed = new Promise((resolve) => {
    app.post('/api/library/add', (_req, res) => { res.on('close', () => resolve()); request.destroy(); });
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve) => server.once('listening', resolve));
  const request = http.request({ port: /** @type {any} */ (server.address()).port, host: '127.0.0.1', method: 'POST', path: '/api/library/add', headers: { 'content-type': 'application/json' } });
  request.on('error', () => undefined);
  request.end(JSON.stringify({ title: 'Heat' }));
  await closed;
  assert.deepEqual((await listActivity(audit, 5)).map((i) => i.text), ['added Heat (left before the answer, so it may not have happened)', 'added Before']);
});
