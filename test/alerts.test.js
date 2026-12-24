'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAlerts, lasted } = require('../src/alerts');
const { silentLogger } = require('../src/logger');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** Alerts over one rule whose answer the test sets, ticked minute by minute. */
function setup(/** @type {import('node:test').TestContext} */ t, rule = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-alerts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  /** @type {{ at: number, summary: string, message: string, level: string }[]} */
  const sent = [];
  const world = { clock: 10 * 24 * HOUR, answer: /** @type {any} */ ({ problems: [] }), looks: 0 };
  const make = () => createAlerts({
    rules: [{
      id: 'thing', name: 'The thing', ...rule,
      read: async () => {
        world.looks++;
        if (world.answer instanceof Error) throw world.answer;
        return world.answer;
      },
    }],
    notifier: { send: async (message, o) => { sent.push({ at: world.clock, summary: o?.summary || '', message, level: o?.level || '' }); return true; } },
    file: path.join(dir, 'alerts.json'), logger: silentLogger, now: () => world.clock,
  });
  let alerts = make();
  return {
    world, sent,
    restart: () => { alerts = make(); },
    report: () => alerts.report(),
    minutes: async (/** @type {number} */ n) => {
      for (let i = 0; i < n; i++) {
        world.clock += MIN;
        await alerts.check();
      }
    },
  };
}
const broken = (key = 'a') => ({ problems: [{ key, summary: `${key} is broken`, description: `${key} reads 3.`, todo: 'Fix it.' }] });

test('alerts: a short problem is never sent, a lasting one once, and then that it is fixed', async (t) => {
  const s = setup(t, { forMs: 10 * MIN });
  s.world.answer = broken();
  await s.minutes(9);
  s.world.answer = { problems: [] };
  await s.minutes(20);
  assert.deepEqual(s.sent, [], 'nine minutes is not ten');

  s.world.answer = broken();
  await s.minutes(120);
  assert.deepEqual(s.sent.map((m) => [m.summary, m.message, m.level]), [['a is broken', 'a reads 3. Fix it.', 'warning']]);
  assert.equal((await s.report()).alerts[0].id, 'thing:a');
  s.world.answer = { problems: [] };
  await s.minutes(10);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].summary, 'Fixed: a is broken');
  assert.match(s.sent[1].message, /It lasted 2 hours/);
  assert.deepEqual((await s.report()).alerts, []);
});

test('alerts: a value on the edge does not send "fixed" and "broken" in turn', async (t) => {
  const s = setup(t);
  for (let i = 0; i < 30; i++) {
    s.world.answer = i % 3 ? { problems: [] } : broken();
    await s.minutes(1);
  }
  assert.equal(s.sent.length, 1);
});

test('alerts: repeated only when the rule asks', async (t) => {
  const s = setup(t, { repeatMs: 12 * HOUR });
  s.world.answer = broken();
  await s.minutes(25 * 60);
  assert.equal(s.sent.length, 3, 'at 0, 12 and 24 hours');
});

test('alerts: a check that cannot look keeps its alerts, and is reported after an hour', async (t) => {
  const s = setup(t);
  s.world.answer = broken();
  await s.minutes(1);
  s.world.answer = new Error('secret address');
  await s.minutes(59);
  assert.equal(s.sent.length, 1, 'not fixed: nobody could look');
  await s.minutes(10);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].summary, 'A check has stopped working: The thing');
  assert.doesNotMatch(s.sent[1].message, /secret/);
  assert.equal((await s.report()).checks[0].working, false);
  s.world.answer = broken();
  await s.minutes(10);
  assert.deepEqual(s.sent.slice(2).map((m) => m.summary), ['Fixed: A check has stopped working: The thing'], 'and the first alert is not sent again');
  assert.equal((await s.report()).checks[0].working, true);
});

test('alerts: what a rule is unsure of stays, and what it no longer watches goes quietly', async (t) => {
  const s = setup(t, { forget: (/** @type {string} */ key) => key.startsWith('gone') });
  s.world.answer = { problems: [...broken('desk:x').problems, ...broken('gone:y').problems] };
  await s.minutes(1);
  s.world.answer = { problems: [], unsure: ['desk:'] };
  await s.minutes(30);
  assert.equal(s.sent.length, 2);
  assert.deepEqual((await s.report()).alerts.map((a) => a.id), ['thing:desk:x']);
});

test('alerts: a restart neither repeats an alert nor forgets to say it is fixed', async (t) => {
  const s = setup(t);
  s.world.answer = broken();
  await s.minutes(1);
  s.restart();
  await s.minutes(5);
  assert.equal(s.sent.length, 1);
  s.restart();
  s.world.answer = { problems: [] };
  await s.minutes(10);
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[1].summary, /^Fixed/);
});

test('alerts: time asleep does not count as waiting', async (t) => {
  const s = setup(t, { forMs: 10 * MIN });
  s.world.answer = broken();
  await s.minutes(2);
  s.world.clock += 8 * HOUR;
  await s.minutes(9);
  assert.equal(s.sent.length, 0, 'the first minutes after waking start a new wait');
  await s.minutes(2);
  assert.equal(s.sent.length, 1);
});

test('alerts: a rule is not read more often than it asks', async (t) => {
  const s = setup(t, { everyMs: HOUR });
  await s.minutes(180);
  assert.equal(s.world.looks, 3);
});

test('lasted', () => {
  assert.deepEqual([10, MIN, 59 * MIN, 90 * MIN, 47 * HOUR, 72 * HOUR].map(lasted), ['1 minute', '1 minute', '59 minutes', '2 hours', '47 hours', '3 days']);
});

test('alerts: a check that never answers does not hold up the others', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-alerts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let looks = 0;
  let clock = 1e12;
  const alerts = createAlerts({
    rules: [
      { id: 'stuck', name: 'Stuck', read: () => new Promise(() => undefined) },
      { id: 'fine', name: 'Fine', read: async () => { looks += 1; return { problems: [] }; } },
    ],
    notifier: { send: async () => true }, file: path.join(dir, 'alerts.json'), logger: silentLogger, now: () => clock,
  });
  for (let i = 1; i <= 2; i++) {
    const round = alerts.check();
    while (looks < i) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(2 * MIN);
    await round;
    clock += 3 * MIN;
  }
  assert.equal(looks, 2);
});
