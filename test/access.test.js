'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { startApp, json, decodeQrSvg } = require('./helpers');
const { loadConfig } = require('../src/config');
const { isAllowed } = require('../src/access');

const TAILNET = {
  ACCESS_MODE: 'tailscale',
  ACCESS_OWNERS: 'owner@example.com',
  ACCESS_MEMBERS: '*',
  PUBLIC_URL: 'https://jarvis.example.ts.net',
};
const WRITE = { 'x-requested-with': 'jarvis' };

/** The headers Tailscale Serve adds for a signed-in tailnet user. */
const viaServe = (/** @type {string} */ login, name = 'Someone') => ({
  'x-forwarded-for': '100.101.102.103',
  'tailscale-user-login': login,
  'tailscale-user-name': name,
});
const OWNER = viaServe('owner@example.com', 'Owner');
const MEMBER = viaServe('kid@example.com', 'Kid');

const isTmdb = (/** @type {{ url: URL }} */ call) => call.url.host === 'api.themoviedb.org';

/**
 * A raw request with a chosen Host header (fetch does not allow setting it).
 * @param {string} base
 * @param {string} urlPath
 * @param {string} host
 * @returns {Promise<{ status: number, location?: string }>}
 */
function rawGet(base, urlPath, host) {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: { host } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode || 0, location: res.headers.location });
    });
    req.on('error', reject);
    req.end();
  });
}

test('LAN mode (the default) keeps today\'s behaviour: everyone is the household owner', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const me = (await app.api('/api/me')).data;
  assert.equal(me.role, 'owner');
  assert.equal(me.via, 'lan');
  assert.deepEqual(me.can, { download: true, delete: true, manage: true, watchlist: true, libraryChoice: true, request: false });
  assert.equal(me.access.mode, 'lan');
});

test('tailscale mode: Serve identities get their role, unknown or anonymous ones are refused', async (t) => {
  const app = await startApp({ env: { ...TAILNET, ACCESS_MEMBERS: 'kid@example.com' } });
  t.after(app.close);

  const owner = (await app.api('/api/me', { headers: OWNER })).data;
  assert.equal(owner.role, 'owner');
  assert.equal(owner.name, 'Owner');
  assert.equal(owner.via, 'tailscale');
  assert.equal(owner.tailscaleAccount, 'owner@example.com', 'the owner sees the account new devices sign in with');

  const member = (await app.api('/api/me', { headers: MEMBER })).data;
  assert.equal(member.role, 'member');
  assert.deepEqual(member.can, { download: false, delete: false, manage: false, watchlist: true, libraryChoice: true, request: true });
  assert.equal(member.tailscaleAccount, '', "a member never sees the owner's account");
  assert.equal((await app.api('/api/health', { headers: MEMBER })).data.connect.tailnet, 'example.ts.net');

  const stranger = await app.api('/api/me', { headers: viaServe('stranger@example.com') });
  assert.equal(stranger.status, 403);
  assert.match(stranger.data.error, /not on this server's list/);

  const tagged = await app.api('/api/me', { headers: { 'x-forwarded-for': '100.64.0.9' } });
  assert.equal(tagged.status, 403, 'a tagged device has no user identity');

  const local = (await app.api('/api/me')).data;
  assert.equal(local.role, 'owner', 'someone at the PC itself is the owner (the way in when Tailscale is down)');
  assert.equal(local.via, 'local');
});

test('tailscale mode: names Tailscale DNS gives the PC are accepted; the short name redirects to HTTPS', async (t) => {
  const app = await startApp({ env: TAILNET });
  t.after(app.close);
  assert.equal((await rawGet(app.base, '/api/health', 'jarvis.example.ts.net')).status, 200);
  const redirect = await rawGet(app.base, '/library?x=1', 'jarvis');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.location, 'https://jarvis.example.ts.net/library?x=1');
  assert.equal((await rawGet(app.base, '/api/health', 'jarvis')).status, 200, 'API calls are not redirected');
  assert.equal((await rawGet(app.base, '/', 'evil.example.com')).status, 403, 'DNS rebinding is still refused');

  const lan = await startApp();
  t.after(lan.close);
  assert.equal((await rawGet(lan.base, '/', 'jarvis.example.ts.net')).status, 403, 'LAN mode does not accept tailnet names');
});

