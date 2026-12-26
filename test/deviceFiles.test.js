'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json, text } = require('./helpers');
const { createDeviceFiles } = require('../src/deviceFiles');

const IPS = { main: '100.64.0.1', spare: '100.64.0.2', other: '100.64.0.3' };
const TAILNET = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
const via = (/** @type {string} */ ip) => ({ 'x-forwarded-for': ip, 'tailscale-user-login': 'owner@example.com' });
const lookup = async (/** @type {string} */ host) => [IPS[/** @type {'main'} */ (host.split('.')[0])]];
const url = (/** @type {string} */ name) => `https://${name}.example.ts.net`;
const PIN = '4321';

/**
 * A main server with Plex, and a contributor with real files in a temporary
 * folder. Heat is on both, Alien on the contributor, Home Video on the main
 * server, and The Wire has one episode on each.
 */
async function pair(/** @type {import('node:test').TestContext} */ t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-contributor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (/** @type {string} */ file) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), 'x');
  };
  for (const f of ['Movies/Heat (1995)/Heat.mkv', 'Movies/Heat (1995)/Heat.en.srt', 'Movies/Alien (1979)/Alien.mkv', 'Movies/Alien (1979)/notes.txt', 'TV/The Wire/Season 01/S01E01.mkv', 'outside.mkv']) put(f);
  const there = (/** @type {string} */ file) => fs.existsSync(path.join(dir, file));

  const link = { on: true, old: false };
  const spare = await startApp({
    lookup,
    env: { ...TAILNET, DELETE_PIN: '', MAIN_SERVER: url('main'), MEDIA_FOLDERS: JSON.stringify({ movies: [path.join(dir, 'Movies')], tv: [path.join(dir, 'TV')] }) },
  });
  t.after(() => spare.close());

  const media = (/** @type {number} */ id, /** @type {string} */ file) => ({ id, Part: [{ file, size: 5 }] });
  const M = '/mnt/jarvis/spare';
  const heat = { ratingKey: '10', title: 'Heat', Media: [media(1, `${M}/movies/Heat (1995)/Heat.mkv`), media(2, '/srv/Heat.mkv')] };
  const alien = { ratingKey: '11', title: 'Alien', Media: [media(3, `${M}/movies/Alien (1979)/Alien.mkv`)] };
  const home = { ratingKey: '12', title: 'Home Video', Media: [media(4, '/srv/home.mkv')] };
  const episodes = [1, 2].map((n) => ({ ratingKey: String(30 + n), index: n, parentRatingKey: '21', grandparentRatingKey: '20',
    Media: [media(4 + n, n === 1 ? `${M}/tv/The Wire/Season 01/S01E01.mkv` : '/srv/S01E02.mkv')] }));
  /** @type {Record<string, any>} */
  const answers = {
    '/library/sections': { Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'show' }] },
    '/library/sections/1/all?includeGuids=1': { Metadata: [heat, alien, home] },
    '/library/sections/2/all?includeGuids=1': { Metadata: [{ ratingKey: '20', title: 'The Wire' }] },
    '/library/sections/2/all?type=3': { Metadata: [{ ratingKey: '21', parentRatingKey: '20', index: 1, title: 'Season 1' }] },
    '/library/sections/2/all?type=4': { Metadata: episodes },
    '/library/metadata/10': { Metadata: [heat] },
    '/library/metadata/11': { Metadata: [alien] },
    '/library/metadata/12': { Metadata: [home] },
    '/library/metadata/20/allLeaves': { Metadata: episodes },
  };
  /** @type {string[]} */
  const plexDeletes = [];
  const main = await startApp({
    lookup,
    env: { ...TAILNET, OTHER_COMPUTERS: JSON.stringify([{ name: 'Spare', url: url('spare') }]) },
    upstream: async (call) => {
      if (call.url.host === 'spare.example.ts.net') {
        if (!link.on) return undefined;
        if (link.old && call.url.pathname === '/api/computers/delete-files') return json({ error: 'Not found' }, 404);
        const res = await spare.api(call.url.pathname, { method: call.method, headers: via(IPS.main), body: call.body ? JSON.parse(call.body) : undefined });
        return json(res.data, res.status);
      }
      if (call.method === 'DELETE') {
        plexDeletes.push(call.url.pathname);
        return text('', 200);
      }
      const found = answers[call.url.pathname + call.url.search] || answers[call.url.pathname];
      return found ? json({ MediaContainer: found }) : undefined;
    },
  });
  t.after(() => main.close());
  await main.services.deviceMedia.check(); // sees that the contributor is on
  const del = (/** @type {string} */ key, /** @type {string} */ title, pin = PIN) => main.api('/api/plex/delete', { method: 'POST', body: { key, title, pin }, headers: { ...via(IPS.main), 'x-requested-with': 'jarvis' } });
  return { main, spare, there, link, plexDeletes, del };
}

test('delete: a film on a contributor goes there, with its subtitles and empty folder, and leaves the library at once', async (t) => {
  const { main, there, plexDeletes, del } = await pair(t);
  assert.equal((await del('11', 'Alien', '0000')).status, 403);
  assert.equal(there('Movies/Alien (1979)/Alien.mkv'), true);

  const res = await del('11', 'Alien');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.filesLeft, 0);
  assert.equal(there('Movies/Alien (1979)/Alien.mkv'), false);
  assert.equal(there('Movies/Alien (1979)/notes.txt'), true, 'only what a library holds is deleted');
  assert.deepEqual(plexDeletes, []);
  const { data } = await main.api('/api/plex/library', { headers: via(IPS.main) });
  assert.deepEqual(data.movies.map((/** @type {any} */ m) => m.title), ['Heat', 'Home Video']);
});

