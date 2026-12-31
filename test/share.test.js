'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { startApp, json } = require('./helpers');
const { createShare } = require('../src/share');
const { shareRoutes } = require('../src/routes/share');

const LAPTOP = '100.64.0.1';
const TAILNET = {
  ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*',
  OTHER_COMPUTERS: JSON.stringify([{ name: 'Laptop', url: 'https://laptop.example.ts.net' }]),
};
const via = (/** @type {string} */ ip, login = 'owner@example.com') => ({ 'x-forwarded-for': ip, 'tailscale-user-login': login });
const MOVIE = "Tom & Jerry's 100% #1? (1992)";

/** A Movies folder with things that may and may not be seen. */
function media(/** @type {import('node:test').TestContext} */ t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-share-'));
  const movies = path.join(dir, 'Movies');
  // A question mark is not allowed in a Windows file name.
  const title = process.platform === 'win32' ? MOVIE.replace('?', '') : MOVIE;
  fs.mkdirSync(path.join(movies, title), { recursive: true });
  fs.mkdirSync(path.join(movies, '.hidden'));
  fs.writeFileSync(path.join(movies, title, 'film.mkv'), '0123456789');
  fs.writeFileSync(path.join(movies, title, 'film.en.srt'), 'hi');
  for (const name of ['notes.txt', 'setup.exe', 'part.mkv.!qB', '.secret.mkv']) fs.writeFileSync(path.join(movies, title, name), 'x');
  fs.writeFileSync(path.join(dir, 'outside.mkv'), 'private');
  fs.mkdirSync(path.join(dir, 'Movies2'));
  fs.writeFileSync(path.join(dir, 'Movies2', 'next-door.mkv'), 'private');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, movies, title };
}

