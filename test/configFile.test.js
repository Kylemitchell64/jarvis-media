'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readConfigFile, updateConfigFile } = require('../src/configFile');
const { loadStackConfig } = require('../src/stack');
const { replaceFile, saveFile } = require('../src/replaceFile');

test('config file: maps every setting, expands %VARS%, carries the stack; absent means null', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readConfigFile(dir), null);

  process.env.JARVIS_TEST_DRIVE = 'E:\\';
  fs.writeFileSync(path.join(dir, 'jarvis-config.json'), '\uFEFF' + JSON.stringify({
    tmdbApiKey: 'abc123', deletePin: '9876', ntfyTopic: '', port: 8091,
    downloads: { seedRemoveMinutes: 0, searchSourcesFolder: '%JARVIS_TEST_DRIVE%sources' },
    qbittorrent: { host: 'localhost', port: 8081 },
    plex: { host: '127.0.0.1', port: 32400, token: '' },
    disk: { mediaDrive: '%JARVIS_TEST_DRIVE%', lowDiskGB: 25 },
    allowedHosts: ['media-pc', 'media-pc.lan'],
    stack: { services: [{ preset: 'transmission' }, { preset: 'jellyfin' }] },
  }));
  const read = readConfigFile(dir);
  assert.deepEqual(read?.env, {
    TMDB_API_KEY: 'abc123', DELETE_PIN: '9876', PORT: '8091',
    QBT_HOST: 'localhost', QBT_PORT: '8081', PLEX_HOST: '127.0.0.1', PLEX_PORT: '32400',
    MEDIA_DRIVE: 'E:\\', LOW_DISK_GB: '25', SEED_REMOVE_MINUTES: '0', SEARCH_SOURCES_DIR: 'E:\\sources', ALLOWED_HOSTS: 'media-pc,media-pc.lan',
  });
  const stack = loadStackConfig(dir);
  assert.equal(stack.source, 'jarvis-config.json');
  assert.deepEqual(stack.services.map((s) => s.name), ['Transmission', 'Jellyfin']);

  fs.writeFileSync(path.join(dir, 'jarvis-config.json'), '{ not json');
  assert.match(String(readConfigFile(dir)?.error), /not valid JSON/);
});

test('config file: a write that fails leaves whole files, and a damaged backup copy stops nothing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'jarvis-config.json');
  const backup = path.join(dir, 'backup', 'jarvis-config.json');
  const before = JSON.stringify({ backupFolder: path.dirname(backup), long: 'x'.repeat(500) }, null, 2);
  fs.mkdirSync(path.dirname(backup));
  for (const f of [file, backup]) fs.writeFileSync(f, before);
  const read = (/** @type {string} */ f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const grow = (/** @type {any} */ cfg) => { cfg.first = 'y'.repeat(900); };

  // The drive is full: only what replaces old text fits, for each file in turn.
  const real = fs.writeSync;
  for (const failing of [1, 2]) {
    let calls = 0;
    t.mock.method(fs, 'writeSync', (/** @type {any[]} */ ...args) => {
      const [fd, bytes, offset, length, position] = args;
      if (bytes.length <= before.length + 900) return /** @type {any} */ (real)(...args);
      if (++calls !== failing) return /** @type {any} */ (real)(fd, bytes, offset, length, position);
      /** @type {any} */ (real)(fd, bytes, 0, before.length, 0);
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    });
    if (failing === 1) updateConfigFile(file, grow);
    else assert.throws(() => updateConfigFile(file, grow), /no space/);
    t.mock.restoreAll();
    assert.equal(read(failing === 1 ? backup : file).first, undefined, 'the old text is back');
    for (const f of [file, backup]) assert.ok(read(f).backupFolder);
    for (const f of [file, backup]) fs.writeFileSync(f, before);
  }

  fs.writeFileSync(backup, '{ "half');
  assert.equal(updateConfigFile(file, (cfg) => { delete cfg.long; }), true);
  for (const f of [file, backup]) assert.deepEqual(Object.keys(read(f)), ['backupFolder'], 'mended, and no old text left at the end');
});

test('saving: a file that is open elsewhere for a moment is replaced after all, and a failure leaves nothing behind', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const busy = () => Object.assign(new Error('in use'), { code: 'EPERM' });
  for (const [holder, save] of /** @type {Array<[any, (file: string, text: string) => unknown]>} */ ([[fs, replaceFile], [fs.promises, saveFile]])) {
    const name = holder === fs ? 'renameSync' : 'rename';
    fs.writeFileSync(file, 'old');
    t.mock.method(holder, name, () => { throw busy(); });
    await assert.rejects(async () => save(file, 'new'), /in use/);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(file, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);

    const rename = holder[name].bind(holder);
    let tries = 0;
    t.mock.method(holder, name, (/** @type {string} */ a, /** @type {string} */ b) => { if (++tries < 3) throw busy(); return rename(a, b); });
    await save(file, 'new');
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  }
  await Promise.all(['a', 'b', 'c'].map((text) => saveFile(file, text)));
  assert.equal(fs.readFileSync(file, 'utf8'), 'c', 'in the order they were asked for');
});
