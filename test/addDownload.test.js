'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json, text } = require('./helpers');
const { lostItsFiles } = require('../src/routes/downloads');
const { torrentFileHash } = require('../src/torrentFile');

const GB = 1024 ** 3;
const hashOf = (/** @type {string} */ c) => c.repeat(40);

/**
 * Jarvis with a qBittorrent that lists `list`. `onAdd` decides what an add puts there.
 * @param {import('node:test').TestContext} t
 * @param {{ results: any[], onAdd: (list: any[], fields: URLSearchParams) => void, refuse?: (endpoint: string) => boolean }} options
 */
async function setup(t, { results, onAdd, refuse }) {
  /** @type {any[]} */
  const list = [];
  /** @type {string[]} */
  const posts = [];
  const app = await startApp({
    sleep: async () => undefined,
    upstream: (call) => {
      const { pathname, searchParams } = call.url;
      if (!pathname.startsWith('/api/v2/')) return undefined;
      if (pathname === '/api/v2/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (pathname === '/api/v2/search/results') return json({ results });
      if (pathname === '/api/v2/torrents/info') {
        const tag = searchParams.get('tag');
        return json(list.filter((x) => !tag || String(x.tags).split(',').includes(tag)));
      }
      if (call.method === 'POST') posts.push(`${pathname.split('/').pop()} ${call.body}`);
      if (refuse?.(pathname)) return text('', 500);
      if (pathname === '/api/v2/torrents/add') onAdd(list, new URLSearchParams(call.body));
      return text('Ok.');
    },
  });
  t.after(app.close);
  await app.api('/api/library/search/1/processed');
  const add = (/** @type {string} */ url, extra = {}) => app.api('/api/library/add', { method: 'POST', body: { url, title: 'Film', tmdbId: 7, mediaType: 'movie', ...extra } });
  return { app, list, posts, add };
}

const release = (/** @type {string} */ fileUrl, fileName = 'Film 2026 1080p WEB-DL') => ({ fileName, fileSize: 5 * GB, nbSeeders: 50, fileUrl });

test('add: a slow link is not taken for the next one, and is paused when that was the same release', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const [slow, quick] = ['https://one.example/slow.torrent', 'https://two.example/quick.torrent'];
  let slowTags = '';
  const { list, posts, add } = await setup(t, {
    results: [release(slow), release(quick, 'Film 2026 1080p WEB-DL x265')],
    onAdd: (all, fields) => {
      const tags = String(fields.get('tags'));
      if (fields.get('urls') === slow) { slowTags = tags; return; }
      all.push({ hash: hashOf('a'), tags: slowTags, progress: 0 }); // the slow one arrives first
      all.push({ hash: hashOf('b'), tags, progress: 0 });
    },
  });
  assert.equal((await add(slow, { releaseName: 'Film 2026' })).status, 422);
  assert.equal((await add(quick, { releaseName: 'Film.2026' })).data.hash, hashOf('b'));
  t.mock.timers.tick(5000);
  for (let i = 0; i < 200 && !posts.some((p) => p.startsWith('stop')); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(posts.filter((p) => /^(stop|delete) /.test(p)), [`stop hashes=${hashOf('a')}`], 'paused, never removed');
  assert.equal(list.length, 2);
});

/**
 * Adds a link that arrives only after a second one was added, and returns what
 * qBittorrent was told about the first.
 * @param {import('node:test').TestContext} t @param {string} slowName @param {string} quickName @param {number} [refusals] how often the pause fails
 */
async function lateAfter(t, slowName, quickName, refusals = 0) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const [slow, quick] = ['https://one.example/slow.torrent', 'https://two.example/quick.torrent'];
  let slowTags = '';
  let left = refusals;
  const { posts, add } = await setup(t, {
    results: [release(slow, slowName), { ...release(quick, quickName), fileSize: 3 * GB }],
    refuse: (endpoint) => endpoint === '/api/v2/torrents/stop' && left-- > 0,
    onAdd: (all, fields) => {
      if (fields.get('urls') === slow) { slowTags = String(fields.get('tags')); return; }
      all.push({ hash: hashOf('a'), tags: slowTags, progress: 0 }, { hash: hashOf('b'), tags: fields.get('tags'), progress: 0 });
    },
  });
  const tv = { mediaType: 'tv', title: 'Show' };
  assert.equal((await add(slow, { ...tv, releaseName: slowName })).status, 422);
  assert.equal((await add(quick, { ...tv, releaseName: quickName })).status, 200);
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(5000);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return posts.filter((p) => p.startsWith('stop'));
}

