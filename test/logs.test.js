'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLogTail, redact } = require('../src/logger');
const { startApp } = require('./helpers');

test('log tail: newest lines last, warnings filter, a cut first line dropped, missing file is empty', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-logs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'jarvis.log');
  const lines = [];
  for (let i = 0; i < 3000; i++) lines.push(`2026-12-19T10:00:00.000Z ${i % 10 === 0 ? 'WARN ' : 'INFO '} line ${i} ${'x'.repeat(80)}`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);

  const tail = await readLogTail(file, { lines: 5 });
  assert.equal(tail.length, 5);
  assert.match(tail[4], / line 2999 /);
  const warnings = await readLogTail(file, { lines: 3, warningsOnly: true });
  assert.deepEqual(warnings.map((l) => l.match(/ line (\d+) /)?.[1]), ['2970', '2980', '2990']);
  const whole = await readLogTail(file, { lines: 5000 });
  assert.ok(whole.length < 3000, 'only the end of a large file is read');
  assert.match(whole[0], /^2026-/, 'no half line at the start');
  assert.deepEqual(await readLogTail(path.join(dir, 'none.log'), { lines: 5 }), []);
});

test('redact: query tokens and authorization headers', () => {
  const key = 'ab'.repeat(16);
  assert.equal(redact(`GET /x?apikey=${key}&a=1`), 'GET /x?apikey=[redacted]&a=1');
  assert.equal(redact(`http://127.0.0.1:9117/dl/x?jackett_apikey=${key}&path=1`), 'http://127.0.0.1:9117/dl/x?jackett_apikey=[redacted]&path=1');
  assert.equal(redact(`https://tracker.example/get?id=1&passkey=${key}`), 'https://tracker.example/get?id=1&passkey=[redacted]');
  assert.equal(redact(`token=${key}`), `token=${key}`, 'only as a query parameter');
  assert.equal(redact(`url /y?token=${key}`), 'url /y?token=[redacted]');
  assert.equal(redact(`Authorization: Bearer ${key}`), 'Authorization: Bearer [redacted]');
});

test('logs route: the newest lines, capped, for the owner', async (t) => {
  const app = await startApp();
  t.after(app.close);
  fs.mkdirSync(path.dirname(app.config.logFile), { recursive: true });
  fs.appendFileSync(app.config.logFile, '2026-12-19T10:00:00.000Z ERROR something broke\n');
  const res = await app.api('/api/logs?lines=9999&level=warn');
  assert.equal(res.status, 200);
  assert.ok(res.data.lines.some((/** @type {string} */ l) => l.includes('something broke')));
  assert.ok(res.data.lines.length <= 500);
  const pc = await app.api('/api/system');
  assert.equal(pc.status, 200);
  assert.ok(pc.data.memoryTotalGB > 0 && pc.data.cpus > 0);
});

test('log tail: right after the log was rotated, the older file fills it up', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-logs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'jarvis.log');
  fs.writeFileSync(`${file}.1`, 'a\nb\nc\n');
  fs.writeFileSync(file, 'd\n');
  assert.deepEqual(await readLogTail(file, { lines: 3 }), ['b', 'c', 'd']);
});
