'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { startApp, json } = require('./helpers');
const { createKeptCopies } = require('../src/keptCopies');
const { verifyCopy, verifyApart, checkManifest } = require('../src/copyCheck');
const { silentLogger } = require('../src/logger');

const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-23T03:00:00Z');
const TAILNET = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
const LAPTOP_IP = '100.64.0.1';
const via = (/** @type {string} */ ip, login = 'owner@example.com') => ({ 'x-forwarded-for': ip, 'tailscale-user-login': login });
const lookup = async (/** @type {string} */ host) => [host.startsWith('laptop') ? LAPTOP_IP : '100.64.0.2'];
const others = (/** @type {string} */ name) => JSON.stringify([{ name, url: `https://${name.toLowerCase()}.example.ts.net` }]);

/** A Plex folder with one watched episode, still open and with its last write only in the log beside it. */
function fakePlexDir(/** @type {import('node:test').TestContext} */ t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-plexdb-'));
  const db = new DatabaseSync(path.join(dir, 'com.plexapp.plugins.library.db'));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE watched (title TEXT); INSERT INTO watched VALUES ('Pilot')");
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/** A desktop with data, and a laptop that keeps copies of it. `link` breaks or changes the connection. */
async function pair(/** @type {import('node:test').TestContext} */ t) {
  const time = { now: START };
  const link = { on: true, change: /** @type {(p: string, body: Buffer) => Buffer} */ ((_p, body) => body) };
  const desktop = await startApp({ now: () => time.now, lookup, plexDir: fakePlexDir(t), env: { ...TAILNET, COMPUTER_NAME: 'Desktop', OTHER_COMPUTERS: others('Laptop') } });
  await desktop.api('/api/watchlist/movie/949', { method: 'PUT', headers: via('100.64.0.9'), body: { title: 'Heat' } });
  const write = (/** @type {string} */ name, /** @type {string} */ content) => fs.writeFileSync(path.join(desktop.rootDir, 'data', name), content);
  write('access-tokens.json', '{"not":"for others"}');
  write('seen-links.json', '{"links":"with keys"}');
  write('something-new.json', '{}');
  const laptop = await startApp({
    now: () => time.now, lookup, env: { ...TAILNET, COMPUTER_NAME: 'Laptop', OTHER_COMPUTERS: others('Desktop') },
    upstream: async (call) => {
      if (call.url.host !== 'desktop.example.ts.net' || !link.on) return undefined;
      const res = await fetch(desktop.base + call.url.pathname, { headers: via(LAPTOP_IP) });
      return new Response(link.change(call.url.pathname, Buffer.from(await res.arrayBuffer())), { status: res.status });
    },
  });
  t.after(async () => { await laptop.close(); await desktop.close(); });
  const home = path.join(laptop.rootDir, 'data', 'kept', 'desktop');
  return { time, link, desktop, laptop, home, kept: laptop.services.keptCopies, copies: () => (fs.existsSync(home) ? fs.readdirSync(home).filter((n) => n !== 'checked.json').sort() : []) };
}

test('kept copies: one a day, complete, and without anything secret', async (t) => {
  const { kept, copies, home, time } = await pair(t);
  await kept.check();
  assert.deepEqual(copies(), ['2026-12-23T0300']);
  const manifest = await verifyCopy(path.join(home, copies()[0]));
  const names = manifest.files.map((f) => f.path);
  assert.ok(names.some((n) => /^data\/(users\/[0-9a-f]+\/)?watchlist\.json$/.test(n)), names.join());
  assert.ok(names.includes('plex/com.plexapp.plugins.library.db'));
  assert.deepEqual(names.filter((n) => /token|seen-links|something-new|config|audit/.test(n)), []);
  assert.deepEqual(manifest.missing.sort(), ['Plex', 'go links'], 'what it did not find is written down');
  const db = new DatabaseSync(path.join(home, copies()[0], 'plex', 'com.plexapp.plugins.library.db'), { readOnly: true });
  assert.equal(db.prepare('SELECT title FROM watched').get()?.title, 'Pilot', 'also what Plex had not merged yet');
  db.close();

  time.now += 2 * HOUR;
  await kept.check();
  assert.equal(copies().length, 1);
  time.now += 22 * HOUR;
  await kept.check();
  assert.equal(copies().length, 2);
});

test('kept copies: a new computer started from a copy has the lists again', async (t) => {
  const { kept, copies, home, time } = await pair(t);
  await kept.check();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-restored-'));
  fs.cpSync(path.join(home, copies()[0], 'data'), path.join(rootDir, 'data'), { recursive: true });
  const restored = await startApp({ rootDir, now: () => time.now, env: TAILNET });
  t.after(() => restored.close());
  const { data } = await restored.api('/api/watchlist', { headers: via('100.64.0.9') });
  assert.deepEqual(data.items.map((/** @type {any} */ i) => i.title), ['Heat']);
});

test('kept copies: one that arrives damaged or cut short does not count, and the older one stays', async (t) => {
  const { kept, copies, link, time } = await pair(t);
  await kept.check();
  for (const change of [
    (/** @type {string} */ p, /** @type {Buffer} */ b) => (/\/copy\/.*\/0$/.test(p) ? Buffer.concat([b.subarray(1), Buffer.from('x')]) : b),
    (/** @type {string} */ p, /** @type {Buffer} */ b) => (/\/copy\/.*\/0$/.test(p) ? b.subarray(0, 3) : b),
    (/** @type {string} */ p, /** @type {Buffer} */ b) => (/\/copy\/.*\/0$/.test(p) ? Buffer.concat([b, b]) : b),
  ]) {
    link.change = change;
    time.now += 24 * HOUR;
    await kept.check();
    assert.deepEqual(copies(), ['2026-12-23T0300']);
  }
  link.change = (_p, b) => b;
  await kept.check();
  assert.equal(copies().length, 2);
});

test('kept copies: late only while the computer is on, and an old Jarvis is no fault', async (t) => {
  const { kept, link, time } = await pair(t);
  const late = async () => (await kept.report())[0].late;
  link.change = () => Buffer.from('nonsense');
  await kept.check();
  assert.equal(await late(), false);
  link.change = (p, b) => (p.endsWith('/copy') ? Buffer.from('{}') : b);
  time.now += 4 * HOUR;
  await kept.check();
  time.now += 4 * HOUR;
  await kept.check();
  assert.equal(await late(), true);
  link.on = false;
  time.now += HOUR;
  await kept.check();
  assert.equal(await late(), false);
});

test('kept copies: the newest seven stay, and one that rots is noticed within a week', async (t) => {
  const { kept, copies, home, time } = await pair(t);
  for (let day = 0; day < 9; day++) {
    await kept.check();
    time.now += 24 * HOUR;
  }
  assert.equal(copies().length, 7);
  const newest = copies()[6];
  fs.writeFileSync(path.join(home, newest, 'plex', 'com.plexapp.plugins.library.db'), 'gone bad');
  let damaged = 0;
  for (let day = 0; day < 7; day++) {
    await kept.check();
    damaged = Math.max(damaged, (await kept.report())[0].damaged);
    time.now += 24 * HOUR;
  }
  assert.equal(damaged, 1);

  const start = () => createKeptCopies({ computers: /** @type {any} */ ({ list: async () => [{ id: 'desktop', name: 'Desktop', online: false }] }), dir: path.dirname(home), logger: silentLogger, now: () => time.now });
  const count = async (/** @type {ReturnType<typeof start>} */ k) => (await k.report())[0].damaged;
  const database = (/** @type {string} */ name) => path.join(home, name, 'plex', 'com.plexapp.plugins.library.db');
  const [, , , , other, , last] = copies();
  const whole = fs.readFileSync(database(last));
  fs.writeFileSync(database(last), 'gone bad');
  time.now += 8 * 24 * HOUR;
  await start().check();

  const restarted = start();
  assert.equal(await count(restarted), 1, 'known again after a restart');
  fs.writeFileSync(database(other), 'gone bad too');
  await restarted.check();
  assert.equal(await count(restarted), 1, 'the others are not read again before the week is over');
  fs.writeFileSync(database(last), whole);
  await restarted.check();
  assert.equal(await count(restarted), 1);
  time.now += 25 * HOUR;
  await restarted.check();
  assert.equal(await count(restarted), 0, 'one that reads again the next day is good again');
});

test('kept copies: a check in its own thread says what is wrong', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
  await assert.rejects(verifyApart(dir), /makes no sense/);
});