async function sharing(/** @type {import('node:test').TestContext} */ t) {
  const files = media(t);
  const plex = { up: true };
  const app = await startApp({
    env: TAILNET,
    lookup: async () => [LAPTOP],
    upstream: ({ url }) => (plex.up && url.pathname === '/library/sections'
      ? json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', Location: [{ path: files.movies }, { path: '/mnt/jarvis/other/movies' }] }] } }) : undefined),
  });
  t.after(() => app.close());
  /** fetch() tidies ".." out of an address before sending it, so these go out raw. */
  const raw = (/** @type {string} */ p, /** @type {{ method?: string, headers?: Record<string, string> }} */ { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request(app.base, { path: p, method, headers: { ...via(LAPTOP), ...headers } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const list = (/** @type {string} */ p, depth = '1') => raw(p, { method: 'PROPFIND', headers: { depth } });
  return { app, plex, raw, list, ...files };
}

test('share: another computer lists the library and reads a part of a file', async (t) => {
  const { raw, list, title } = await sharing(t);
  const root = await list('/api/share/');
  assert.equal(root.status, 207);
  assert.deepEqual([...root.body.matchAll(/<D:href>([^<]*)/g)].map((m) => m[1]), ['/api/share/', '/api/share/movies/'], 'a mounted folder is not shared again');

  const folder = (await list('/api/share/movies')).body;
  assert.ok(!folder.includes('.hidden'));
  const href = [...folder.matchAll(/<D:href>([^<]*)/g)][1][1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  assert.equal(decodeURIComponent(href), `/api/share/movies/${title}/`);

  const files = (await list(href)).body;
  assert.deepEqual([...files.matchAll(/<D:displayname>([^<]*)/g)].map((m) => m[1]).slice(1).sort(), ['film.en.srt', 'film.mkv']);
  assert.match(files, /<D:getcontentlength>10</);

  const whole = await raw(`${href}film.mkv`);
  assert.deepEqual([whole.status, whole.body], [200, '0123456789']);
  const part = await raw(`${href}film.mkv`, { headers: { range: 'bytes=3-5' } });
  assert.deepEqual([part.status, part.body, part.headers['content-range']], [206, '345', 'bytes 3-5/10']);
  assert.equal((await raw(`${href}film.mkv`, { method: 'HEAD' })).headers['content-length'], '10');
  assert.equal((await list(`${href}film.mkv`, '0')).status, 207);
});

test('share: a file being read by another computer counts as somebody watching', async (t) => {
  const files = media(t);
  const app = await startApp({
    env: { ...TAILNET, MEDIA_FOLDERS: JSON.stringify({ movies: [files.movies] }) },
    lookup: async () => [LAPTOP],
    upstream: ({ url }) => (url.pathname === '/status/sessions' ? json({ MediaContainer: {} }) : undefined),
  });
  t.after(() => app.close());
  const watching = async () => (await app.api('/api/restart', { headers: via('100.64.0.9') })).data.watching;
  assert.equal(await watching(), false);
  await app.api(`/api/share/movies/${encodeURIComponent(files.title)}/film.mkv`, { headers: via(LAPTOP) });
  assert.equal(await watching(), true);
});

test('share: nothing outside the library, and nothing but video and subtitles', async (t) => {
  const { raw, list, title, movies, dir } = await sharing(t);
  const folder = `/api/share/movies/${encodeURIComponent(title)}`;
  // A junction on Windows needs no administrator.
  fs.symlinkSync(path.join(dir, 'Movies2'), path.join(movies, 'link'), 'junction');
  for (const p of [
    '/api/share/movies/../../outside.mkv', '/api/share/movies/..%2f..%2foutside.mkv', '/api/share/movies/%2e%2e/outside.mkv',
    '/api/share/movies/..%5coutside.mkv', '/api/share/movies/%2e%2e/Movies2/next-door.mkv', '/api/share/movies/link/next-door.mkv',
    `/api/share/movies/${encodeURIComponent(path.join(dir, 'outside.mkv'))}`,
    `${folder}/film.mkv::$DATA`, `${folder}/film.mkv.`, `${folder}/film.mkv%00.mkv`, `${folder}/notes.txt`, `${folder}/setup.exe`,
    `${folder}/part.mkv.!qB`, `${folder}/.secret.mkv`, `${folder}//film.mkv`, folder, '/api/share/nope/x.mkv', '/api/share/', '/api/share/__proto__/x.mkv',
  ]) {
    const res = await raw(p);
    assert.ok([400, 404].includes(res.status), `${p}: ${res.status}`);
    assert.ok(!/private|0123/.test(res.body), p);
  }
  assert.ok(!(await list('/api/share/movies')).body.includes('link'));
  assert.equal((await list('/api/share/movies/link')).status, 404);
});

test('share: only a paired computer, and only for reading', async (t) => {
  const { app, raw, list, title } = await sharing(t);
  const file = `/api/share/movies/${encodeURIComponent(title)}/film.mkv`;
  assert.equal((await raw(file, { headers: via('100.64.0.9') })).status, 403, 'another machine of the owner');
  assert.equal((await raw(file, { headers: via(LAPTOP, 'kid@example.com') })).status, 403, 'a member');
  assert.equal((await raw(file, { headers: { 'sec-fetch-site': 'same-origin' } })).status, 403, 'a browser');
  assert.equal((await app.api(file)).status, 403, 'a program on this computer');
  for (const method of ['PUT', 'DELETE', 'MKCOL', 'MOVE', 'PROPPATCH', 'POST']) assert.ok([403, 405].includes((await raw(file, { method, headers: { 'x-requested-with': 'x' } })).status), method);
  assert.equal((await list('/api/share/', 'infinity')).status, 403);
  assert.equal((await raw(file)).body, '0123456789', 'still there');
});

test('share: a computer without Plex shares the folders in its config', async (t) => {
  const { movies } = media(t);
  const app = await startApp({ env: { ...TAILNET, MEDIA_FOLDERS: JSON.stringify({ movies: [movies] }) }, lookup: async () => [LAPTOP] });
  t.after(() => app.close());
  const res = await app.api('/api/share/movies', { method: 'PROPFIND', headers: { ...via(LAPTOP), depth: '1' } });
  assert.equal(res.status, 207);
  assert.match(res.data, /Jerry/);
});

test('share: the folders are remembered while Plex is down, and a missing drive is not an empty folder', async (t) => {
  const { movies } = media(t);
  let time = 0;
  let up = true;
  const share = createShare({ now: () => time, sections: async () => { if (!up) throw new Error('down'); return [{ type: 'movie', paths: [movies] }]; } });
  assert.equal((await share.list(['movies'])).length, 1);
  up = false;
  time = 1e6;
  assert.equal((await share.list(['movies'])).length, 1);
  fs.renameSync(movies, `${movies}-gone`);
  await assert.rejects(share.list(['movies']), { status: 503 });
  await assert.rejects(share.list([]), 'the list as a whole fails too, so nobody takes it for empty');
});

test('share: a reader that goes away before its file is found does not count as reading', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-share-'));
  fs.writeFileSync(path.join(dir, 'film.mkv'), 'video');
  let clock = 0;
  let find = () => {};
  const found = new Promise((resolve) => { find = () => resolve(undefined); });
  const share = createShare({ sections: async () => { await found; return [{ type: 'movie', paths: [dir] }]; }, now: () => clock });
  const app = express();
  /** @type {Promise<void>[]} */
  const closed = [];
  let arrived = () => {};
  const asked = new Promise((resolve) => { arrived = () => resolve(undefined); });
  app.use((_req, res, next) => {
    closed.push(new Promise((resolve) => { res.once('close', resolve); }));
    arrived();
    next();
  });
  app.use('/api', shareRoutes({ share, computers: /** @type {any} */ ({ isFromComputer: async () => true }) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/api/share/movies/film.mkv`;

  const stop = new AbortController();
  const gone = assert.rejects(fetch(url, { signal: stop.signal }));
  await asked;
  stop.abort();
  await gone;
  await closed[0];
  find();

  assert.equal(await (await fetch(url, { headers: { connection: 'close' } })).text(), 'video');
  await closed[1];
  assert.equal(share.inUse(), true, 'one was just read');
  clock += 60 * 60 * 1000;
  assert.equal(share.inUse(), false);
});
