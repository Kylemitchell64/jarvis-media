'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { recordCrash, reportCrashes, recentCrashes } = require('../src/crashLog');

const DAY = 24 * 60 * 60 * 1000;

test('crash log: recorded redacted, reported once at the next start, listed by age', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-crash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'crashes.jsonl');
  const key = 'ab'.repeat(16);
  recordCrash(file, new Error('old one'), () => 0);
  recordCrash(file, new Error(`fetch failed /x?api_key=${key}\nsecond line`), () => 40 * DAY);
  fs.appendFileSync(file, '{"at":"cut sh'); // a line the crash itself cut short

  /** @type {string[]} */
  const sent = [];
  const notifier = { send: async (/** @type {string} */ m) => { sent.push(m); return true; } };
  assert.equal(await reportCrashes(file, notifier), 2);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /2 crashes since the last start\): fetch failed \/x\?api_key=\[redacted\]$/);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(key));
  assert.equal(await reportCrashes(file, notifier), 0, 'not told twice');

  const recent = recentCrashes(file, 30, () => 41 * DAY);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].message, 'fetch failed /x?api_key=[redacted]');
  assert.match(recent[0].where, /crashLog\.test\.js|test/);
});

test('crash log: recording never throws, even with nowhere to write', () => {
  assert.doesNotThrow(() => recordCrash(path.join(os.tmpdir(), 'no-such-dir-jarvis', 'x', 'crashes.jsonl'), 'boom'));
});
