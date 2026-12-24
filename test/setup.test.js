'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { startApp } = require('./helpers');
const { loadConfig } = require('../src/config');

const TAILNET = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
const as = (/** @type {string} */ login) => ({ 'x-forwarded-for': '100.64.0.5', 'tailscale-user-login': login });
const owner = as('owner@example.com');

function checkout(/** @type {import('node:test').TestContext} */ t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(dir, 'server-tools', 'linux'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server-tools', 'linux', 'setup-spare.sh'), '#!/bin/bash\necho hi\n');
  fs.writeFileSync(path.join(dir, 'app.txt'), 'one\ntwo\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'x');
  // Never committed, so never sent.
  fs.writeFileSync(path.join(dir, 'jarvis-config.json'), '{"deletePin":"top-secret"}');
  return { dir, commit: git('rev-parse', 'HEAD') };
}

test('setup: the owner can fetch committed code, and nothing else goes along', async (t) => {
  const { dir, commit } = checkout(t);
  const app = await startApp({ rootDir: dir, env: TAILNET });
  t.after(() => app.close({ keepFiles: true }));
  const res = await fetch(`${app.base}/api/setup/jarvis.tar.gz`, { headers: owner });
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  const tar = zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString('latin1');
  assert.ok(tar.includes('one\ntwo\n'), 'Linux line endings, also from a Windows checkout');
  assert.ok(tar.includes('COMMIT') && tar.includes(commit));
  assert.ok(!tar.includes('jarvis-config') && !tar.includes('top-secret'));
  assert.equal((await app.api('/api/setup/linux.sh', { headers: owner })).data, '#!/bin/bash\necho hi\n');
  for (const p of ['/api/setup/jarvis.tar.gz', '/api/setup/linux.sh']) {
    assert.equal((await app.api(p, { headers: as('kid@example.com') })).status, 403, p);
  }
});

test('setup: a copy without git says so', async (t) => {
  const app = await startApp({ env: TAILNET });
  t.after(() => app.close());
  for (const p of ['/api/setup/jarvis.tar.gz', '/api/setup/linux.sh']) {
    const res = await app.api(p, { headers: owner });
    assert.equal(res.status, 409, p);
    assert.match(res.data.error, /not installed with git/);
  }
});

test('config: media folders for a computer without Plex', () => {
  const movies = path.resolve('/srv/media/Movies');
  const load = (/** @type {unknown} */ media) => loadConfig({ TMDB_API_KEY: 'x', DELETE_PIN: '4321', MEDIA_FOLDERS: JSON.stringify(media) }, { rootDir: os.tmpdir() });
  assert.deepEqual(load({ movies: [movies], tv: [] }).mediaFolders, [{ type: 'movie', paths: [movies] }]);
  assert.deepEqual(load({ movies: [], tv: [] }).mediaFolders, []);
  assert.throws(() => load({ movies: ['Movies'] }), /full path/);
  assert.throws(() => load({ movies: 5 }), /media/);
});