test('members can browse and keep their own list, but cannot download, delete or manage', async (t) => {
  const app = await startApp({
    env: TAILNET,
    upstream: (call) => (isTmdb(call) ? json({ results: [] }) : undefined),
  });
  t.after(app.close);

  assert.equal((await app.api('/api/trending/movie', { headers: MEMBER })).status, 200);
  // Every home screen request a member's page makes.
  assert.equal((await app.api('/api/home', { headers: MEMBER })).status, 200);
  assert.notEqual((await app.api('/api/img/poster/abcdefgh1.jpg', { headers: MEMBER })).status, 403);

  const refused = [
    ['POST', '/api/library/add', { link: 'magnet:?xt=urn:btih:abc' }],
    ['POST', '/api/library/search', { query: 'x' }],
    ['POST', '/api/plex/delete', { key: '1', pin: '4321' }],
    ['POST', '/api/qbt/delete', { hash: 'a' }],
    ['PUT', '/api/settings/seeding', { stopSeedingWhenDone: true }],
    ['GET', '/api/stack', undefined],
    ['GET', '/api/audit', undefined],
    ['GET', '/api/access/tokens', undefined],
    ['POST', '/api/notifications/test', {}],
    ['POST', '/api/route-added-later', {}],
  ];
  for (const [method, url, body] of refused) {
    const res = await app.api(String(url), { method: String(method), body, headers: { ...MEMBER, ...WRITE } });
    assert.equal(res.status, 403, `${method} ${url}`);
    assert.equal(res.data.error, 'Only the owner can do that.');
  }

  const item = { title: 'Heat', year: '1995' };
  assert.equal((await app.api('/api/watchlist/movie/949', { method: 'PUT', body: item, headers: { ...MEMBER, ...WRITE } })).status, 200);
  assert.equal((await app.api('/api/watchlist', { headers: MEMBER })).data.items.length, 1);
  assert.equal((await app.api('/api/watchlist', { headers: OWNER })).data.items.length, 0, 'each person has their own list');
});

test('the first owner inherits the household list when switching to Tailscale', async (t) => {
  const lan = await startApp();
  await lan.api('/api/watchlist/movie/949', { method: 'PUT', body: { title: 'Heat' }, headers: WRITE });
  await lan.close({ keepFiles: true });

  const app = await startApp({ env: TAILNET, rootDir: lan.rootDir });
  t.after(app.close);
  assert.deepEqual((await app.api('/api/watchlist', { headers: OWNER })).data.items.map((/** @type {any} */ i) => i.title), ['Heat']);
  assert.deepEqual((await app.api('/api/watchlist', { headers: MEMBER })).data.items, []);
});

