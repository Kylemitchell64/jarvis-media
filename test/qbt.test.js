'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createQbt } = require('../src/qbt');

/**
 * qBittorrent with the localhost bypass: a request without a session it knows
 * is answered anyway, in a new session. Searches belong to the session that started them.
 */
function fakeQbittorrent() {
  let made = 0;
  /** @type {Map<string, Set<number>>} */
  let sessions = new Map();
  /** @param {string} url @param {any} [options] */
  const request = async (url, options = {}) => {
    let sid = String(options.headers?.Cookie || '').replace(/^SID=/, '');
    /** @type {Record<string, string>} */
    const headers = {};
    if (!sessions.has(sid)) {
      sid = `s${++made}`;
      sessions.set(sid, new Set());
      headers['set-cookie'] = `SID=${sid}; HttpOnly; path=/`;
    }
    const searches = /** @type {Set<number>} */ (sessions.get(sid));
    if (url.endsWith('/auth/login')) return new Response('Ok.', { headers });
    if (url.endsWith('/search/start')) {
      searches.add(7);
      return new Response('{"id":7}', { headers });
    }
    return searches.has(7) ? new Response('{"results":[]}', { headers }) : new Response('Not Found', { status: 404, headers });
  };
  return { request, restart: () => { sessions = new Map(); }, made: () => made };
}

test('a search still works after qBittorrent restarts', async () => {
  const fake = fakeQbittorrent();
  const qbt = createQbt({ baseUrl: 'http://qbt', request: fake.request });
  await qbt.call('/api/v2/search/start');
  fake.restart();
  assert.deepEqual(await qbt.call('/api/v2/search/start'), { id: 7 });
  assert.deepEqual(await qbt.call('/api/v2/search/results?id=7'), { results: [] });
});

test('calls answered at the same time after a restart settle on one session', async () => {
  const fake = fakeQbittorrent();
  const qbt = createQbt({ baseUrl: 'http://qbt', request: fake.request });
  await qbt.call('/api/v2/search/start');
  fake.restart();
  await Promise.all([qbt.call('/api/v2/torrents/info'), qbt.call('/api/v2/torrents/info')]);
  const made = fake.made();
  await qbt.call('/api/v2/search/start');
  assert.deepEqual(await qbt.call('/api/v2/search/results?id=7'), { results: [] });
  assert.equal(fake.made(), made, 'no further sessions');
});
