'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNotifications } = require('../src/notifications');

test('notifications: an alert keeps its short summary beside the message; plain ones have none', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-notif-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notifier = createNotifications({ file: path.join(dir, 'notifications.json') });
  await notifier.send('The drive reports Predictive Failure. Back up now.', { level: 'warning', audience: 'owner', summary: `A drive may be failing${'!'.repeat(200)}` });
  await notifier.send('Downloaded: Heat');
  const owner = /** @type {any} */ ({ id: 'o', role: 'owner' });
  const { items } = await notifier.list(owner);
  const alert = items.find((/** @type {any} */ n) => n.level === 'warning');
  assert.ok(alert.summary.startsWith('A drive may be failing'));
  assert.ok(alert.summary.length <= 80);
  assert.equal(items.find((/** @type {any} */ n) => n.level === 'info').summary, undefined);
});

test('notifications: two readers at the start do not undo each other', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-notes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'n.json');
  fs.writeFileSync(file, JSON.stringify({ items: [], readUpTo: {}, nextId: 1 }));
  const notes = createNotifications({ file });
  await Promise.all(['a', 'b', 'c', 'd'].map((m) => notes.send(m)));
  const owner = /** @type {any} */ ({ id: 'o', role: 'owner' });
  assert.deepEqual((await notes.list(owner)).items.map((n) => n.message).sort(), ['a', 'b', 'c', 'd']);
  await notes.close();
});