test('the Connect QR codes: the owner and members get them, others do not, and only the configured address is encoded', async (t) => {
  const app = await startApp({ env: { ...TAILNET, ACCESS_MEMBERS: 'kid@example.com', PUBLIC_URL: 'https://jarvis.example.ts.net' } });
  t.after(app.close);
  const codes = { jarvis: 'https://jarvis.example.ts.net', tailscale: 'https://tailscale.com/download' };

  for (const headers of [OWNER, MEMBER]) {
    for (const [target, text] of Object.entries(codes)) {
      const res = await app.api(`/api/connect/qr/${target}`, { headers });
      assert.equal(res.status, 200, target);
      assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
      assert.equal(decodeQrSvg(res.data).data, text, `${target} decodes to its address`);
    }
  }

  // The text comes from the config: a request cannot choose it.
  const injected = await app.api('/api/connect/qr/jarvis?text=https://evil.example.com', { headers: MEMBER });
  assert.equal(decodeQrSvg(injected.data).data, codes.jarvis);

  // Only the two codes exist. The owner gets a 404 for anything else, a member a 403.
  assert.equal((await app.api('/api/connect/qr/anything', { headers: OWNER })).status, 404);
  assert.equal((await app.api('/api/connect/qr/anything', { headers: MEMBER })).status, 403);
  assert.equal((await app.api('/api/connect/qr/jarvis', { headers: viaServe('stranger@example.com') })).status, 403);
  assert.equal((await app.api('/api/connect/qr/jarvis', { method: 'POST', body: {}, headers: { ...OWNER, ...WRITE } })).status, 404, 'POST is not a route');

  // An access token reads status only, so it gets no codes.
  const created = await app.api('/api/access/tokens', { method: 'POST', body: { label: 'Status agent' }, headers: { ...OWNER, ...WRITE } });
  const bearer = { authorization: `Bearer ${created.data.token}` };
  assert.equal((await app.api('/api/connect/qr/jarvis', { headers: bearer })).status, 403);

  // No secret shows up in a code.
  for (const target of Object.keys(codes)) {
    const body = String((await app.api(`/api/connect/qr/${target}`, { headers: OWNER })).data);
    for (const secret of ['test-key', '4321', 'plex-secret-token', created.data.token]) {
      assert.ok(!body.includes(secret), target);
    }
  }
});

test('LAN mode: no public address means no Jarvis code (the Connect panel shows the address it is open on)', async (t) => {
  const app = await startApp();
  t.after(app.close);
  assert.equal((await app.api('/api/connect/qr/jarvis')).status, 404);
  assert.equal((await app.api('/api/health')).data.connect.jarvis, '');
});

test('access tokens: read-only, shown once, stored hashed, revocable', async (t) => {
  const app = await startApp({ env: TAILNET });
  t.after(app.close);

  const created = await app.api('/api/access/tokens', { method: 'POST', body: { label: 'Status agent' }, headers: { ...OWNER, ...WRITE } });
  assert.equal(created.status, 201);
  const { token, id } = created.data;
  assert.match(token, /^jm_[A-Za-z0-9_-]{43}$/);

  const stored = fs.readFileSync(path.join(app.rootDir, 'data', 'access-tokens.json'), 'utf8');
  assert.ok(!stored.includes(token), 'only a hash is kept');

  const bearer = { authorization: `Bearer ${token}` };
  const me = (await app.api('/api/me', { headers: bearer })).data;
  assert.equal(me.role, 'agent');
  assert.equal(me.name, 'Status agent');
  assert.equal((await app.api('/api/health', { headers: bearer })).status, 200);
  assert.equal((await app.api('/api/stack', { headers: bearer })).status, 200, 'agents may read operator status');

  const write = await app.api('/api/watchlist/movie/1', { method: 'PUT', body: { title: 'X' }, headers: { ...bearer, ...WRITE } });
  assert.equal(write.status, 403);
  assert.equal(write.data.error, 'Access tokens are read-only.');
  assert.equal((await app.api('/api/access/tokens', { headers: bearer })).status, 403, 'a token cannot list tokens');

  const listed = (await app.api('/api/access/tokens', { headers: OWNER })).data.tokens;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hash, undefined, 'hashes are not handed out either');

  await app.api(`/api/access/tokens/${id}`, { method: 'DELETE', headers: { ...OWNER, ...WRITE } });
  const revoked = await app.api('/api/health', { headers: bearer });
  assert.equal(revoked.status, 401);
  assert.equal((await app.api('/api/health', { headers: { authorization: 'Bearer jm_forged' } })).status, 401);
});

