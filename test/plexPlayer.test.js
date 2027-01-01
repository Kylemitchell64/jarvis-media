'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addressFacing, deviceAddress } = require('../src/plexPlayer');
const { isAllowed } = require('../src/access');
const { startApp, json, text } = require('./helpers');

const TV = '10.0.0.20';
const OTHER_TV = '10.0.0.30';

const tvPlayer = { machineIdentifier: 'player-tv', address: TV, host: TV };
const otherPlayer = { machineIdentifier: 'player-other', address: OTHER_TV, host: OTHER_TV };
/** The TV's player as a session reports it. */
const session = (/** @type {string} */ state, extra = {}) => ({ ...tvPlayer, local: true, relayed: false, state, ...extra });

const ITEMS = {
  10: { ratingKey: '10', type: 'movie', title: 'Heat', slug: 'heat' },
  20: { ratingKey: '20', type: 'show', title: 'The Wire', slug: 'the-wire' },
  22: { ratingKey: '22', type: 'season', title: 'Season 1', index: 1, parentRatingKey: '20' },
  31: { ratingKey: '31', type: 'episode', title: 'The Target', grandparentTitle: 'The Wire', grandparentRatingKey: '20', parentIndex: 1, index: 2 },
  40: { ratingKey: '40', type: 'movie', title: 'Home Video' },
};

/**
 * A stand-in Plex. `clients` and `sessions` are asked for each poll, numbered from 1.
 * @param {{ clients?: (poll: number) => object[], sessions?: (poll: number) => object[], command?: () => number }} [script]
 */
async function standIn({ clients = () => [tvPlayer], sessions = () => [], command = () => 200 } = {}) {
  let clientPolls = 0;
  let sessionPolls = 0;
  const app = await startApp({
    upstream: (call) => {
      if (call.url.port !== '32400') return undefined;
      const p = call.url.pathname;
      if (p === '/identity') return json({ MediaContainer: { machineIdentifier: 'machine-1' } });
      if (p === '/clients') return json({ MediaContainer: { Server: clients(++clientPolls) } });
      if (p === '/status/sessions') return json({ MediaContainer: { Metadata: sessions(++sessionPolls) } });
      if (p.startsWith('/player/')) return text('', command());
      const item = /^\/library\/metadata\/(\d+)$/.exec(p);
      if (item) return ITEMS[item[1]] ? json({ MediaContainer: { Metadata: [ITEMS[item[1]]] } }) : text('', 404);
      if (/allLeaves$/.test(p)) return json({ MediaContainer: { Metadata: [ITEMS[31]] } });
      return undefined;
    },
  });
  const show = (/** @type {string} */ key, addresses = [TV]) => app.api('/api/plex/show', { method: 'POST', body: { key, addresses } });
  const commands = () => app.calls.filter((c) => c.url.pathname.startsWith('/player/'));
  const polls = () => clientPolls;
  return { app, show, commands, polls };
}

test('a player that appears late is taken to the title, and nothing is played', async (t) => {
  const { app, show, commands, polls } = await standIn({ clients: (poll) => (poll < 6 ? [otherPlayer] : [otherPlayer, tvPlayer]) });
  t.after(app.close);
  assert.deepEqual((await show('10')).data, { opened: true, how: 'shown' });
  assert.ok(polls() >= 6);
  const [sent, ...more] = commands();
  assert.equal(more.length, 0);
  assert.equal(sent.url.pathname, '/player/mirror/details');
  assert.equal(sent.headers['X-Plex-Target-Client-Identifier'], 'player-tv');
  assert.equal(sent.url.searchParams.get('key'), '/library/metadata/10');
  assert.equal(sent.url.searchParams.get('machineIdentifier'), 'machine-1');
});

test('a player that never appears is reported, and nothing is sent anywhere else', async (t) => {
  const { app, show, commands } = await standIn({ clients: () => [otherPlayer] });
  t.after(app.close);
  const { data } = await show('31');
  assert.equal(data.opened, false);
  assert.equal(data.reason, 'not-found');
  assert.match(data.message, /^Could not open The Wire: The Target in Plex/);
  assert.equal(commands().length, 0);
});

test('two players that could be the TV: neither is commanded', async (t) => {
  const { app, show, commands } = await standIn({ clients: () => [tvPlayer, { ...tvPlayer, machineIdentifier: 'player-second' }] });
  t.after(app.close);
  assert.equal((await show('10')).data.reason, 'unclear');
  assert.equal(commands().length, 0);
});