test('kept copies: only a paired computer gets the data, never a page or a member', async (t) => {
  const { desktop } = await pair(t);
  const status = async (/** @type {Record<string, string>} */ headers) => (await desktop.api('/api/copy', { headers })).status;
  assert.equal(await status(via(LAPTOP_IP)), 200);
  assert.equal(await status(via('100.64.0.9')), 403, 'the owner\'s phone');
  assert.equal(await status({ ...via(LAPTOP_IP), 'sec-fetch-site': 'same-origin' }), 403, 'a browser on the laptop');
  assert.equal(await status(via(LAPTOP_IP, 'kid@example.com')), 403);
  const { data } = await desktop.api('/api/copy', { headers: via(LAPTOP_IP) });
  assert.equal((await desktop.api(`/api/copy/${'0'.repeat(16)}/0`, { headers: via(LAPTOP_IP) })).status, 404);
  assert.equal((await desktop.api(`/api/copy/${data.id}/999`, { headers: via(LAPTOP_IP) })).status, 404);
  assert.equal((await desktop.api('/api/copies', { headers: via('100.64.0.8', 'kid@example.com') })).status, 403);
});

test('kept copies: a list from the other side cannot point outside its folder', () => {
  const file = { path: 'data/watchlist.json', size: 1, sha256: 'ab'.repeat(32) };
  const list = (/** @type {any} */ change) => ({ id: 'ab'.repeat(8), at: new Date(0).toISOString(), files: [{ ...file, ...change }] });
  assert.equal(checkManifest(list({})).files.length, 1);
  for (const p of ['../x', 'data/../../x', 'data/..', 'C:/x', '/etc/passwd', 'data\\x', 'data/x:y', 'other/x', 'data/', 'data/.hidden', 'data/con.']) {
    assert.throws(() => checkManifest(list({ path: p })), undefined, p);
  }
  assert.throws(() => checkManifest(list({ size: 3 * 1024 ** 3 })));
  assert.throws(() => checkManifest({ ...list({}), files: [file, { ...file, path: 'data/WATCHLIST.json' }] }), undefined, 'the same file twice on Windows');
});

