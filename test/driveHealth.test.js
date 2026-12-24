'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDriveHealth, parseReport, describeProblem } = require('../src/driveHealth');
const { silentLogger } = require('../src/logger');

test('drive health: what Windows says about a failing drive, and in words', async () => {
  const answer = JSON.stringify({ disks: { name: 'NVMe SSD', media: 'SSD', health: 'Warning', status: 'Predictive Failure', sizeGB: 477 }, diskEvents7d: 6, predictedFailure7d: 2 });
  const health = createDriveHealth({ logger: silentLogger, run: async () => answer, now: () => 0 });
  const report = await health.check();
  assert.ok(report);
  assert.equal(report.ok, false);
  assert.equal(report.disks.length, 1, 'a single disk comes back as one object, not a list');
  assert.match(describeProblem(report), /NVMe SSD \(Warning, Predictive Failure\).*predicted failure 2 times this week.*Back up/);
  assert.equal(parseReport('{"disks":[{"name":"A","health":"Healthy"}]}', 0).ok, true);
});

test('drive health: a failed check keeps the last report, with its date', async () => {
  let clock = 0;
  let works = true;
  const health = createDriveHealth({ logger: silentLogger, now: () => clock, run: async () => { if (!works) throw new Error('powershell missing'); return '{"disks":[{"name":"A","health":"Healthy"}]}'; } });
  const first = await health.check();
  works = false;
  clock = 1000;
  assert.deepEqual(await health.check(), first, 'the alert rule sees that it is old');
});

test('drive health: an empty list of drives means nobody could look, not that all is well', () => {
  assert.throws(() => parseReport('{"disks":[]}', 0), /no drives/);
});