test('delete: a title on both computers loses both copies, and a show each episode where it is', async (t) => {
  const { there, plexDeletes, del } = await pair(t);
  assert.equal((await del('10', 'Heat')).status, 200);
  assert.equal(there('Movies/Heat (1995)'), false, 'the subtitle and the folder go too');
  assert.equal((await del('20', 'The Wire')).status, 200);
  assert.equal(there('TV/The Wire'), false);
  assert.equal(there('TV'), true);
  assert.deepEqual(plexDeletes, ['/library/metadata/10/media/2', '/library/metadata/32']);
  assert.equal((await del('12', 'Home Video')).status, 200);
  assert.equal(plexDeletes.at(-1), '/library/metadata/12');
});

test('delete: with the contributor off or not updated, nothing is deleted anywhere', async (t) => {
  const { there, link, plexDeletes, del } = await pair(t);
  link.old = true;
  const old = await del('20', 'The Wire');
  assert.equal(old.status, 409);
  assert.match(old.data.error, /older Jarvis/);
  link.on = false;
  const off = await del('20', 'The Wire');
  assert.equal(off.status, 504);
  assert.match(off.data.error, /Spare is off .* nothing was deleted/);
  assert.deepEqual(plexDeletes, []);
  assert.equal(there('TV/The Wire/Season 01/S01E01.mkv'), true);
});

test('delete: a contributor takes it from its main server only, and only files in its library', async (t) => {
  const { spare, there } = await pair(t);
  const ask = (/** @type {string} */ ip, /** @type {unknown} */ files, headers = {}) => spare.api('/api/computers/delete-files', { method: 'POST', body: { files }, headers: { ...via(ip), ...headers } });
  const film = 'movies/Heat (1995)/Heat.mkv';
  assert.equal((await ask(IPS.other, [film])).status, 403);
  assert.equal((await ask(IPS.main, [film], { 'sec-fetch-site': 'same-origin' })).status, 403, 'not from a page');
  for (const bad of ['movies', 'movies/Heat (1995)', 'movies/../outside.mkv', 'movies/Alien (1979)/notes.txt', 'nowhere/x.mkv', '']) {
    assert.ok((await ask(IPS.main, [film, bad])).status >= 400, bad);
    assert.equal(there('Movies/Heat (1995)/Heat.mkv'), true, bad);
  }
  assert.equal(there('outside.mkv'), true);
  assert.equal(there('Movies/Alien (1979)/notes.txt'), true);
  assert.equal((await ask(IPS.main, 'x')).status, 400);
});

test('deleted files: Plex drops the entry once the mount shows it, and a new file at the same place counts again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-gone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const M = '/mnt/jarvis/spare/movies';
  const film = { file: `${M}/Heat.mkv`, key: '10' };
  const other = { file: `${M}/Alien.mkv`, key: '11' };
  const disk = new Set([M, film.file, other.file]);
  /** @type {string[]} */
  const deletes = [];
  /** @type {Record<string, any[]>} */
  const plexHas = { 10: [{ id: 1, Part: [{ file: film.file }] }, { id: 2, Part: [{ file: '/srv/Heat.mkv' }] }], 11: [{ id: 3, Part: [{ file: other.file }] }] };
  let clock = 0;
  const make = () => createDeviceFiles({
    dataFile: path.join(dir, 'deleted.json'), now: () => clock, exists: async (f) => disk.has(f),
    computers: /** @type {any} */ ({ enabled: true, assertOn: async () => undefined, deleteFiles: async () => undefined }),
    plex: /** @type {any} */ ({
      raw: async (/** @type {string} */ p) => { const Media = plexHas[p.split('/').pop() || '']; return Media ? json({ MediaContainer: { Metadata: [{ Media }] } }) : json({}, 404); },
      deleteItem: async (/** @type {string} */ k) => { deletes.push(k); return text(''); },
    }),
  });
  await make().remove([film, other], 'Two films');
  const after = make(); // a restart
  assert.equal(after.isGone(film.file), true);
  await after.tidy();
  assert.deepEqual(deletes, [], 'the mount still lists them');

  disk.delete(film.file);
  disk.delete(M);
  await after.tidy();
  assert.deepEqual(deletes, [], 'the mount is away');
  disk.add(M);
  await after.tidy();
  await after.tidy();
  assert.deepEqual(deletes, ['10/media/1'], 'only the version that was deleted, once');
  assert.equal(after.isGone(film.file), true, 'hidden while Plex still lists it');
  plexHas[10].shift();
  clock = 61 * 60 * 1000;
  await after.tidy();
  assert.equal(after.isGone(film.file), false);
  assert.equal(after.isGone(other.file), false, 'it was there all along: a new file');
  assert.deepEqual(deletes, ['10/media/1']);
});

test('delete: a computer without a main server refuses', async (t) => {
  const app = await startApp({ env: TAILNET, lookup });
  t.after(() => app.close());
  assert.equal((await app.api('/api/computers/delete-files', { method: 'POST', body: { files: ['movies/a.mkv'] }, headers: via(IPS.main) })).status, 403);
});
