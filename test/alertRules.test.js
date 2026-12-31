'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAlertRules } = require('../src/alertRules');
const { createServerBackup } = require('../src/serverBackup');
const { startApp, json } = require('./helpers');

/** Everything fine; a test changes what it is about. */
function healthy() {
  return {
    disk: { freeGB: '200.0', low: false, days: /** @type {number | null} */ (null) },
    services: /** @type {Record<string, string>} */ ({ tmdb: 'ok', plex: 'ok', qbt: 'ok', jellyfin: 'unconfigured' }),
    identity: /** @type {Record<string, any>} */ ({ claimed: true }),
    programs: [{ name: 'Plex', state: 'running' }, { name: 'Jackett', state: 'running' }, { name: 'WARP tunnel', state: 'running' }],
    vpn: 'on',
    drive: /** @type {any} */ ({ ok: true, checkedAt: new Date(0).toISOString(), disks: [], predictedFailure7d: 0 }),
    devices: [{ id: 'desk', name: 'Desk', online: true }],
    tailnet: /** @type {any[]} */ ([{ host: 'desk.example.ts.net', online: true }]),
    theirs: /** @type {any} */ ([]),
    copy: { id: 'desk', name: 'Desk', last: /** @type {number | null} */ (0), count: 7, damaged: 0, outdated: false, missing: [], late: false },
    backup: /** @type {any} */ ({ ok: true, lastOkAt: 0, since: 0, detail: '' }),
    clock: 0,
  };
}

/** @param {ReturnType<typeof healthy>} w */
const rulesFor = (w) => createAlertRules({
  diskWatch: { measure: async () => w.disk },
  driveHealth: { supported: () => true, report: () => w.drive },
  serviceStatus: async () => w.services,
  plex: { json: async () => w.identity },
  stack: { services: [{ name: 'Plex', process: 'plex.exe' }, { name: 'Jackett', process: 'jackett.exe' }, { name: 'WARP tunnel', process: 'sing-box.exe' }], status: async () => w.programs },
  vpn: { status: async () => ({ state: w.vpn }) },
  computers: /** @type {any} */ ({
    list: async () => w.devices,
    has: (/** @type {string} */ id) => w.devices.some((d) => d.id === id),
    find: () => ({ url: 'https://desk.example.ts.net' }),
    alerts: async () => { if (w.theirs instanceof Error) throw w.theirs; return w.theirs; },
  }),
  tailnet: { status: async () => ({ computers: w.tailnet }) },
  keptCopies: { report: async () => [w.copy] },
  serverBackup: { supported: () => true, status: async () => w.backup },
  lowDiskGB: () => 10,
  now: () => w.clock,
});

/** Rule id -> what it answers. @param {ReturnType<typeof healthy>} w */
async function readAll(w) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const rule of rulesFor(w)) out[rule.id] = await rule.read().catch((err) => err);
  return out;
}

test('alert rules: nothing to say when everything is fine', async () => {
  for (const [id, answer] of Object.entries(await readAll(healthy()))) assert.deepEqual(answer.problems, [], id);
});

test('alert rules: each problem names the thing, says what was measured, and is found by one rule', async () => {
  const cases = /** @type {Array<[string, (w: ReturnType<typeof healthy>) => void, RegExp]>} */ ([
    ['disk-low', (w) => { Object.assign(w.disk, { freeGB: '4.2', low: true, days: 0 }); }, /4\.2 GB free/],
    ['disk-forecast', (w) => { w.disk.days = 6.2; }, /10 GB low-disk mark in about 6 days/],
    ['service', (w) => { w.services.plex = 'down'; w.programs[0].state = 'failed'; }, /Plex has not answered/],
    ['plex-account', (w) => { w.identity.claimed = false; }, /not signed in to its account/],
    ['plex-account', (w) => { w.identity.claimed = '0'; }, /not signed in to its account/],
    ['program', (w) => { w.programs[1].state = 'failed'; }, /Jackett has been down/],
    ['tunnel', (w) => { w.vpn = 'off'; w.programs[2].state = 'failed'; }, /never go around it/],
    ['copy', (w) => { w.copy.late = true; w.copy.last = null; }, /no copy yet, though Desk has been on/],
    ['copy', (w) => { w.copy.damaged = 1; }, /1 of the kept copies/],
    ['server-backup', (w) => { w.backup.ok = false; w.backup.detail = 'not enough room'; }, /failed: not enough room\. The newest good one is 0 days old/],
    ['drive', (w) => { Object.assign(w.drive, { ok: false, predictedFailure7d: 2, disks: [{ name: 'NVMe', health: 'Warning', status: 'Predictive Failure' }] }); }, /NVMe \(Warning, Predictive Failure\).*2 times this week.*Back up/],
  ]);
  for (const [rule, breakIt, says] of cases) {
    const w = healthy();
    breakIt(w);
    const found = Object.entries(await readAll(w)).filter(([, a]) => a.problems.length);
    assert.deepEqual(found.map(([id]) => id), [rule]);
    assert.match(found[0][1].problems[0].description, says);
    assert.ok(found[0][1].problems[0].summary);
  }
});

