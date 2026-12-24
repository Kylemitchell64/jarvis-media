'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSourceHealth, killTree, newer } = require('../src/sourceHealth');

test('versions compare numerically', () => {
  assert.equal(newer('1.10', '1.9'), true);
  assert.equal(newer('1.2', '1.2'), false);
  assert.equal(newer('2.0', '10.1'), false);
});

test('a hung plugin is ended with its workers on Windows and on Linux', () => {
  /** @type {any[]} */
  const done = [];
  const system = { run: (/** @type {any[]} */ ...a) => { done.push(['run', ...a]); }, kill: (/** @type {any[]} */ ...a) => { done.push(['kill', ...a]); } };
  killTree(42, { ...system, platform: 'win32' });
  killTree(42, { ...system, platform: 'linux' });
  assert.deepEqual(done, [['run', 'taskkill', ['/PID', '42', '/T', '/F']], ['kill', -42, 'SIGKILL']]);
  assert.doesNotThrow(() => killTree(42, { platform: 'linux', kill: () => { throw new Error('ESRCH'); } }));
});

test('source check: updates official, switches dead sources off after 2 fails and back on when they work, announces community updates', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourcesFile = path.join(dir, 'sources.json');
  fs.writeFileSync(sourcesFile, JSON.stringify({ community: { community: 'https://example.org/community.py' } }));

  const plugins = [
    { name: 'official', version: '3.10', enabled: true },
    { name: 'deadsite', version: '1.0', enabled: true },
    { name: 'sleepy', version: '2.31', enabled: false },
    { name: 'community', version: '1.2', enabled: true },
  ];
  /** @type {string[]} */
  const calls = [];
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      calls.push(endpoint + (options?.body ? ` ${options.body}` : ''));
      if (endpoint === '/api/v2/search/plugins') return plugins;
      if (endpoint === '/api/v2/search/enablePlugin') {
        const p = new URLSearchParams(options.body);
        const target = plugins.find((x) => x.name === p.get('names'));
        if (target) target.enabled = p.get('enable') === 'true';
      }
      return '';
    },
  };
  let sleepyWorks = false;
  /** @type {string[]} */
  const pushes = [];
  const health = createSourceHealth({
    qbt: /** @type {any} */ (qbt),
    notifier: { send: async (m) => { pushes.push(m); return true; } },
    dataFile: path.join(dir, 'source-health.json'),
    sourcesFile,
    testPlugin: async (name) => (name === 'deadsite' || (name === 'sleepy' && !sleepyWorks)
      ? { ok: false, results: 0, error: 'Connection error: Forbidden', ms: 900 }
      : { ok: true, results: 50, ms: 1200 }),
    fetchText: async () => '#VERSION: 1.3\n',
    sleep: async () => undefined,
  });

  const first = await health.check();
  assert.ok(calls.some((c) => c.startsWith('/api/v2/search/updatePlugins')), 'official plugins updated');
  assert.equal(plugins.find((p) => p.name === 'deadsite')?.enabled, true, 'one failure is not enough');
  assert.deepEqual(first.updates.map((/** @type {any} */ u) => [u.name, u.upstream]), [['community', '1.3']]);
  assert.match(pushes[0], /community 1\.3 is available/);

  sleepyWorks = true;
  const second = await health.check();
  assert.equal(plugins.find((p) => p.name === 'deadsite')?.enabled, false, 'switched off after the second failure');
  assert.equal(plugins.find((p) => p.name === 'sleepy')?.enabled, true, 'switched back on once it works');
  assert.equal(second.working, 3);
  assert.match(pushes[1], /deadsite failed 2 checks in a row/);
  assert.match(pushes[1], /sleepy works again/);
  assert.equal(health.lastReport().working, 3);
});

test('the daily run contacts no torrent site: plugin updates only, nothing tested or switched', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plugins = [{ name: 'official', version: '3.10', enabled: true }];
  let tested = 0;
  const qbt = { call: async (/** @type {string} */ endpoint) => (endpoint === '/api/v2/search/plugins' ? plugins : '') };
  const health = createSourceHealth({
    qbt: /** @type {any} */ (qbt), notifier: { send: async () => true },
    dataFile: path.join(dir, 'h.json'), sourcesFile: path.join(dir, 'none.json'),
    testPlugin: async () => { tested += 1; return { ok: false, results: 0, error: 'x', ms: 1 }; },
    sleep: async () => undefined,
  });
  const report = await health.check({ testSources: false });
  assert.equal(tested, 0);
  assert.equal(report.sourcesTested, false);
  assert.equal(plugins[0].enabled, true);
});