const PAUSED = `stop hashes=${hashOf('a')}`;
test('add: a slow link is the same release under another site\'s tag', async (t) => {
  assert.deepEqual(await lateAfter(t, 'Show.S01.1080p-GRP [one]', 'Show S01 1080p GRP [Two Site]'), [PAUSED]);
});
test('add: a slow package of all seasons is paused when a season was added since', async (t) => {
  assert.deepEqual(await lateAfter(t, 'Show S01-S03 1080p', 'Show S02 1080p'), [PAUSED]);
});
test('add: a slow package is left running when the season added since is not in it', async (t) => {
  assert.deepEqual(await lateAfter(t, 'Show S01-S03 1080p', 'Show S04 1080p'), []);
});
test('add: a slow link of another season is left running', async (t) => {
  assert.deepEqual(await lateAfter(t, 'Show S01 1080p', 'Show S02 1080p'), []);
});
test('add: a pause that qBittorrent refuses is tried again', async (t) => {
  assert.deepEqual(await lateAfter(t, 'Show S01 1080p', 'Show.S01.1080p', 1), [PAUSED, PAUSED]);
});

test('add: paused downloads and audio checks do not count as still to come', async (t) => {
  const link = `magnet:?xt=urn:btih:${hashOf('c')}`;
  const { list, add } = await setup(t, { results: [release(link)], onAdd: (all) => { all.push({ hash: hashOf('c'), tags: 'jarvis', progress: 0 }); } });
  const big = { progress: 0, size: 50 * GB, amount_left: 50 * GB };
  list.push({ hash: hashOf('d'), tags: '', state: 'downloading', ...big });
  assert.equal((await add(link)).status, 507);
  list.splice(0, 1, { hash: hashOf('d'), tags: '', state: 'stoppedDL', ...big }, { hash: hashOf('e'), tags: 'jarvis-audio-check', state: 'downloading', ...big });
  const again = await add(link);
  assert.equal(again.status, 200, again.data.error);
});

test('add: a finished download that is checked again does not count as still to come', async (t) => {
  const link = `magnet:?xt=urn:btih:${hashOf('c')}`;
  const { list, add } = await setup(t, { results: [release(link)], onAdd: (all) => { all.push({ hash: hashOf('c'), tags: 'jarvis', progress: 0 }); } });
  const big = { hash: hashOf('d'), tags: '', progress: 0.1, size: 50 * GB, amount_left: 45 * GB };
  list.push({ ...big, state: 'checkingDL' });
  assert.equal((await add(link)).status, 507, 'one that was not finished still needs its space');
  list[0] = { ...big, state: 'checkingUP' };
  const again = await add(link);
  assert.equal(again.status, 200, again.data.error);
});

test('a finished download lost its files only when its drive is there and all of them are gone', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-lost-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tv = path.join(root, 'TV');
  const season = path.join(tv, 'Show', 'Season 01');
  fs.mkdirSync(season, { recursive: true });
  fs.mkdirSync(path.join(tv, 'Another show'));
  const files = async () => [{ name: 'a.mkv', priority: 1 }, { name: 'b.mkv', priority: 1 }, { name: 'skipped.mkv', priority: 0 }];
  const pack = { progress: 1, save_path: season, content_path: season };
  assert.equal(await lostItsFiles(pack, files, tv), true, 'the folder is there, the episodes are not');
  fs.writeFileSync(path.join(season, 'b.mkv'), 'x');
  assert.equal(await lostItsFiles(pack, files, tv), false, 'one is left');
  fs.rmSync(path.join(tv, 'Show'), { recursive: true });
  assert.equal(await lostItsFiles(pack, files, tv), true, 'the whole show was deleted');
  assert.equal(await lostItsFiles(pack, async () => { throw new Error('down'); }, tv), false, 'not known');
  const film = path.join(root, 'Films', 'Film');
  fs.mkdirSync(film, { recursive: true });
  fs.writeFileSync(path.join(film, 'Film.nfo'), 'x');
  const ownFolder = async () => [{ name: 'Film/Film.mkv', priority: 1 }, { name: 'Film/Film.nfo', priority: 1 }];
  const withText = { progress: 1, save_path: path.join(root, 'Films'), content_path: film };
  assert.equal(await lostItsFiles(withText, ownFolder, tv), true, 'only the text file is left');
  fs.writeFileSync(path.join(film, 'Film.mkv'), 'x');
  assert.equal(await lostItsFiles(withText, ownFolder, tv), false);
  if (process.platform !== 'win32') {
    const mount = path.join(root, 'mount');
    fs.mkdirSync(mount);
    assert.equal(await lostItsFiles({ progress: 1, save_path: mount, content_path: path.join(mount, 'a.mkv') }, files, tv), false, 'an empty mount point is a drive that is not there');
  }
  const away = path.join(root, 'unplugged');
  assert.equal(await lostItsFiles({ progress: 1, save_path: away, content_path: path.join(away, 'Film.mkv') }, files, tv), false, 'its drive is not there');
});

test('the info-hash of a .torrent file, and nothing for what is not one', () => {
  const buffer = (/** @type {string} */ s) => /** @type {ArrayBuffer} */ (new Uint8Array(Buffer.from(s)).buffer);
  assert.equal(torrentFileHash(buffer('d8:announce3:url4:infod4:name5:Moviee')), '25befcfa83e88cad37bf073e220fbfca5fd0d26e');
  for (const bad of ['', 'd', 'd4:infod4:na', '<html>', 'd4:infod12:meta versioni2eee', `d1:a${'l'.repeat(500)}`]) assert.equal(torrentFileHash(buffer(bad)), undefined, bad);
});
