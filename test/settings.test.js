'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSettings } = require('../src/settings');
const { startApp } = require('./helpers');

test('settings: applied at once, saved to the config file with its other values, and checked first', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'jarvis-config.json');
  const secret = 'ab'.repeat(16);
  fs.writeFileSync(file, JSON.stringify({ tmdbApiKey: secret, backupFolder: dir, disk: { mediaDrive: 'D:\\' } }));
  const settings = createSettings({ config: { lowDiskGB: 10, seedRemoveMinutes: 30 }, configFile: file });

  const result = settings.set({ lowDiskGB: 25, seedRemoveMinutes: 0 });
  assert.deepEqual(result, { values: { lowDiskGB: 25, seedRemoveMinutes: 0 }, saved: true });
  assert.equal(settings.lowDiskGB(), 25);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.tmdbApiKey, secret, 'secrets are carried over untouched');
  assert.deepEqual(written.disk, { mediaDrive: 'D:\\', lowDiskGB: 25 });
  assert.equal(written.downloads.seedRemoveMinutes, 0);

  assert.throws(() => settings.set({ lowDiskGB: 50, seedRemoveMinutes: -1 }), /seedRemoveMinutes must be/);
  assert.equal(settings.lowDiskGB(), 25, 'a bad field changes nothing');
  assert.throws(() => settings.set({ deletePin: 1234 }), /Unknown setting/);
  assert.throws(() => settings.set({ lowDiskGB: '20' }), /whole number/);
});

test('settings: no config file still applies the change, just not saved', () => {
  const settings = createSettings({ config: { lowDiskGB: 10, seedRemoveMinutes: 30 } });
  assert.deepEqual(settings.set({ seedRemoveMinutes: 60 }), { values: { lowDiskGB: 10, seedRemoveMinutes: 60 }, saved: false });
});

test('settings routes: the owner reads and changes them; bad input is a 400', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const before = await app.api('/api/settings');
  assert.equal(before.status, 200);
  assert.equal(typeof before.data.lowDiskGB, 'number');
  const put = await app.api('/api/settings', { method: 'PUT', body: { lowDiskGB: 42 } });
  assert.equal(put.status, 200);
  assert.equal(put.data.lowDiskGB, 42);
  assert.equal((await app.api('/api/settings', { method: 'PUT', body: { lowDiskGB: 0 } })).status, 400);
});
