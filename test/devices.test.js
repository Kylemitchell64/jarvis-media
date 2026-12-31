'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json } = require('./helpers');
const { createTailnet, parseStatus } = require('../src/tailnet');

const IPS = { laptop: '100.64.0.1', desktop: '100.64.0.2', phone: '100.64.0.3' };
const TAILNET = { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' };
const via = (/** @type {string} */ ip, login = 'owner@example.com') => ({ 'x-forwarded-for': ip, 'tailscale-user-login': login });
const lookup = async (/** @type {string} */ host) => [IPS[/** @type {'laptop'} */ (host.split('.')[0])] || '100.64.0.99'];

const peer = (/** @type {string} */ name, extra = {}) => ({ DNSName: `${name}.example.ts.net.`, HostName: name, OS: 'linux', Online: true, UserID: 1, ...extra });
const status = (/** @type {string} */ self, /** @type {any[]} */ peers) => createTailnet(async () => JSON.stringify({ Self: peer(self), Peer: Object.fromEntries(peers.map((p, i) => [i, p])) }));

/** A folder with a config file that holds a secret, which must survive every change. */
function rootWithConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devices-'));
  // Its own backup folder: the default is the real one in the profile.
  fs.writeFileSync(path.join(dir, 'jarvis-config.json'), JSON.stringify({ deletePin: 'keep-me', backupFolder: path.join(dir, 'backup') }));
  return dir;
}
const saved = (/** @type {string} */ dir) => JSON.parse(fs.readFileSync(path.join(dir, 'jarvis-config.json'), 'utf8'));

/** Two real apps that do not know each other yet. */
async function strangers(/** @type {import('node:test').TestContext} */ t) {
  const link = { on: true, old: false };
  const dirs = { laptop: rootWithConfig(), desktop: rootWithConfig() };
  /** @type {any} */
  const apps = {};
  const start = (/** @type {'laptop' | 'desktop'} */ me, /** @type {'laptop' | 'desktop'} */ other, /** @type {any[]} */ peers) => startApp({
    rootDir: dirs[me], lookup, tailnet: status(me, peers), env: { ...TAILNET, COMPUTER_NAME: me === 'laptop' ? 'Laptop' : 'Desktop' },
    upstream: async (call) => {
      if (call.url.host !== `${other}.example.ts.net` || !link.on) return undefined;
      if (link.old && call.url.pathname.startsWith('/api/computers/')) return json({ error: 'Not found' }, 404);
      const res = await apps[other].api(call.url.pathname, { method: call.method, headers: via(IPS[me]), body: call.body ? JSON.parse(call.body) : undefined });
      return json(res.data, res.status);
    },
  });
  apps.laptop = await start('laptop', 'desktop', [peer('desktop'), peer('phone', { OS: 'android' }), peer('guest', { UserID: 2 }), peer('asleep', { Online: false }), peer('nojarvis')]);
  apps.desktop = await start('desktop', 'laptop', [peer('laptop')]);
  t.after(async () => { await apps.laptop.close(); await apps.desktop.close(); });
  const owner = (/** @type {any} */ app, /** @type {string} */ p, /** @type {unknown} */ body) => app.api(p, { headers: via(IPS.phone), ...(body ? { method: 'POST', body } : {}) });
  return { ...apps, dirs, link, owner };
}

test('devices: found on the tailnet, added on both sides, used at once, and removed', async (t) => {
  const { laptop, desktop, dirs, owner } = await strangers(t);
  const names = async (/** @type {any} */ app) => (await owner(app, '/api/computers')).data.computers.map((/** @type {any} */ c) => c.name);

  assert.deepEqual((await owner(laptop, '/api/computers/found')).data.found, [
    { host: 'desktop.example.ts.net', name: 'desktop', jarvis: true },
    { host: 'nojarvis.example.ts.net', name: 'nojarvis', jarvis: false },
  ], 'no phones, no guests, nothing that is off');

  assert.deepEqual((await owner(laptop, '/api/computers/add', { host: 'desktop.example.ts.net' })).data, { name: 'Desktop', saved: true });
  assert.deepEqual(await names(laptop), ['Laptop', 'Desktop']);
  assert.deepEqual(await names(desktop), ['Desktop', 'Laptop'], 'the other side knows this one too');
  assert.deepEqual(saved(dirs.laptop).computers.others, [{ name: 'Desktop', url: 'https://desktop.example.ts.net' }]);
  assert.equal(saved(dirs.desktop).deletePin, 'keep-me');
  assert.equal((await owner(laptop, '/api/computers/desktop/torrents')).status, 502, 'reached: only its qBittorrent is missing here');
  assert.deepEqual((await owner(laptop, '/api/computers/found')).data.found.map((/** @type {any} */ f) => f.name), ['nojarvis']);

  await owner(laptop, '/api/computers/add', { host: 'desktop.example.ts.net' });
  assert.deepEqual(await names(desktop), ['Desktop', 'Laptop'], 'adding twice changes nothing');

  assert.deepEqual((await owner(laptop, '/api/computers/forget', { id: 'desktop' })).data, { name: 'Desktop', told: true, saved: true });
  assert.deepEqual(await names(laptop), []);
  assert.deepEqual(await names(desktop), []);
  assert.equal(saved(dirs.laptop).deletePin, 'keep-me');
});

