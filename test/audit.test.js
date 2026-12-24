'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers');

test('audit: a flood of refused requests is counted, not written out, and its paths are cut short', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const refused = () => app.api(`/api/${'x'.repeat(3000)}`, { method: 'POST', body: {} });
  for (let i = 0; i < 45; i++) await refused();
  await app.api('/api/settings', { method: 'PUT', body: { lowDiskGB: 42 } });
  const { entries } = (await app.api('/api/audit?limit=200')).data;
  assert.equal(entries[0].path, '/api/settings', 'what did change is still written down');
  assert.equal(entries.length, 31);
  assert.ok(entries.every((/** @type {any} */ e) => e.path.length <= 200));
});

test('audit: a flood from one device does not hide what another one is refused', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = await startApp({ env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' } });
  t.after(app.close);
  const as = (/** @type {string} */ login, /** @type {string} */ address) => ({ 'tailscale-user-login': login, 'x-forwarded-for': address });
  const [kid, owner] = [as('kid@example.com', '100.64.0.2'), as('owner@example.com', '100.64.0.1')];
  for (let i = 0; i < 40; i++) await app.api('/api/qbt/delete', { method: 'POST', body: {}, headers: kid });
  assert.equal((await app.api('/api/plex/delete', { method: 'POST', body: { key: '1', pin: '0000' }, headers: owner })).status, 403);
  const read = async () => (await app.api('/api/audit?limit=200', { headers: owner })).data.entries;
  assert.equal((await read())[0].path, '/api/plex/delete', 'the wrong PIN is written down');
  t.mock.timers.tick(60 * 1000);
  const [more] = await read();
  assert.equal(more.user, 'ts:kid@example.com');
  assert.equal(more.details.title, '10 more refused requests');
});