test('kept copies: nothing is fetched onto a nearly full drive', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-kept-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let asked = 0;
  const kept = createKeptCopies({
    dir, logger: silentLogger, statfs: async () => ({ bsize: 1, bavail: 1024 ** 3 }),
    computers: /** @type {any} */ ({
      list: async () => [{ id: 'desk', name: 'Desk', online: true }],
      copyManifest: async () => ({ id: 'ab'.repeat(8), at: new Date(0).toISOString(), files: [{ path: 'data/watchlist.json', size: 2, sha256: 'ab'.repeat(32) }] }),
      copyFile: async () => { asked++; return json({}).body; },
    }),
  });
  await kept.check();
  assert.equal(asked, 0);
});

test('kept copies: a file that stops arriving is given up, and one that only takes long is not', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-kept-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = '{"items":[]}';
  const sha256 = crypto.createHash('sha256').update(text).digest('hex');
  let stops = true;
  const kept = createKeptCopies({
    dir, logger: silentLogger, stalledMs: 200, statfs: async () => ({ bsize: 1, bavail: 1024 ** 4 }),
    computers: /** @type {any} */ ({
      list: async () => [{ id: 'desk', name: 'Desk', online: true }],
      copyManifest: async () => ({ id: 'ab'.repeat(8), at: new Date(0).toISOString(), files: [{ path: 'data/watchlist.json', size: text.length, sha256 }] }),
      copyFile: async () => new ReadableStream({
        async start(stream) {
          for (const letter of text) {
            stream.enqueue(Buffer.from(letter));
            if (stops) return;
            await new Promise((resolve) => setTimeout(resolve, 40)); // 480 ms in all
          }
          stream.close();
        },
      }),
    }),
  });
  const copies = () => fs.readdirSync(path.join(dir, 'desk')).filter((n) => n !== 'checked.json').length;
  await kept.check();
  assert.equal(copies(), 0);
  stops = false;
  await kept.check();
  assert.equal(copies(), 1);
});