test('alert rules: a backup older than 3 days, or none since the timer was installed, is reported', async () => {
  const w = healthy();
  w.clock = 3 * 24 * 60 * 60 * 1000;
  w.drive.checkedAt = new Date(w.clock).toISOString();
  assert.deepEqual((await readAll(w))['server-backup'].problems, []);
  w.clock += 60 * 60 * 1000;
  assert.match((await readAll(w))['server-backup'].problems[0].description, /newest good one is 3 days old/);
  w.backup.lastOkAt = null;
  assert.match((await readAll(w))['server-backup'].problems[0].description, /no backup yet/);
  w.backup = null;
  assert.deepEqual((await readAll(w))['server-backup'].problems, []);
});

test('server backup: watched only on Linux, once the timer is installed; reads what the script saved', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statusFile = path.join(dir, 'status.json');
  const timerFile = path.join(dir, 'jarvis-backup.timer');
  const linux = createServerBackup({ statusFile, timerFile, platform: 'linux' });
  assert.equal(linux.supported(), true);
  assert.equal(await linux.status(), null);
  fs.writeFileSync(timerFile, '');
  assert.equal(createServerBackup({ statusFile, timerFile, platform: 'win32' }).supported(), false);
  assert.equal((await linux.status())?.lastOkAt, null);
  fs.writeFileSync(statusFile, '{"ok":false,"at":9,"lastOkAt":5,"detail":"not enough room"}\n');
  assert.deepEqual(await linux.status(), { ok: false, lastOkAt: 5000, since: 5000, detail: 'not enough room' });
  fs.writeFileSync(statusFile, 'cut off');
  await assert.rejects(linux.status());
});

test('alert rules: no forecast while the drive is already low, and no "fixed" either', async () => {
  const w = healthy();
  Object.assign(w.disk, { freeGB: '4.2', low: true, days: 0 });
  assert.deepEqual((await readAll(w))['disk-forecast'], { problems: [], unsure: [''] });
});

test('alert rules: a Plex that is down, or too old to say, is not called signed out, nor fixed', async () => {
  const w = healthy();
  w.identity = {};
  assert.deepEqual((await readAll(w))['plex-account'], { problems: [] });
  w.identity = { claimed: false };
  w.services.plex = 'down';
  assert.deepEqual((await readAll(w))['plex-account'], { problems: [], unsure: [''] });
});

test('alert rules: a program that is started over and over is not called running; a Plex without a token is signed out', async () => {
  const w = healthy();
  w.programs[1].state = 'starting';
  const { program } = await readAll(w);
  assert.deepEqual(program, { unsure: ['Jackett'], problems: [] });
  w.services.plex = 'unconfigured';
  assert.match((await readAll(w))['plex-account'].problems[0].summary, /signed out/);
});

test('alert rules: an old or missing drive report is not good news', async () => {
  const w = healthy();
  w.clock = 14 * 60 * 60 * 1000;
  assert.match(String((await readAll(w)).drive), /too old/);
  w.drive = null;
  assert.match(String((await readAll(w)).drive), /no drive report/);
});

test('alert rules: a computer that is off, and one that is on without Jarvis, read differently', async () => {
  const w = healthy();
  w.devices[0].online = false;
  assert.match((await readAll(w)).device.problems[0].summary, /Jarvis on Desk is not answering/);
  w.tailnet[0].online = false;
  const off = await readAll(w);
  assert.deepEqual([off.device.problems[0].summary, off.device.problems[0].level, off.device.problems[0].back], ['Desk is off', 'info', 'Desk is back'], 'often intended, so not a warning');
  assert.deepEqual(off['passed-on'], { problems: [], unsure: ['desk:'] }, 'its own alerts are not fixed because it went quiet');
});

test('alert rules: another computer\'s alerts are passed on once, never back', async () => {
  const w = healthy();
  w.theirs = [
    { id: 'drive:drives', summary: 'A drive may be failing', description: 'x'.repeat(900), todo: 7 },
    { id: 'passed-on:me:disk-low:media', from: 'Me', summary: 'Me: Low disk space' },
    { id: 'device:me', summary: 'Me is off' },
    { summary: 'no id' }, null,
  ];
  const { problems } = (await readAll(w))['passed-on'];
  assert.equal(problems.length, 1);
  assert.deepEqual([problems[0].key, problems[0].summary, problems[0].from, problems[0].description.length, problems[0].todo], ['desk:drive:drives', 'Desk: A drive may be failing', 'Desk', 400, '']);
  w.theirs = Object.assign(new Error('old version'), { status: 404 });
  assert.deepEqual((await readAll(w))['passed-on'], { problems: [], unsure: [] });
  w.theirs = new Error('busy');
  assert.deepEqual((await readAll(w))['passed-on'], { problems: [], unsure: ['desk:'] });
});

test('GET /api/alerts: the real wiring reports a service that stays down, to the owner only', async (t) => {
  let clock = Date.now();
  const app = await startApp({ now: () => clock, upstream: (call) => (call.url.port === '32400' ? json({}, 500) : undefined), env: { ACCESS_MODE: 'tailscale', ACCESS_OWNERS: 'owner@example.com', ACCESS_MEMBERS: '*' } });
  t.after(() => app.close());
  for (let i = 0; i < 12; i++) {
    clock += 60 * 1000;
    await app.services.alerts.check();
  }
  const { data } = await app.api('/api/alerts');
  assert.ok(data.alerts.some((/** @type {any} */ a) => a.summary === 'Plex is not answering'), JSON.stringify(data.alerts));
  assert.ok(data.checks.length >= 6);
  const member = { 'x-forwarded-for': '100.64.0.8', 'tailscale-user-login': 'kid@example.com' };
  assert.equal((await app.api('/api/alerts', { headers: member })).status, 403);
});