test('devices: a new computer adds itself, the way the setup script asks', async (t) => {
  const { laptop, desktop, owner } = await strangers(t);
  assert.equal((await owner(laptop, '/api/computers/found')).data.self, 'laptop.example.ts.net', 'the page puts this in the setup command');
  // curl on the new computer itself: no Tailscale headers, no Origin.
  const res = await desktop.api('/api/computers/add', { method: 'POST', body: { host: 'laptop.example.ts.net' } });
  assert.deepEqual(res.data, { name: 'Laptop', saved: true });
  assert.deepEqual((await owner(laptop, '/api/computers')).data.computers.map((/** @type {any} */ c) => c.name), ['Laptop', 'Desktop']);
});

test('devices: one that is off can still be removed here', async (t) => {
  const { laptop, desktop, link, owner } = await strangers(t);
  await owner(laptop, '/api/computers/add', { host: 'desktop.example.ts.net' });
  link.on = false;
  assert.equal((await owner(laptop, '/api/computers/forget', { id: 'desktop' })).data.told, false);
  assert.deepEqual((await owner(laptop, '/api/computers')).data.computers, []);
  assert.equal((await owner(desktop, '/api/computers')).data.computers.length, 2, 'the other side still has it');
});

test('devices: nothing is saved when the other side cannot be paired with', async (t) => {
  const { laptop, dirs, link, owner } = await strangers(t);
  link.old = true;
  const old = await owner(laptop, '/api/computers/add', { host: 'desktop.example.ts.net' });
  assert.equal(old.status, 409);
  assert.match(old.data.error, /older Jarvis/);
  for (const host of ['evil.example.com', 'guest.example.ts.net', 'phone', undefined]) {
    assert.equal((await owner(laptop, '/api/computers/add', { host })).status, 404, String(host));
  }
  assert.equal(saved(dirs.laptop).computers, undefined);
});

test('devices: a machine can add only itself, and only as the owner', async (t) => {
  const { desktop, owner } = await strangers(t);
  const pair = (/** @type {string} */ url, /** @type {Record<string, string>} */ headers) => desktop.api('/api/computers/pair', { method: 'POST', headers, body: { name: 'X', url } });
  const LAPTOP = 'https://laptop.example.ts.net';
  assert.equal((await pair(LAPTOP, via(IPS.phone))).status, 403, 'another machine');
  assert.equal((await pair(LAPTOP, via(IPS.laptop, 'kid@example.com'))).status, 403, 'a member');
  assert.equal((await pair(LAPTOP, { ...via(IPS.laptop), 'sec-fetch-site': 'same-origin' })).status, 403, 'a browser');
  assert.equal((await pair(LAPTOP, {})).status, 403, 'a program on this computer');
  assert.equal((await pair('http://laptop.example.ts.net', via(IPS.laptop))).status, 403, 'not https');
  assert.equal((await desktop.api('/api/computers/unpair', { method: 'POST', headers: via(IPS.laptop), body: {} })).status, 403);
  for (const p of ['/api/computers/add', '/api/computers/forget']) {
    assert.equal((await desktop.api(p, { method: 'POST', headers: via(IPS.phone, 'kid@example.com'), body: {} })).status, 403, p);
  }
  assert.equal((await desktop.api('/api/computers/found', { headers: via(IPS.phone, 'kid@example.com') })).status, 403);
  assert.deepEqual((await owner(desktop, '/api/computers')).data.computers, []);
});

test('tailnet: tagged and shared machines are not the owner\'s', () => {
  const { computers } = parseStatus(JSON.stringify({ Self: peer('me'), Peer: { a: peer('mine'), b: peer('tagged', { Tags: ['tag:x'] }), c: peer('shared', { ShareeNode: true }) } }));
  assert.deepEqual(computers.map((c) => c.name), ['mine']);
});