test('audit log: who changed what, without PINs or links', async (t) => {
  const app = await startApp({ env: TAILNET, upstream: () => undefined });
  t.after(app.close);

  await app.api('/api/watchlist/movie/949', { method: 'PUT', body: { title: 'Heat' }, headers: { ...MEMBER, ...WRITE } });
  await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', title: 'Heat', pin: '4321' }, headers: { ...OWNER, ...WRITE } });
  await app.api('/api/library/add', { method: 'POST', body: { link: 'magnet:?xt=urn:btih:secret', title: 'Heat' }, headers: { ...MEMBER, ...WRITE } });
  await app.api('/api/watchlist', { headers: OWNER });

  const entries = (await app.api('/api/audit', { headers: OWNER })).data.entries;
  assert.equal(entries.length, 3, 'reads are not recorded');
  assert.deepEqual(entries.map((/** @type {any} */ e) => [e.user, e.method, e.path, e.status]), [
    ['ts:kid@example.com', 'POST', '/api/library/add', 403],
    ['ts:owner@example.com', 'POST', '/api/plex/delete', entries[1].status],
    ['ts:kid@example.com', 'PUT', '/api/watchlist/movie/949', 200],
  ]);
  const raw = fs.readFileSync(path.join(app.rootDir, 'data', 'audit.log'), 'utf8');
  assert.doesNotMatch(raw, /4321/, 'the PIN is never written');
  assert.doesNotMatch(raw, /magnet/, 'links are never written');
  assert.match(raw, /"title":"Heat"/);
});

test('delete PIN: wrong guesses from one device do not lock out the others', async (t) => {
  const app = await startApp({ env: TAILNET, upstream: () => undefined });
  t.after(app.close);
  const guess = async (/** @type {string} */ ip) => (await app.api('/api/plex/delete', { method: 'POST', body: { key: '10', pin: '0000' }, headers: { ...OWNER, ...WRITE, 'x-forwarded-for': ip } })).status;
  for (let i = 0; i < 5; i++) await guess('100.64.0.1');
  assert.equal(await guess('100.64.0.1'), 429);
  assert.equal(await guess('100.64.0.2'), 403, 'still has its own tries');
});

test('notifications: owner-only messages are hidden from members; read state is per person', async (t) => {
  const app = await startApp({ env: TAILNET });
  t.after(app.close);
  await app.api('/api/notifications/test', { method: 'POST', headers: { ...OWNER, ...WRITE } });
  assert.equal((await app.api('/api/notifications', { headers: OWNER })).data.unread, 1);
  assert.equal((await app.api('/api/notifications', { headers: MEMBER })).data.items.length, 0);
});

test('config: tailscale mode needs an owner and binds to 127.0.0.1', () => {
  assert.throws(() => loadConfig({ ACCESS_MODE: 'tailscale' }), /ACCESS_OWNERS is empty/);
  assert.throws(() => loadConfig({ ...TAILNET, ACCESS_OWNERS: 'not-a-login' }), /not a Tailscale login/);
  assert.throws(() => loadConfig({ ...TAILNET, PUBLIC_URL: 'http://jarvis' }), /PUBLIC_URL/);
  const config = loadConfig({ ...TAILNET, ACCESS_OWNERS: 'Owner@Example.com, second@github' });
  assert.equal(config.listenHost, '127.0.0.1');
  assert.deepEqual(config.accessOwners, ['owner@example.com', 'second@github']);
  assert.equal(config.accessMembers, '*');
  assert.match(loadConfig({ NTFY_TOPIC: 'old' }).warnings.join('\n'), /ntfyTopic is no longer used/);
});

test('about: a member can read the version, commit and uptime the About panel shows', async (t) => {
  const app = await startApp({ env: TAILNET });
  t.after(app.close);

  const health = await app.api('/api/health', { headers: MEMBER });
  assert.equal(health.status, 200);
  assert.equal(health.data.version, 'test', 'the version the server was started with');
  assert.equal(typeof health.data.commit, 'string');
  assert.equal(typeof health.data.uptimeSec, 'number');
});