test('a title the link already plays is left alone', async (t) => {
  const { app, show, commands } = await standIn({ sessions: () => [{ ratingKey: '31', grandparentRatingKey: '20', Player: session('playing') }] });
  t.after(app.close);
  assert.deepEqual((await show('20')).data, { opened: true, how: 'playing' });
  assert.equal(commands().length, 0);
});

test('a player paused on something else is stopped, then taken to the title', async (t) => {
  const { app, show, commands } = await standIn({ clients: () => [], sessions: () => [{ ratingKey: '99', Player: session('paused') }] });
  t.after(app.close);
  assert.equal((await show('10')).data.how, 'shown');
  assert.deepEqual(commands().map((c) => c.url.pathname), ['/player/playback/stop', '/player/mirror/details']);
});

test('a player that is playing something else is left alone', async (t) => {
  for (const state of ['playing', 'buffering']) {
    const { app, show, commands } = await standIn({ sessions: () => [{ ratingKey: '99', Player: session(state) }] });
    t.after(app.close);
    const { data } = await show('10');
    assert.equal(data.reason, 'busy');
    assert.match(data.message, /something is playing on that TV$/);
    assert.equal(commands().length, 0);
  }
});

test('a remote or relayed player is ignored, whatever address it reports', async (t) => {
  for (const extra of [{ local: false }, { relayed: true }]) {
    const { app, show, commands } = await standIn({ clients: () => [], sessions: () => [{ ratingKey: '99', Player: session('paused', extra) }] });
    t.after(app.close);
    assert.equal((await show('10')).data.reason, 'not-found');
    assert.equal(commands().length, 0);
  }
});

test('a public address is refused', async (t) => {
  const { app, show, commands } = await standIn();
  t.after(app.close);
  for (const address of ['203.0.113.9', '::ffff:203.0.113.9']) {
    assert.equal((await show('10', [TV, address])).status, 400);
  }
  assert.equal(commands().length, 0);
});

test('a sign-in Plex rejects is reported as one', async (t) => {
  const app = await startApp({ upstream: (call) => (call.url.port === '32400' ? text('', 401) : undefined) });
  t.after(app.close);
  assert.match((await app.api('/api/plex/playable/10')).data.error, /Sign in to Plex on the PC again/);
});

test('a player that refuses the command is reported', async (t) => {
  const { app, show } = await standIn({ command: () => 404 });
  t.after(app.close);
  assert.equal((await show('10')).data.reason, 'refused');
});

test('a key this server does not have, or a bad request, sends no command', async (t) => {
  const { app, show, commands } = await standIn();
  t.after(app.close);
  assert.equal((await show('999')).status, 404);
  assert.equal((await show('10/x')).status, 400);
  assert.equal((await show('10', ['not an address'])).status, 400);
  assert.equal((await app.api('/api/plex/playable/999')).status, 404);
  assert.equal(commands().length, 0);
});

test('playable gives the server\'s id and the page the phone app opens', async (t) => {
  const { app } = await standIn();
  t.after(app.close);
  const get = async (/** @type {number} */ key) => (await app.api(`/api/plex/playable/${key}`)).data;
  assert.deepEqual(await get(10), { key: '10', type: 'movie', machineId: 'machine-1', watch: 'movie/heat' });
  assert.equal((await get(20)).watch, 'show/the-wire');
  assert.equal((await get(22)).watch, 'show/the-wire/season/1');
  assert.equal((await get(31)).watch, 'show/the-wire/season/1/episode/2');
  assert.equal((await get(40)).watch, '');
});

test('family members may ask for a title on a TV; agents may not', () => {
  assert.equal(isAllowed('member', 'POST', '/plex/show'), true);
  assert.equal(isAllowed('agent', 'POST', '/plex/show'), false);
});

test('addresses: loopback identifies no device, and the server answers from the player\'s network', () => {
  assert.equal(deviceAddress('::ffff:127.0.0.1'), '');
  assert.equal(deviceAddress('::ffff:10.0.0.20'), TV);
  const nic = (/** @type {string} */ address) => [{ family: 'IPv4', internal: false, address, netmask: '255.255.255.0' }];
  const interfaces = /** @type {any} */ ({ a: nic('198.51.100.5'), b: nic('10.0.0.5') });
  assert.equal(addressFacing(TV, interfaces), '10.0.0.5');
  assert.equal(addressFacing('203.0.113.9', interfaces), '');
});
