'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isSafeTorrentLink } = require('../src/linkSafety');
const { PinGuard } = require('../src/pinGuard');
const { isPluginName } = require('../src/python');

test('torrent links: only magnets and public http(s) addresses reach qBittorrent', () => {
  const ok = [
    'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Movie',
    'magnet:?xt=urn:btmh:1220abcdef&dn=v2',
    'https://example.org/download/file.torrent',
    'http://203.0.113.9/file.torrent',
  ];
  const refused = [
    '\\\\attacker\\share\\x.torrent', // network path: leaks Windows credentials
    'file:///C:/Windows/win.ini',
    'C:\\Users\\someone\\x.torrent',
    'http://192.168.1.1/admin',
    'http://10.0.0.5/x.torrent',
    'http://127.0.0.1:32400/',
    'http://localhost:8080/api/v2/app/shutdown',
    'http://[::1]/x',
    'http://169.254.169.254/latest',
    'http://media-pc/x.torrent', // bare name resolves on the home network
    'http://router.lan/x',
    'http://localhost.:8090/x', // the closing dot changes nothing for DNS
    'http://router.lan./x',
    'http://[febf::1]/x', // link-local is fe80 to febf
    'https://example.org/a.torrent\nhttps://example.org/b.torrent', // smuggled second link
    'magnet:?dn=no-hash',
    'ftp://example.org/x',
    '',
  ];
  for (const link of ok) assert.equal(isSafeTorrentLink(link), true, link);
  for (const link of refused) assert.equal(isSafeTorrentLink(link), false, link);
});

test('delete PIN: one device guessing locks only itself; many devices hit a shared ceiling', () => {
  let clock = 0;
  const guard = new PinGuard({ pin: '2468', now: () => clock });
  for (let i = 0; i < 5; i++) assert.equal(guard.check('0000', 'attacker').ok, false);
  assert.equal(guard.check('2468', 'attacker').status, 429, 'the guessing device is locked out');
  assert.equal(guard.check('2468', 'owner-phone').ok, true, 'other devices can still delete');

  for (let d = 0; d < 3; d++) for (let i = 0; i < 5; i++) guard.check('1111', `device-${d}`);
  assert.equal(guard.check('2468', 'owner-phone').status, 429, '20 wrong guesses across devices lock everyone');
  clock += 16 * 60 * 1000;
  assert.equal(guard.check('2468', 'owner-phone').ok, true, 'the lock lifts after the window');
});

test('plugin names: plain module names only (no paths or options reach Python)', () => {
  for (const name of ['examplesite', 'example_site', 'site2']) assert.equal(isPluginName(name), true);
  for (const name of ['../evil', 'a b', '--help', 'x'.repeat(41), '', 5]) assert.equal(isPluginName(name), false);
});
