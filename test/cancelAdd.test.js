'use strict';

// Cancelling a show that is being added season by season.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, json, text, plexFixture, plexHandler } = require('./helpers');

const SHOW = 'Paper Satellites';
const ID = 1438;
const hashFor = (/** @type {number} */ season) => String(season).repeat(40);

function gate() {
  let open = () => {};
  const shut = new Promise((resolve) => { open = () => resolve(undefined); });
  return { shut, open: () => open() };
}

/** @param {() => boolean} done */
async function until(done) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done(), 'it happened');
}

/**
 * A qBittorrent with one release per season. `hold` stops the search or the add
 * of one season until it is opened.
 * @param {import('node:test').TestContext} t
 * @param {{ env?: Record<string, string>, hold?: { search?: number, add?: number } }} [options]
 */
async function setup(t, { env, hold = {} } = {}) {
  /** @type {number[]} */
  const searched = [];
  /** @type {number[]} */
  const added = [];
  const held = gate();
  let waiting = false;
  const wait = async () => { waiting = true; await held.shut; };
  const fixture = plexFixture();
  const plex = plexHandler(fixture);
  const app = await startApp({
    env,
    upstream: (call) => {
      if (call.url.port === '32400') return call.method === 'DELETE' ? text('') : plex(call);
      if (call.url.port !== '8080') return undefined;
      const route = call.url.pathname.replace('/api/v2/', '');
      if (route === 'auth/login') return text('Ok.', 200, { 'set-cookie': 'SID=abc; HttpOnly' });
      if (route === 'search/start') {
        searched.push(Number(/S(\d\d)/.exec(new URLSearchParams(call.body).get('pattern') || '')?.[1]));
        return json({ id: 5 });
      }
      if (route === 'search/status') return json([{ status: 'Stopped' }]);
      if (route === 'search/results') {
        const season = searched[searched.length - 1];
        const result = json({ results: [{ fileName: `${SHOW} S0${season} 1080p WEB-DL`, fileSize: 3e9, nbSeeders: 50, fileUrl: `magnet:?xt=urn:btih:${hashFor(season)}` }] });
        return hold.search === season ? wait().then(() => result) : result;
      }
      if (route === 'torrents/add') {
        const season = Number(/btih:(\d)/.exec(new URLSearchParams(call.body).get('urls') || '')?.[1]);
        const done = () => { added.push(season); return text('Ok.'); };
        return hold.add === season ? wait().then(done) : done();
      }
      if (route === 'torrents/info') return json(added.map((season) => ({ hash: hashFor(season), progress: 0, state: 'downloading' })));
      if (route === 'torrents/files') return json([]);
      if (route === 'torrents/stop' || route === 'torrents/delete') return text('Ok.');
      return undefined;
    },
  });
  t.after(() => { held.open(); return app.close(); });
  const start = (/** @type {Record<string, string>} */ headers = {}) => app.api('/api/library/catchup', {
    method: 'POST',
    headers: { 'x-requested-with': 'jarvis', ...headers },
    body: { tmdbId: ID, title: SHOW, seasons: [1, 2, 3].map((season) => ({ season, missing: [1, 2, 3] })) },
  });
  const status = async () => (await app.api(`/api/library/catchup/${ID}`)).data;
  const cancel = (/** @type {Record<string, string>} */ headers = {}) => app.api(`/api/library/catchup/${ID}`, { method: 'DELETE', headers: { 'x-requested-with': 'jarvis', ...headers } });
  const running = async () => (await app.api('/api/library/catchup')).data;
  return { app, searched, added, release: held.open, isWaiting: () => waiting, start, status, cancel, running };
}

/** Let the job run on, if it still would. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test('cancel during a search: nothing is added', async (t) => {
  const s = await setup(t, { hold: { search: 1 } });
  await s.start();
  await until(s.isWaiting);
  assert.deepEqual((await s.running()).map((/** @type {any} */ j) => [j.title, j.season, j.seasons]), [[SHOW, 1, 3]]);
  const res = await s.cancel();
  assert.equal(res.data.message, 'Cancelled. Nothing had been added.');
  assert.deepEqual(await s.running(), []);
  s.release();
  await settle();
  assert.deepEqual(s.added, []);
  assert.deepEqual(s.searched, [1]);
});

test('cancel between seasons: what was added stays, the rest is not', async (t) => {
  const s = await setup(t, { hold: { search: 2 } });
  await s.start();
  await until(s.isWaiting);
  const res = await s.cancel();
  assert.equal(res.data.message, 'Cancelled. 1 of 3 seasons had been added; downloads already started stay.');
  s.release();
  await settle();
  assert.deepEqual(s.added, [1]);
  assert.deepEqual(s.searched, [1, 2]);
});

test('cancel while a season is being added: it is counted before the answer', async (t) => {
  const s = await setup(t, { hold: { add: 1 } });
  await s.start();
  await until(s.isWaiting);
  const answer = s.cancel();
  await settle();
  s.release();
  assert.match((await answer).data.message, /^Cancelled\. 1 of 3 seasons/);
  await settle();
  assert.deepEqual(s.added, [1]);
  assert.deepEqual(s.searched, [1]);
});

test('cancel after the end is harmless', async (t) => {
  const s = await setup(t);
  await s.start();
  await until(() => s.added.length === 3);
  await settle();
  const res = await s.cancel();
  assert.equal(res.data.cancelled, false);
  assert.equal((await s.status()).message, 'Added 3 downloads.');
});

test('a family member can neither cancel nor list the shows being added', async (t) => {
  const serve = (/** @type {string} */ login) => ({ 'tailscale-user-login': login, 'x-forwarded-for': '100.64.0.9', 'x-forwarded-proto': 'https' });
  const owner = serve('owner@example.com');
  const member = serve('kid@example.com');
  const s = await setup(t, {
    env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' },
    hold: { search: 1 },
  });
  assert.equal((await s.start(owner)).status, 202);
  await until(s.isWaiting);
  assert.equal((await s.cancel(member)).status, 403);
  assert.equal((await s.app.api('/api/library/catchup', { headers: member })).status, 403);
  assert.equal((await s.cancel(owner)).status, 200);
});

for (const [what, act] of /** @type {[string, (s: Awaited<ReturnType<typeof setup>>) => Promise<{ status: number }>][]} */ ([
  ['pausing', (s) => s.app.api('/api/qbt/pause', { method: 'POST', body: { hash: hashFor(1) } })],
  ['removing', (s) => s.app.api('/api/qbt/remove', { method: 'POST', body: { hash: hashFor(1), confirmPartial: true } })],
  ['deleting', (s) => s.app.api('/api/qbt/delete', { method: 'POST', body: { hash: hashFor(1), pin: '4321' } })],
])) {
  test(`${what} a download the job added cancels the rest`, async (t) => {
    const s = await setup(t, { hold: { search: 2 } });
    await s.start();
    await until(s.isWaiting);
    assert.equal((await act(s)).status, 200);
    s.release();
    await settle();
    assert.match((await s.status()).message, /^Cancelled because one of its downloads was stopped or deleted\. 1 of 3/);
    assert.deepEqual(s.added, [1]);
  });
}

test('deleting the show from the library cancels the rest', async (t) => {
  const s = await setup(t, { hold: { search: 2 } });
  await s.start();
  await until(s.isWaiting);
  assert.equal((await s.app.api('/api/plex/delete', { method: 'POST', body: { key: '22', pin: '4321' } })).status, 200);
  s.release();
  await settle();
  assert.match((await s.status()).message, /^Cancelled because the show was deleted\./);
  assert.deepEqual(s.added, [1]);
});
