'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json } = require('./helpers');
const { createIncoming } = require('../src/incoming');

const IPS = { laptop: '100.64.0.1', desk: '100.64.0.2' };

const GB = 1024 ** 3;
const FROM = { id: 'laptop', name: 'Laptop', url: 'https://laptop.example.ts.net' };
const TEXT = 'the film itself';

/** @param {import('node:test').TestContext} t */
function setUp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-in-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const s = { free: 100 * GB, body: /** @type {() => AsyncIterable<Buffer>} */ (async function* give() { yield Buffer.from(TEXT.slice(0, 4)); yield Buffer.from(TEXT.slice(4)); }), asked: /** @type {string[]} */ ([]), scans: /** @type {string[]} */ ([]) };
  const incoming = createIncoming({
    computers: { callerOf: async () => FROM, sharedFile: async (id, share) => { s.asked.push(`${id} ${share.join('/')}`); return /** @type {any} */ (s.body()); } },
    folderFor: async () => root, space: async () => ({ free: s.free }), keepFreeGB: () => 10,
    scanFolder: async (folder) => { s.scans.push(path.relative(root, folder)); },
  });
  const file = { kind: 'tv', path: ['Show', 'Season 01', 'e1.mkv'], share: ['tv-2', 'Show', 'Season 01', 'e1.mkv'], size: TEXT.length };
  return { s, root, incoming, file, to: path.join(root, ...file.path) };
}

test('incoming: fetches the file, says how far it is, and asks for a scan', async (t) => {
  const { s, root, incoming, file, to } = setUp(t);
  assert.deepEqual(await incoming.ask(FROM, file), { state: 'copying' });
  assert.equal((await incoming.ask(FROM, file)).state, 'copying');
  assert.equal((await incoming.ask(FROM, { ...file, path: ['Other.mkv'] })).state, 'waiting', 'one at a time');
  await incoming.settled();
  assert.equal((await incoming.ask(FROM, file)).state, 'done');
  assert.equal((await incoming.ask(FROM, file)).state, 'done', 'it is there');
  assert.equal(fs.readFileSync(to, 'utf8'), TEXT);
  assert.deepEqual([s.asked, s.scans, fs.readdirSync(root)], [['laptop tv-2/Show/Season 01/e1.mkv'], [path.join('Show', 'Season 01')], ['Show']]);
});

test('incoming: a file that is cut short, too long or breaks off is not kept', async (t) => {
  const { s, root, incoming, file } = setUp(t);
  for (const body of [
    async function* short() { yield Buffer.from('the'); },
    async function* long() { yield Buffer.from(`${TEXT} and more`); },
    async function* broken() { yield Buffer.from('the'); throw new Error('connection lost'); },
  ]) {
    s.body = body;
    await incoming.ask(FROM, file);
    await incoming.settled();
    const { state, error } = await incoming.ask(FROM, file);
    assert.equal(state, 'failed');
    assert.ok(error);
    assert.deepEqual(fs.readdirSync(root), []);
  }
});

test('incoming: refuses what is no library file, another file of that name, and a full disk', async (t) => {
  const { s, incoming, file, to } = setUp(t);
  for (const bad of [
    { path: ['..', 'e1.mkv'] }, { path: ['a/b.mkv'] }, { path: ['a\\b.mkv'] }, { path: ['run.exe'] }, { path: [] }, { path: 'e1.mkv' }, { path: ['.hidden', 'e1.mkv'] }, { path: ['C:', 'e1.mkv'] },
    { share: ['tv', '..', 'e1.mkv'] }, { kind: 'music' }, { size: 0 }, { size: 1.5 },
  ]) await assert.rejects(incoming.ask(FROM, { ...file, ...bad }), /not a file for a library/, JSON.stringify(bad));
  s.free = 10 * GB;
  await assert.rejects(incoming.ask(FROM, file), /free space/);
  s.free = 100 * GB;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, 'mine');
  await assert.rejects(incoming.ask(FROM, file), /there already/);
  assert.equal(fs.readFileSync(to, 'utf8'), 'mine');
  assert.deepEqual(s.asked, []);
});

