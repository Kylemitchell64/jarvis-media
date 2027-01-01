'use strict';

// A performance budget. Fails when the page grows past what was
// agreed, so a slower home screen is a decision rather than an accident.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { startApp, json } = require('./helpers');
const { HOME_ROWS } = require('../src/home');
const budget = require('./perf-budget.json');

const ROOT = path.join(__dirname, '..');
const HOME_SAMPLES = 20;

/** @param {string} name a repo path, or a file inside a package */
const resolveAsset = (name) => (name.startsWith('public/') ? path.join(ROOT, name) : require.resolve(name));

/** @param {string} file */
function sentBytes(file) {
  const body = fs.readFileSync(file);
  return file.endsWith('.woff2') ? body.length : zlib.gzipSync(body, { level: 9 }).length;
}

test('budget: every file the home screen needs stays within its size', () => {
  let total = 0;
  const over = [];
  for (const [name, limit] of Object.entries(budget.assets)) {
    const bytes = sentBytes(resolveAsset(name));
    total += bytes;
    if (bytes > limit) over.push(`${name}: ${bytes} bytes, budget ${limit}`);
  }
  assert.deepEqual(over, [], 'over budget (test/perf-budget.json)');
  assert.ok(total <= budget.assetsTotal, `all assets: ${total} bytes, budget ${budget.assetsTotal}`);
});

test('budget: the page loads only the scripts and styles the budget covers', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const loaded = [...html.matchAll(/<script[^>]+src="([^"?]+)|<link[^>]+rel="stylesheet"[^>]+href="([^"?]+)/g)].map((m) => m[1] || m[2]);
  const covered = new Set(['/theme.js', '/style.css', '/vendor/vue.js', '/nav.js', '/boot.js', '/release.js', '/status.js', '/app.js']);
  assert.deepEqual([...covered].filter((src) => !loaded.includes(src)), [], 'the pattern still finds every script and stylesheet');
  assert.deepEqual(loaded.filter((src) => !covered.has(src)), [], 'a new script or stylesheet needs a line in test/perf-budget.json');
});

test('budget: the home rows cost at most one TMDB call each, and nothing once cached', async (t) => {
  const isTmdb = (/** @type {{ url: URL }} */ call) => call.url.host === 'api.themoviedb.org';
  const app = await startApp({ upstream: (call) => (isTmdb(call) ? json({ results: [{ id: 1, poster_path: '/abcdefgh1.jpg' }] }) : undefined) });
  t.after(app.close);
  await app.api('/api/home');
  // Release dates are asked for behind the answer, for Now in Theaters alone.
  assert.ok(app.calls.filter((call) => isTmdb(call) && !call.url.pathname.endsWith('/release_dates')).length <= HOME_ROWS.length);
  const before = app.calls.length;
  /** @type {number[]} */
  const times = [];
  for (let i = 0; i < HOME_SAMPLES; i++) {
    const started = performance.now();
    await app.api('/api/home');
    times.push(performance.now() - started);
  }
  assert.equal(app.calls.length, before);
  const median = times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
  assert.ok(median <= budget.homeWarmMs, `warm /api/home took ${median.toFixed(1)} ms, budget ${budget.homeWarmMs}`);
});
