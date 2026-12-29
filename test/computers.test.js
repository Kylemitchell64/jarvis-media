'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, json, text } = require('./helpers');
const { parseOthers } = require('../src/computers');
const { loadConfig } = require('../src/config');
const { isAllowed } = require('../src/access');

const LAPTOP_IP = '100.64.0.1';
const DESKTOP_IP = '100.64.0.2';
const HASH = 'ab'.repeat(20);
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Big+Buck+Bunny`;
const TAILNET = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
const others = (/** @type {string} */ name) => JSON.stringify([{ name, url: `https://${name.toLowerCase()}.example.ts.net` }]);

/** What Tailscale Serve adds. */
const via = (/** @type {string} */ ip, login = 'owner@example.com') => ({ 'x-forwarded-for': ip, 'tailscale-user-login': login });
const OWNER = via('100.64.0.9');
const MEMBER = via('100.64.0.8', 'kid@example.com');

const lookup = async (/** @type {string} */ host) => [host.startsWith('laptop') ? LAPTOP_IP : DESKTOP_IP];

/** A qBittorrent with one search result. */
function fakeQbt() {
  /** @type {{ hash: string, name: string, progress: number, size: number, added_on: number }[]} */
  const list = [];
  /** @type {string[]} */
  const changes = [];
  const handler = (/** @type {{ url: URL, body: string, form?: FormData }} */ call) => {
    if (call.url.port !== '8080') return undefined;
    const p = call.url.pathname.replace('/api/v2', '');
    if (p === '/auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
    if (p === '/search/results') return json({ results: [{ fileName: 'Big Buck Bunny 1080p WEB-DL', fileSize: 1e9, nbSeeders: 5, fileUrl: MAGNET }] });
    if (p === '/torrents/info') return json(list);
    if (p === '/sync/maindata') return json({ rid: 1, full_update: true, torrents: Object.fromEntries(list.map(({ hash, ...t }) => [hash, t])) });
    if (p === '/torrents/add') {
      changes.push(call.form ? 'file' : new URLSearchParams(call.body).get('urls') || '');
      list.push({ hash: HASH, name: 'Big Buck Bunny', progress: 0.5, size: 1e9, added_on: 1 });
      return text('Ok.');
    }
    if (/^\/torrents\/(stop|delete)$/.test(p)) { changes.push(p); return text(''); }
    return undefined;
  };
  return { handler, changes };
}

/** Two real apps, joined the way Serve joins them: a call to the desktop arrives with the laptop's address and account. */
async function twoComputers(/** @type {import('node:test').TestContext} */ t) {
  const laptopQbt = fakeQbt();
  const desktopQbt = fakeQbt();
  const link = { on: true, paths: /** @type {string[]} */ ([]) };
  const desktop = await startApp({ upstream: desktopQbt.handler, lookup, env: { ...TAILNET, COMPUTER_NAME: 'Desktop', OTHER_COMPUTERS: others('Laptop') } });
  const laptop = await startApp({
    lookup,
    env: { ...TAILNET, COMPUTER_NAME: 'Laptop', OTHER_COMPUTERS: others('Desktop'), DELETE_PIN: '9999' },
    upstream: async (call) => {
      if (call.url.host !== 'desktop.example.ts.net') return laptopQbt.handler(call);
      link.paths.push(call.url.pathname);
      if (!link.on) return undefined;
      const res = await desktop.api(call.url.pathname, { method: call.method, headers: via(LAPTOP_IP), body: call.body ? JSON.parse(call.body) : undefined });
      return json(res.data, res.status);
    },
  });
  t.after(async () => { await laptop.close(); await desktop.close(); });
  return { laptop, desktop, laptopQbt, desktopQbt, link };
}

test('computers: with none in the config nothing changes', async (t) => {
  const app = await startApp();
  t.after(app.close);
  assert.deepEqual((await app.api('/api/computers')).data, { computers: [] });
  assert.equal((await app.api('/api/computers/receive', { method: 'POST', body: { magnet: MAGNET } })).status, 403);
  assert.equal((await app.api('/api/library/add', { method: 'POST', body: { url: MAGNET, computer: 'desktop' } })).status, 404);
});

test('computers: a download goes to the chosen computer only, and is managed there', async (t) => {
  const { laptop, laptopQbt, desktopQbt } = await twoComputers(t);
  const post = (/** @type {string} */ path, /** @type {unknown} */ body, headers = OWNER) => laptop.api(path, { method: 'POST', body, headers });

  const list = (await laptop.api('/api/computers', { headers: OWNER })).data.computers;
  assert.deepEqual(list.map((/** @type {any} */ c) => [c.id, c.name, c.online]), [['this', 'Laptop', true], ['desktop', 'Desktop', true]]);
  for (const c of list) assert.ok(Number(c.totalGB) >= Number(c.freeGB) && Number(c.freeGB) > 0, `the Library adds up what ${c.name} says`);

  assert.equal((await post('/api/library/add', { url: MAGNET, title: 'Big Buck Bunny', computer: 'desktop' })).status, 403, 'only links from a search here');
  await laptop.api('/api/library/search/7/processed', { headers: OWNER });
  assert.deepEqual((await post('/api/library/add', { url: MAGNET, title: 'Big Buck Bunny', computer: 'desktop' })).data, { success: true, hash: HASH });
  assert.deepEqual(desktopQbt.changes, [MAGNET]);
  assert.deepEqual(laptopQbt.changes, [], 'nothing was added on this computer');

  const there = await laptop.api('/api/computers/desktop/torrents', { headers: MEMBER });
  assert.equal(there.data[0].hash, HASH);
  assert.equal((await post('/api/computers/desktop/pause', { hash: HASH, paused: true })).data.paused, true);
  const wrongPin = await post('/api/computers/desktop/delete', { hash: HASH, pin: '9999' });
  assert.equal(wrongPin.status, 403, 'the PIN of the computer that holds the file counts');
  assert.match(wrongPin.data.error, /^Desktop: /);
  assert.equal((await post('/api/computers/desktop/delete', { hash: HASH, pin: '4321' })).data.success, true);
  assert.deepEqual(desktopQbt.changes, [MAGNET, '/torrents/stop', '/torrents/delete']);
  assert.deepEqual(laptopQbt.changes, []);
});

test('computers: a redirect is an error, and the PIN never goes where it points', async (t) => {
  /** @type {string[]} */
  const asked = [];
  const laptop = await startApp({
    lookup,
    env: { ...TAILNET, COMPUTER_NAME: 'Laptop', OTHER_COMPUTERS: others('Desktop') },
    upstream: (call) => {
      asked.push(`${call.url.host} ${call.redirect}`);
      return call.url.host === 'desktop.example.ts.net' ? text('', 307, { location: 'https://elsewhere.example/api/qbt/delete' }) : undefined;
    },
  });
  t.after(laptop.close);
  const res = await laptop.api('/api/computers/desktop/delete', { method: 'POST', headers: OWNER, body: { hash: HASH, pin: '4321' } });
  assert.equal(res.status, 502);
  assert.ok(asked.length > 0 && asked.every((a) => a === 'desktop.example.ts.net manual'), asked.join(', '));
});

test('computers: one that is off is shown as off, and nothing is added anywhere instead', async (t) => {
  const { laptop, laptopQbt, link } = await twoComputers(t);
  link.on = false;
  await laptop.api('/api/library/search/7/processed', { headers: OWNER });
  assert.equal((await laptop.api('/api/computers', { headers: OWNER })).data.computers[1].online, false);
  const calls = link.paths.length;
  const add = await laptop.api('/api/library/add', { method: 'POST', headers: OWNER, body: { url: MAGNET, title: 'x', computer: 'desktop' } });
  assert.equal(add.status, 504);
  assert.match(add.data.error, /Desktop is off/);
  const catchUp = await laptop.api('/api/library/catchup', { method: 'POST', headers: OWNER, body: { tmdbId: 1, title: 'x', seasons: [{ season: 1, missing: [1] }], computer: 'desktop' } });
  assert.equal(catchUp.status, 504);
  assert.equal(link.paths.length, calls, 'known to be off, so it was not asked again');
  assert.deepEqual(laptopQbt.changes, []);
});

test('computers: members can look but not change, and never reach the other computer', async (t) => {
  const { laptop, link } = await twoComputers(t);
  for (const action of ['pause', 'remove', 'delete']) {
    const res = await laptop.api(`/api/computers/desktop/${action}`, { method: 'POST', headers: MEMBER, body: { hash: HASH, pin: '4321' } });
    assert.equal(res.status, 403, action);
  }
  assert.equal((await laptop.api('/api/library/add', { method: 'POST', headers: MEMBER, body: { url: MAGNET, computer: 'desktop' } })).status, 403);
  assert.deepEqual(link.paths, []);
  assert.equal(isAllowed('member', 'POST', '/computers/receive'), false);
  for (const id of ['nope', 'this', '..%2Fqbt']) {
    assert.equal((await laptop.api(`/api/computers/${id}/torrents`, { headers: OWNER })).status, 404, id);
  }
});

test('computers: receiving is only for a computer in the config, and the link rules still hold', async (t) => {
  const { desktop, desktopQbt } = await twoComputers(t);
  const receive = (/** @type {unknown} */ body, /** @type {Record<string, string>} */ headers) => desktop.api('/api/computers/receive', { method: 'POST', body, headers });
  assert.equal((await receive({ magnet: MAGNET }, OWNER)).status, 403, 'the owner on some other device');
  assert.equal((await receive({ magnet: MAGNET }, via(LAPTOP_IP, 'kid@example.com'))).status, 403, 'a member');
  assert.equal((await receive({ magnet: MAGNET }, {})).status, 403, 'a program on the PC itself');
  assert.equal((await receive({ magnet: MAGNET }, { ...via(LAPTOP_IP), 'sec-fetch-site': 'same-origin' })).status, 403, 'a browser on that computer');
  for (const magnet of ['http://127.0.0.1:32400/', 'C:\\Windows\\win.ini', `${MAGNET}\nhttp://10.0.0.1/`]) {
    assert.ok((await receive({ magnet }, via(LAPTOP_IP))).status >= 400, magnet);
  }
  assert.equal((await receive({ torrent: Buffer.from('<html>').toString('base64') }, via(LAPTOP_IP))).status, 422);
  assert.deepEqual(desktopQbt.changes, []);

  // A .torrent larger than the usual body limit.
  const file = Buffer.concat([Buffer.from('d'), Buffer.alloc(100 * 1024, 0x31)]);
  assert.equal((await receive({ torrent: file.toString('base64'), title: 'x' }, via(LAPTOP_IP))).data.success, true);
  assert.deepEqual(desktopQbt.changes, ['file']);
});

test('computers: one that only shares files is not offered downloads, on or off', async (t) => {
  const link = { on: true, paths: /** @type {string[]} */ ([]) };
  const store = await startApp({ lookup, env: { ...TAILNET, COMPUTER_NAME: 'Desktop', TAKES_DOWNLOADS: 'false', OTHER_COMPUTERS: others('Laptop') },
    upstream: (call) => { if (call.url.port === '8080') link.paths.push('qBittorrent'); return undefined; } });
  let time = Date.now();
  const start = (/** @type {string | undefined} */ rootDir) => startApp({
    rootDir, lookup, now: () => time, env: { ...TAILNET, COMPUTER_NAME: 'Laptop', OTHER_COMPUTERS: others('Desktop') },
    upstream: async (call) => {
      if (call.url.host !== 'desktop.example.ts.net') return fakeQbt().handler(call);
      link.paths.push(call.url.pathname);
      if (!link.on) throw new TypeError('fetch failed');
      const answer = await store.api(call.url.pathname, { method: call.method, body: call.body || undefined, headers: via(LAPTOP_IP) });
      return json(answer.data, answer.status);
    },
  });
  const main = await start(undefined);
  t.after(async () => { await main.close(); await store.close(); });

  const desktop = async (app = main) => (await app.api('/api/computers', { headers: OWNER })).data.computers[1];
  const on = await desktop();
  assert.equal(on.online, true);
  assert.equal(on.downloads, false);
  assert.deepEqual((await main.api('/api/computers/desktop/torrents', { headers: OWNER })).data, []);
  assert.ok(!link.paths.includes('/api/qbt/torrents'));

  link.on = false;
  time += 60 * 1000;
  const off = await desktop();
  assert.equal(off.online, false);
  assert.equal(off.downloads, false, 'remembered while it is off');
  const restarted = await start(main.rootDir);
  t.after(() => restarted.close());
  assert.equal((await desktop(restarted)).downloads, false, 'and when this one restarts meanwhile');

  // Asked directly, it says why, and never looks for a qBittorrent.
  assert.equal((await store.api('/api/health', { headers: OWNER })).data.services.qbt, 'unconfigured');
  assert.deepEqual((await store.api('/api/qbt/torrents', { headers: OWNER })).data, []);
  const add = await store.api('/api/library/add', { method: 'POST', body: { title: 'x', magnet: MAGNET }, headers: OWNER });
  assert.equal(add.status, 409);
  assert.match(add.data.error, /only shares its files/);
  assert.ok(!link.paths.includes('qBittorrent'));
});

test('computers: the config is checked', () => {
  const bad = (/** @type {unknown} */ list) => parseOthers(JSON.stringify(list)).problems.length;
  assert.equal(bad([{ name: 'Desktop', url: 'https://desktop.example.ts.net/' }]), 0);
  assert.equal(bad([{ name: 'Desktop', url: 'http://desktop.example.ts.net' }]), 1, 'https only');
  assert.equal(bad([{ name: 'Desktop', url: 'https://x.example.ts.net/api' }]), 1);
  assert.equal(bad([{ name: 'This', url: 'https://x.example.ts.net' }]), 1, 'reserved');
  assert.equal(bad([{ name: 'A', url: 'https://a.ts.net' }, { name: 'a', url: 'https://b.ts.net' }]), 1);
  assert.equal(bad({}), 1);
  assert.throws(() => loadConfig({ OTHER_COMPUTERS: 'nonsense' }, { rootDir: __dirname }), /computers\.others/);
});

test('computers: an alert on one computer reaches the owner on the other, and does not come back', async (t) => {
  const { laptop, desktop, link } = await twoComputers(t);
  await desktop.api('/api/settings', { method: 'PUT', headers: OWNER, body: { lowDiskGB: 900 } });
  await desktop.services.alerts.check();
  await laptop.services.alerts.check();
  const alertsOn = async (/** @type {typeof laptop} */ app) => (await app.api('/api/alerts', { headers: OWNER })).data.alerts.map((/** @type {any} */ a) => a.summary);
  assert.deepEqual(await alertsOn(laptop), ['Desktop: Low disk space']);
  assert.deepEqual(await alertsOn(desktop), ['Low disk space']);
  const { data } = await laptop.api('/api/notifications', { headers: OWNER });
  assert.equal(data.items[0].summary, 'Desktop: Low disk space');
  assert.deepEqual((await laptop.api('/api/notifications', { headers: MEMBER })).data.items, []);

  link.on = false;
  await laptop.services.alerts.check();
  assert.deepEqual(await alertsOn(laptop), ['Desktop: Low disk space'], 'still open while the desktop cannot be asked');
});