test('incoming: two computers: one offers what was watched, and the other fetches it', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-two-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const title = 'Tom & Jerry 100% #1 [1080p x265] (1992)';
  /** @type {Record<string, Awaited<ReturnType<typeof startApp>>>} */
  const apps = {};
  const start = async (/** @type {string} */ me, /** @type {string} */ other) => {
    const movies = path.join(base, me, 'movies');
    const tv = path.join(base, me, 'tv');
    for (const d of [movies, tv]) fs.mkdirSync(d, { recursive: true });
    apps[me] = await startApp({
      driveHealthRun: async () => JSON.stringify({ disks: [{ name: 'Disk', health: me === 'desk' ? 'Warning' : 'Healthy', status: me === 'desk' ? 'Predictive Failure' : 'OK' }] }),
      env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*', COMPUTER_NAME: me, OTHER_COMPUTERS: JSON.stringify([{ name: other, url: `https://${other}.example.ts.net` }]) },
      lookup: async (host) => [IPS[/** @type {keyof typeof IPS} */ (host.split('.')[0])]],
      statfs: async () => ({ bsize: 4096, blocks: 250000000, bavail: 25000000 }),
      upstream: async (call) => {
        // What Tailscale does: brings a request to the other computer, and says whose it is.
        const to = apps[call.url.hostname.split('.')[0]];
        if (to) return fetch(to.base + call.url.pathname + call.url.search, { method: call.method, headers: { ...call.headers, 'x-forwarded-for': IPS[/** @type {keyof typeof IPS} */ (me)], 'tailscale-user-login': 'owner@example.com' }, body: call.body || undefined });
        if (call.url.port === '8080') return call.url.pathname.endsWith('/login') ? new Response('Ok.', { headers: { 'set-cookie': 'SID=a' } }) : json([]);
        if (call.url.pathname === '/library/sections') return json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', Location: [{ path: movies }] }, { key: '2', type: 'show', Location: [{ path: tv }] }] } });
        if (call.url.pathname === '/library/sections/1/all') return json({ MediaContainer: { Metadata: me === 'laptop' ? [{ ratingKey: '5', guid: 'plex://movie/a', title: 'Film', viewCount: 1, Media: [{ id: 1, Part: [{ file: path.join(movies, title, 'film.mkv'), size: 10 }] }] }] : [] } });
        return json({ MediaContainer: { size: 0 } });
      },
    });
    await apps[me].services.driveHealth.check();
    t.after(apps[me].close);
    return movies;
  };
  const from = await start('laptop', 'desk');
  const to = await start('desk', 'laptop');
  fs.mkdirSync(path.join(from, title));
  fs.writeFileSync(path.join(from, title, 'film.mkv'), '0123456789');
  fs.writeFileSync(path.join(from, title, 'film.en.srt'), 'hello');

  const { data } = await apps.laptop.api('/api/storage/5');
  assert.deepEqual(data.drives.map((/** @type {any} */ d) => d.failing), [false, true], 'the desk says so itself');
  assert.deepEqual(data.drives.map((/** @type {any} */ d) => [d.id, d.how, d.problem]), [['this', 'direct', 'here'], ['desk', 'network', '']]);
  assert.equal((await apps.laptop.api('/api/storage/5', { method: 'POST', body: { to: 'desk', on: true } })).status, 200);
  const there = () => (fs.existsSync(path.join(to, title)) ? fs.readdirSync(path.join(to, title)).sort() : []);
  for (let i = 0; i < 60 && there().length < 2; i++) {
    await apps.laptop.services.backups.check();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  assert.deepEqual(there(), ['film.en.srt', 'film.mkv']);
  assert.equal(fs.readFileSync(path.join(to, title, 'film.mkv'), 'utf8'), '0123456789');
  assert.equal(fs.existsSync(path.join(from, title, 'film.mkv')), true, 'it stays here too');

  const file = { kind: 'movie', path: ['x.mkv'], share: ['movies', 'x.mkv'], size: 1 };
  const ask = (/** @type {Record<string, string>} */ headers) => apps.desk.api('/api/computers/fetch-file', { method: 'POST', body: file, headers });
  assert.equal((await ask({ 'x-forwarded-for': '100.64.0.9', 'tailscale-user-login': 'owner@example.com' })).status, 403, 'another machine of the owner');
  assert.equal((await ask({ 'x-forwarded-for': IPS.laptop, 'tailscale-user-login': 'guest@example.com' })).status, 403, 'somebody else');
  assert.equal((await ask({ 'x-forwarded-for': IPS.laptop, 'tailscale-user-login': 'owner@example.com', 'sec-fetch-site': 'cross-site' })).status, 403, 'a browser');
});
