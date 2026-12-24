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

const BASH = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash';

test('linux setup: a version that does not start makes way for the old one, its Node and its units', { skip: !fs.existsSync(BASH) && 'no bash' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-back-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (/** @type {string} */ file, /** @type {string} */ content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  for (const [folder, content] of [['app', 'new'], ['app.old', 'old'], ['tools/node', 'new'], ['tools/node.old', 'old']]) put(`${folder}/what`, content);
  put('units/jarvis-media.service', 'new');
  put('units/jarvis-media.service.d/added.conf', 'new');
  put('work/units/jarvis-media.service', 'old');
  put('work/units/jarvis-media.service.d/node.conf', 'old');
  const script = fs.readFileSync(path.join(__dirname, '..', 'server-tools', 'linux', 'setup-spare.sh'), 'utf8').replace(/\r/g, '');
  const back = /^back\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(back);
  put('run.sh', `set -Eeuo pipefail\nAPP=app OLD=app.old NEW=app.new TOOLS=tools UNITS=units WORK=work\nsystemctl() { echo "$1"; }\n${back}\nback\nback\n`);
  const said = execFileSync(BASH, ['run.sh'], { cwd: dir, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(said.slice(0, 3), ['stop', 'daemon-reload', 'start']);
  const read = (/** @type {string} */ file) => fs.readFileSync(path.join(dir, file), 'utf8');
  assert.deepEqual(['app/what', 'tools/node/what', 'units/jarvis-media.service', 'units/jarvis-media.service.d/node.conf'].map(read), Array(4).fill('old'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'units', 'jarvis-media.service.d')), ['node.conf']);
});
