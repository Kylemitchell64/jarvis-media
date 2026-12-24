'use strict';

/**
 * Trial mode (JARVIS_TRIAL=1): a copy started beside the live site to check
 * that a new commit runs (scripts/trial.ps1). These tests prove it changes
 * nothing: no background job is scheduled, no program is launched, nothing is
 * sent to another service, and every change is refused.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { startBackgroundJobs } = require('../src/background');
const { silentLogger } = require('../src/logger');
const { startApp } = require('./helpers');

/** @param {string} dataDir */
const trialEnv = (dataDir) => ({ JARVIS_TRIAL: '1', JARVIS_TRIAL_DATA: dataDir });

const SRC_DIR = path.join(__dirname, '..', 'src') + path.sep;

/**
 * Run `fn` and count the setTimeout and setInterval calls the app makes (made
 * from a file in src/). The test's own HTTP client schedules timers too; those
 * are not the app's and are not counted.
 * @template T
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<{ scheduled: number, value: T }>}
 */
async function countTimers(fn) {
  const { setTimeout: realTimeout, setInterval: realInterval } = globalThis;
  let scheduled = 0;
  const fromApp = () => new Error().stack?.includes(SRC_DIR) ?? false;
  globalThis.setTimeout = /** @type {typeof setTimeout} */ ((...args) => {
    if (fromApp()) scheduled++;
    return realTimeout(...args);
  });
  globalThis.setInterval = /** @type {typeof setInterval} */ ((...args) => {
    if (fromApp()) scheduled++;
    return realInterval(...args);
  });
  try {
    const value = await fn();
    return { scheduled, value };
  } finally {
    globalThis.setTimeout = realTimeout;
    globalThis.setInterval = realInterval;
  }
}

test('trial: config needs an absolute data folder and listens on this PC only', () => {
  const rootDir = os.tmpdir();
  assert.throws(() => loadConfig({ JARVIS_TRIAL: '1' }, { rootDir }), /JARVIS_TRIAL_DATA/);
  assert.throws(() => loadConfig({ JARVIS_TRIAL: '1', JARVIS_TRIAL_DATA: 'relative/data' }, { rootDir }), /JARVIS_TRIAL_DATA/);

  const dataDir = path.join(os.tmpdir(), 'jarvis-trial-data-config');
  const config = loadConfig({ JARVIS_TRIAL: '1', JARVIS_TRIAL_DATA: dataDir, ACCESS_MODE: 'lan' }, { rootDir });
  assert.equal(config.trial, true);
  assert.equal(config.dataDir, dataDir, 'data goes to the temporary folder, not rootDir/data');
  assert.equal(config.logFile, path.join(dataDir, 'jarvis.log'));
  assert.equal(config.listenHost, '127.0.0.1', 'a trial copy is never reachable from the LAN');

  const live = loadConfig({}, { rootDir });
  assert.equal(live.trial, false);
  assert.equal(live.dataDir, path.join(rootDir, 'data'));
  assert.equal(live.listenHost, '');
});

test('trial: no background job, program or upstream call; every change is refused', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-trial-root-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-trial-data-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(rootDir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'public', 'index.html'), '<!doctype html><title>trial</title>');
  // On a live copy, a page load would launch this program (stack.touch).
  fs.writeFileSync(path.join(rootDir, 'stack.json'), JSON.stringify({
    services: [{ name: 'Fake program', role: 'other', exe: process.execPath, process: 'fake-program.exe' }],
  }));

  const launched = [];
  const listed = [];
  const stackOptions = {
    launch: async (/** @type {{ name: string }} */ s) => { launched.push(s.name); },
    listProcesses: async () => { listed.push(true); return []; },
  };

  const created = await countTimers(() => startApp({ rootDir, env: trialEnv(dataDir), stackOptions }));
  const app = created.value;
  t.after(app.close);
  const { services, config } = app;

  assert.equal(services.stack.services.length, 0, 'a trial copy manages no programs at all');

  const requests = await countTimers(async () => {
    startBackgroundJobs({ config, services, crashFile: path.join(dataDir, 'crashes.jsonl'), logger: silentLogger });

    const health = await app.api('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.features.notifications, false, 'a trial copy shows no notifications');

    assert.equal((await app.api('/api/stack')).status, 200);

    // Every change is refused before any route runs; none reaches Plex, qBittorrent or TMDB.
    const changes = [
      ['POST', '/api/plex/scan'],
      ['POST', '/api/sources/check'],
      ['POST', '/api/library/add', { link: 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000' }],
      ['PUT', '/api/settings', { lowDiskGB: 5 }],
      ['PUT', '/api/settings/seeding', { stopSeedingWhenDone: true }],
      ['POST', '/api/plex/delete', { key: '10', title: 'Heat' }],
    ];
    for (const [method, route, body] of changes) {
      const res = await app.api(route, { method, body });
      assert.equal(res.status, 405, `${method} ${route} is refused`);
      assert.match(String(res.data?.error), /trial copy/);
    }
    return health;
  });

  assert.equal(requests.scheduled, 0, 'no timer is scheduled: no background job starts');
  assert.equal(created.scheduled, 0, 'creating the app schedules no timer either');
  assert.deepEqual(launched, [], 'no stack program is launched');
  assert.deepEqual(listed, [], 'no stack program is even looked up');
  assert.deepEqual(app.calls, [], 'nothing is sent to Plex, qBittorrent, TMDB or Jellyfin');
  assert.deepEqual(fs.readdirSync(dataDir), [], 'nothing is written to the data folder');
});

test('trial: the same app outside trial mode does schedule timers, so the counter above is not blind', async (t) => {
  const created = await countTimers(() => startApp());
  t.after(created.value.close);
  assert.ok(created.scheduled > 0, 'the search sweep timer is scheduled on a live copy');
});
