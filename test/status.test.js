'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { statusLine } = require('../public/status');

const ALL_OK = { tmdb: 'ok', plex: 'ok', qbt: 'ok', jellyfin: 'unconfigured' };

test('status line: nothing while everything answers or is not set up', () => {
  assert.equal(statusLine({ services: ALL_OK, tunnel: 'on', computers: [{ id: 'this', name: 'Here', online: true }] }).text, '');
  assert.equal(statusLine({}).text, '');
});

test('status line: says what is down and what still works', () => {
  const line = statusLine({ services: { ...ALL_OK, plex: 'down' }, tunnel: 'on' });
  assert.equal(line.text, 'Down: Plex. Still working: search, downloads, My List.');
  assert.equal(line.here, true);
});

test('status line: a downed tunnel stops downloads, another computer is not this one', () => {
  assert.equal(statusLine({ services: ALL_OK, tunnel: 'off' }).text, 'Down: the download tunnel. Still working: Plex, search, My List.');
  const away = statusLine({ services: ALL_OK, computers: [{ id: 'desk', name: 'Desk', online: false }] });
  assert.match(away.text, /^Down: Desk\./);
  assert.equal(away.here, false);
});

test('status line: closed stays closed until the state changes', () => {
  const down = { services: { ...ALL_OK, qbt: 'down' } };
  assert.equal(statusLine(down, ['qbt']).text, '');
  // Health not asked yet: that is not "working again".
  assert.deepEqual(statusLine({}, ['qbt']).closed, ['qbt']);
  assert.deepEqual(statusLine({ services: ALL_OK }, ['qbt']).closed, []);
  assert.match(statusLine({ services: { ...down.services, plex: 'down' } }, ['qbt']).text, /^Down: Plex, qBittorrent\./);
});
