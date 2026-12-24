'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createVpnCheck, traceThroughProxy } = require('../src/vpn');

test('vpn: on only when traffic really leaves through WARP; checked at most once a minute', async () => {
  let time = 0;
  let answer = 'fl=1\nwarp=on\ngateway=off\n';
  let calls = 0;
  const vpn = createVpnCheck({ configured: true, now: () => time, trace: async () => { calls += 1; if (answer === 'down') throw new Error('refused'); return answer; } });
  assert.equal((await vpn.status()).state, 'on');
  answer = 'fl=1\nwarp=off\n';
  assert.equal((await vpn.status()).state, 'on', 'cached for a minute');
  time = 61 * 1000;
  assert.equal((await vpn.status()).state, 'off', 'warp=off means the tunnel is not doing its job');
  answer = 'down';
  time = 130 * 1000;
  assert.equal((await vpn.status()).state, 'off');
  assert.equal(calls, 3);
});

test('vpn: without the tunnel in the stack there is no dot', async () => {
  const vpn = createVpnCheck({ configured: false, trace: async () => { throw new Error('never called'); } });
  assert.equal((await vpn.status()).state, 'unconfigured');
});

test('vpn: a tunnel that closes the connection without a word is an answer too', async (t) => {
  const proxy = net.createServer((socket) => { socket.once('data', () => socket.end()); });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => proxy.close());
  await assert.rejects(traceThroughProxy(/** @type {net.AddressInfo} */ (proxy.address()).port), /closed the connection/);
});