test('permission rules: anything not listed is owner-only', () => {
  assert.equal(isAllowed('member', 'GET', '/details/movie/1'), true);
  assert.equal(isAllowed('member', 'GET', '/details/movie/1/../../x'), false);
  assert.equal(isAllowed('member', 'HEAD', '/health'), true);
  assert.equal(isAllowed('agent', 'GET', '/watchlist'), false, 'agents have no personal data');
  assert.equal(isAllowed('agent', 'POST', '/notifications/read'), false);
  assert.equal(isAllowed('member', 'GET', '/library/search/1/results'), false);
  assert.equal(isAllowed('owner', 'POST', '/anything'), true);
});

test('requests: a member asks, the owner decides, and only the people involved hear about it', async (t) => {
  const app = await startApp({ env: TAILNET });
  t.after(app.close);
  const OTHER = viaServe('teen@example.com', 'Teen');
  const as = (/** @type {Record<string, string>} */ who, /** @type {string} */ method, /** @type {string} */ url, /** @type {unknown} */ body) =>
    app.api(url, { method, body, headers: { ...who, ...WRITE } });
  const notices = async (/** @type {Record<string, string>} */ who) =>
    (await as(who, 'GET', '/api/notifications')).data.items.map((/** @type {{ message: string }} */ n) => n.message);

  const asked = await as(MEMBER, 'PUT', '/api/requests/movie/550', { title: 'Fight Club', year: '1999', poster_path: '/abcdefgh1.jpg' });
  assert.equal(asked.status, 200);
  assert.equal(asked.data.request.status, 'pending');
  assert.equal((await as(MEMBER, 'PUT', '/api/requests/movie/550', { title: 'Fight Club' })).status, 200, 'asking twice is fine');
  assert.equal((await as(MEMBER, 'PUT', '/api/requests/tv/1', {})).status, 400, 'a new request needs a title');
  assert.deepEqual(await notices(OWNER), ['Kid asked for Fight Club (1999).'], 'the owner hears once');
  assert.deepEqual(await notices(OTHER), [], 'other members do not');

  assert.equal((await as(OTHER, 'GET', '/api/requests')).data.items.length, 0, 'members see only their own');
  assert.equal((await as(OTHER, 'PUT', '/api/requests/movie/550', {})).data.request.askers.length, 2, 'a second ask joins the first');
  const seen = JSON.stringify((await as(OTHER, 'GET', '/api/requests')).data);
  assert.doesNotMatch(seen, /@example\.com/, 'members see names, not each other\'s logins');
  assert.equal((await as(OWNER, 'GET', '/api/requests')).data.items.length, 1);

  assert.equal((await as(MEMBER, 'POST', '/api/requests/movie/550/decision', { approve: true })).status, 403, 'members cannot decide');
  assert.equal((await as(OWNER, 'POST', '/api/requests/movie/550/decision', { approve: 'yes' })).status, 400);
  assert.equal((await as(OWNER, 'POST', '/api/requests/movie/9/decision', { approve: true })).status, 404);
  const decided = await as(OWNER, 'POST', '/api/requests/movie/550/decision', { approve: true });
  assert.equal(decided.data.request.status, 'approved');
  assert.match((await notices(MEMBER))[0], /^Approved: Fight Club \(1999\)/);
  assert.match((await notices(OTHER))[0], /^Approved: Fight Club/);

  assert.deepEqual((await as(OTHER, 'DELETE', '/api/requests/movie/550')).data, { removed: true }, 'taking back an ask');
  assert.equal((await as(MEMBER, 'GET', '/api/requests')).data.items[0].askers.length, 1);
  assert.deepEqual((await as(OWNER, 'DELETE', '/api/requests/movie/550')).data, { removed: true }, 'the owner clears it');
  assert.equal((await as(OWNER, 'GET', '/api/requests')).data.items.length, 0);
});
