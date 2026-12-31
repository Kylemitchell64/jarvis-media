'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers');
const { createRestart } = require('../src/restart');

const soon = () => new Promise((resolve) => { setTimeout(resolve, 20); });

/** @param {any} [options] */
function setUp(options = {}) {
  const s = { ran: /** @type {string[]} */ ([]), ended: 0, reboot: 'yes' };
  const it = createRestart({
    name: 'Den', idle: async () => true, platform: 'linux', supervised: true, waitMs: 1, end: () => { s.ended += 1; },
    run: async (file, args) => { s.ran.push([file, ...args].join(' ')); return args.includes('CanReboot') ? `s "${s.reboot}"\n` : ''; },
    ...options,
  });
  return { s, it };
}

test('restart: Jarvis ends itself, once, when something starts it again', async () => {
  const { s, it } = setUp();
  assert.deepEqual(await it.status(), { name: 'Den', jarvis: true, computer: true, watching: false, needsSignIn: false });
  await it.restart('jarvis');
  await assert.rejects(it.restart('jarvis'), /already/);
  await soon();
  assert.equal(s.ended, 1);
  await assert.rejects(setUp({ supervised: false }).it.restart('jarvis'), /Nothing would start/);
});

test('restart: the computer, only where that is allowed, with fixed commands', async () => {
  const { s, it } = setUp();
  await it.restart('computer');
  await soon();
  assert.deepEqual([s.ran.at(-1), s.ended], ['systemctl reboot', 0]);
  const not = setUp();
  not.s.reboot = 'challenge';
  assert.equal((await not.it.status()).computer, false);
  await assert.rejects(not.it.restart('computer'), /may not/);
  const windows = setUp({ platform: 'win32', idle: async () => false });
  assert.deepEqual(await windows.it.status(), { name: 'Den', jarvis: true, computer: true, watching: true, needsSignIn: true });
  await windows.it.restart('computer');
  await soon();
  assert.deepEqual(windows.s.ran, ['shutdown.exe /r /t 5']);
  await assert.rejects(windows.it.restart('; rm -rf /'), /what to restart/);
});

test('restart: only for the owner', async (t) => {
  let ended = 0;
  const app = await startApp({
    env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' },
    restartOptions: { supervised: true, platform: 'linux', waitMs: 1, end: () => { ended += 1; }, run: async () => '' },
  });
  t.after(app.close);
  const as = (/** @type {string} */ login) => ({ method: 'POST', body: { what: 'jarvis' }, headers: { 'x-forwarded-for': '100.64.0.9', 'tailscale-user-login': login } });
  assert.equal((await app.api('/api/restart', as('friend@example.com'))).status, 403);
  await soon();
  assert.equal(ended, 0);
  assert.equal((await app.api('/api/restart', as('owner@example.com'))).status, 202);
  await soon();
  assert.equal(ended, 1);
});
