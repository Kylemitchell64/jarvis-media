'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStack, loadStackConfig } = require('../src/stack');

/** @param {Record<string, unknown>} files */
function tempRoot(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-stack-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

test('stack config: presets, overrides, custom entries, and stack.json beating the example', (t) => {
  const dir = tempRoot({
    'stack.example.json': { services: [{ preset: 'qbittorrent' }] },
    'stack.json': {
      services: [
        { preset: 'plex', exe: 'D:\\Plex\\Plex Media Server.exe' },
        { preset: 'Jellyfin' },
        { name: 'Sonarr', exe: 'C:\\Sonarr\\Sonarr.exe', process: 'Sonarr', role: 'weird' },
      ],
    },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { services, source } = loadStackConfig(dir);
  assert.equal(source, 'stack.json');
  assert.deepEqual(services.map((s) => [s.name, s.role, s.process]), [
    ['Plex Media Server', 'media', 'Plex Media Server.exe'],
    ['Jellyfin', 'media', 'jellyfin.exe'],
    ['Sonarr', 'other', 'Sonarr.exe'],
  ]);
  assert.equal(services[0].exe, 'D:\\Plex\\Plex Media Server.exe');
  assert.equal(services[0].graceSec, 90);
  assert.equal(services[2].graceSec, 60);

  fs.rmSync(path.join(dir, 'stack.json'));
  assert.equal(loadStackConfig(dir).source, 'stack.example.json');
  assert.equal(loadStackConfig(dir).services[0].name, 'qBittorrent');
});

test('stack config: a bad file manages nothing and says why', (t) => {
  const dir = tempRoot({ 'stack.json': { services: [{ preset: 'utorrent' }] } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stack = createStack({ rootDir: dir, listProcesses: async () => [], launch: async () => undefined });
  assert.equal(stack.services.length, 0);
  assert.match(String(stack.error), /unknown preset "utorrent"/);
  const empty = tempRoot({});
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.equal(createStack({ rootDir: empty }).source, null);
});

test('stack: starts what is down, waits out the grace period, skips during updates and missing installs', async (t) => {
  const dir = tempRoot({
    'stack.json': {
      services: [
        { preset: 'qbittorrent', exe: 'C:\\qbt.exe' },
        { preset: 'plex', exe: 'C:\\plex.exe' },
        { name: 'Ghost', exe: 'C:\\nope.exe', process: 'ghost.exe' },
      ],
    },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 1_000_000;
  let running = ['explorer.exe', 'Plex Media Server.exe'];
  /** @type {string[]} */
  const launched = [];
  const stack = createStack({
    rootDir: dir,
    now: () => clock,
    listProcesses: async () => running,
    launch: async (s) => { launched.push(s.name); },
    exists: (file) => file !== 'C:\\nope.exe',
  });

  const states = async (/** @type {string} */ why) => (await stack.ensure(why)).map((s) => `${s.name}=${s.state}`);
  assert.deepEqual(await states('first'), ['qBittorrent=starting', 'Plex Media Server=running', 'Ghost=not installed']);
  assert.deepEqual(launched, ['qBittorrent']);

  clock += 30_000; // still inside qBittorrent's 60 s grace: no second launch
  assert.deepEqual((await states('again'))[0], 'qBittorrent=starting');
  assert.deepEqual(launched, ['qBittorrent']);

  clock += 31_000; // grace over and still not running: try again
  await stack.ensure('later');
  assert.deepEqual(launched, ['qBittorrent', 'qBittorrent']);

  // Plex stopped by its own updater: leave it alone while the installer runs.
  running = ['qbittorrent.exe', 'msiexec.exe'];
  clock += 120_000;
  assert.deepEqual(await states('update'), ['qBittorrent=running', 'Plex Media Server=updating', 'Ghost=not installed']);
  assert.deepEqual(launched, ['qBittorrent', 'qBittorrent']);

  running = ['qbittorrent.exe'];
  assert.deepEqual((await states('after update'))[1], 'Plex Media Server=starting');
  assert.deepEqual(launched, ['qBittorrent', 'qBittorrent', 'Plex Media Server']);

  // status() never launches.
  running = [];
  clock += 600_000;
  assert.deepEqual((await stack.status()).map((s) => s.state), ['failed', 'failed', 'not installed']);
  assert.equal(launched.length, 3);
});

test('stack: a launch error is reported, and page loads check at most once a minute', async (t) => {
  const dir = tempRoot({ 'stack.json': { services: [{ preset: 'qbittorrent', exe: 'C:\\qbt.exe' }] } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 5_000_000;
  let checks = 0;
  const stack = createStack({
    rootDir: dir,
    now: () => clock,
    listProcesses: async () => { checks += 1; return []; },
    launch: async () => { throw new Error('Access is denied'); },
    exists: () => true,
  });
  assert.deepEqual((await stack.ensure('test')).map((s) => s.state), ['failed']);
  assert.equal(checks, 1);

  stack.touch(); // within a minute of the last check: ignored
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 1);
  clock += 61_000;
  stack.touch();
  stack.touch(); // the first one is still running or just ran: not doubled
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 2);
});

test('stack: looking at the state does not keep the site from starting what is down', async (t) => {
  const dir = tempRoot({ 'stack.json': { services: [{ preset: 'qbittorrent', exe: 'C:\\qbt.exe' }] } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let launches = 0;
  const stack = createStack({ rootDir: dir, now: () => 5_000_000, listProcesses: async () => [], launch: async () => { launches += 1; }, exists: () => true });
  await stack.status(); // the alerts do this every minute
  stack.touch();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(launches, 1);

  const other = createStack({ rootDir: dir, now: () => 5_000_000, listProcesses: async () => [], launch: async () => { launches += 1; }, exists: () => true });
  const looking = other.status();
  assert.deepEqual((await other.ensure('timer')).map((s) => s.state), ['starting'], 'also while a look is under way');
  assert.deepEqual((await looking).map((s) => s.state), ['failed']);
  assert.equal(launches, 2);
});
