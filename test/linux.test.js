'use strict';

// The parts that differ on Linux, where systemd runs the programs. Each takes
// its files and ports as arguments, so these run on Windows too.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createStack } = require('../src/stack');
const { readTokenFromPreferences } = require('../src/plex');
const { readSmartFiles, parseReport, describeProblem } = require('../src/driveHealth');
const { createPlexScanner } = require('../src/plexScan');
const { readConfigFile } = require('../src/configFile');
const { setPluginProxy, pluginEnv } = require('../src/python');

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-linux-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('external stack: reports by port, never launches, and still lists the tunnel', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'stack.json'), JSON.stringify({ services: [{ preset: 'qbittorrent' }, { preset: 'warp' }] }));
  const stack = createStack({
    rootDir: dir, external: true,
    isPortOpen: async (port) => port === 40000,
    launch: async () => { throw new Error('must not launch'); },
  });
  assert.deepEqual((await stack.ensure('test')).map((s) => [s.name, s.state]), [['qBittorrent', 'failed'], ['WARP tunnel', 'running']]);
  assert.ok(stack.services.some((s) => /sing-box\.exe$/i.test(s.process)), 'app.js finds the tunnel this way');
});

test('plex token: read from Preferences.xml; missing file or no sign-in gives an empty token', async (t) => {
  const file = path.join(tempDir(t), 'Preferences.xml');
  assert.equal(await readTokenFromPreferences(file), '');
  fs.writeFileSync(file, '<?xml version="1.0"?>\n<Preferences MachineIdentifier="m"/>');
  assert.equal(await readTokenFromPreferences(file), '');
  fs.writeFileSync(file, '<?xml version="1.0"?>\n<Preferences MachineIdentifier="m" PlexOnlineToken="not-a-real-one" PlexOnlineMail="x"/>');
  assert.equal(await readTokenFromPreferences(file), 'not-a-real-one');
});

test('drive health: reads saved smartctl answers, and refuses old or missing ones', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(readSmartFiles(dir), /no SMART results/);
  const file = path.join(dir, 'sda.json');
  fs.writeFileSync(file, JSON.stringify({ model_name: 'SATA SSD', rotation_rate: 0, smart_status: { passed: true }, user_capacity: { bytes: 128 * 2 ** 30 } }));
  const good = parseReport(await readSmartFiles(dir), 0);
  assert.equal(good.ok, true);
  assert.deepEqual(good.disks[0], { name: 'SATA SSD', media: 'SSD', health: 'Healthy', status: '', sizeGB: 128 });
  await assert.rejects(readSmartFiles(dir, Date.now() + 72 * 60 * 60 * 1000), /out of date/);
  fs.writeFileSync(file, JSON.stringify({ model_name: 'SATA SSD', smart_status: { passed: false } }));
  assert.equal(parseReport(await readSmartFiles(dir), 0).ok, false);
});

test('drive health: a USB drive that does not tell its health is no problem, one that fails is', async (t) => {
  const dir = tempDir(t);
  const save = (/** @type {string} */ name, /** @type {any} */ answer) => fs.writeFileSync(path.join(dir, name), JSON.stringify(answer));
  const read = async () => parseReport(await readSmartFiles(dir), 0);
  save('sda.json', { model_name: 'SATA SSD', smart_status: { passed: true } });
  // What smartctl says about an adapter that it does not know.
  save('sdb.usb.json', { smartctl: { exit_status: 1, messages: [{ string: '/dev/sdb: Unknown USB bridge', severity: 'error' }] } });
  const silent = await read();
  assert.equal(silent.ok, true);
  assert.deepEqual(silent.disks[1], { name: 'External drive', external: true, media: 'SSD', health: 'Unknown', status: '', sizeGB: 0 });

  save('sdb.usb.json', { model_name: 'USB SSD', smart_status: { passed: false } });
  const failing = await read();
  assert.equal(failing.ok, false);
  assert.match(describeProblem(failing), /USB SSD \(Unhealthy, SMART check failed\)/);

  // An internal disk always has an answer, so none is worth a look.
  save('sda.json', { model_name: 'SATA SSD' });
  save('sdb.usb.json', { model_name: 'USB SSD', smart_status: { passed: true } });
  assert.equal((await read()).ok, false);
});

test('drive health: tells a drive that is only worn from one that loses data', async (t) => {
  const dir = tempDir(t);
  const worn = { critical_warning: 4, percentage_used: 119, media_errors: 0, available_spare: 100 };
  const read = async (/** @type {any} */ log, passed = false) => {
    fs.writeFileSync(path.join(dir, 'nvme0n1.json'), JSON.stringify({ model_name: 'NVMe SSD', smart_status: { passed }, nvme_smart_health_information_log: log }));
    return parseReport(await readSmartFiles(dir), 0);
  };
  const report = await read(worn);
  assert.equal(report.disks[0].onlyWorn, true);
  assert.equal(report.ok, false, 'it is still worth an alert');
  for (const change of [{ media_errors: 1 }, { available_spare: 99 }, { critical_warning: 5 }, { critical_warning: 12 }, { percentage_used: 80 }, { media_errors: undefined }]) {
    assert.equal((await read({ ...worn, ...change })).disks[0].onlyWorn, undefined, JSON.stringify(change));
  }
  assert.equal((await read({ ...worn, critical_warning: 0 }, true)).disks[0].onlyWorn, undefined);
});

test('save-smart.sh: reads internal and USB disks, and forgets a USB disk that was pulled out', { skip: process.platform === 'win32' && 'needs a Linux shell' }, (t) => {
  const dir = tempDir(t);
  const out = path.join(dir, 'out');
  const tool = (/** @type {string} */ name, /** @type {string} */ body) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  tool('smartctl', 'for last; do :; done; [ "$last" = /dev/sdd ] || echo "{\\"model_name\\":\\"$last\\"}"');
  const run = (/** @type {string[]} */ disks) => {
    tool('lsblk', `printf '%s\\n' ${disks.map((d) => `'${d}'`).join(' ')}`);
    execFileSync('sh', [path.join(__dirname, '../server-tools/linux/save-smart.sh')], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_SMART_DIR: out } });
    return fs.existsSync(out) ? fs.readdirSync(out).sort() : null;
  };
  assert.equal(run(['zram0 disk 4096 ', 'sdc disk 0 usb']), null, 'nothing to watch, so no folder');
  assert.deepEqual(run(['sda disk 128 sata', 'sda1 part 128 ', 'nvme0n1 disk 128 nvme', 'sdb disk 64 usb', 'sdc disk 0 usb', 'sdd disk 64 usb']), ['nvme0n1.json', 'sda.json', 'sdb.usb.json'], 'sdd did not answer');
  assert.deepEqual(run(['sda disk 128 sata', 'nvme0n1 disk 128 nvme']), ['nvme0n1.json', 'sda.json']);
});

test('plex scanner: Linux paths match their library and scan the folder of a single file', async () => {
  /** @type {string[]} */
  const refreshed = [];
  const plex = {
    json: async () => ({ Directory: [{ key: '1', scannedAt: 1, Location: [{ path: '/srv/media/Movies' }] }] }),
    raw: async (/** @type {string} */ endpoint) => { refreshed.push(endpoint); return new Response('', { status: 200 }); },
  };
  const qbt = { call: async () => [{ hash: 'a', name: 'Film', save_path: '/srv/media/Movies', content_path: '/srv/media/Movies/Film (2020)/film.mkv', completion_on: 5 }] };
  const scanner = createPlexScanner({ plex: /** @type {any} */ (plex), qbt: /** @type {any} */ (qbt), now: () => 0 });
  await scanner.checkFinished();
  assert.deepEqual(refreshed, [`/library/sections/1/refresh?path=${encodeURIComponent('/srv/media/Movies/Film (2020)')}`]);
});

test('config file: %USERPROFILE% is the home folder when the system does not set it', (t) => {
  const dir = tempDir(t);
  const saved = process.env.USERPROFILE;
  t.after(() => { if (saved !== undefined) process.env.USERPROFILE = saved; });
  delete process.env.USERPROFILE;
  const home = os.homedir();
  fs.writeFileSync(path.join(dir, 'jarvis-config.json'), JSON.stringify({ disk: { mediaDrive: '%USERPROFILE%/media' } }));
  assert.equal(readConfigFile(dir)?.env.MEDIA_DRIVE, `${home}/media`);
});

test('plugin proxy: named the way both old and new qBittorrent helpers read it', (t) => {
  t.after(() => setPluginProxy(''));
  setPluginProxy('socks5h://127.0.0.1:40000');
  assert.equal(pluginEnv().qbt_socks_proxy, 'socks5h://127.0.0.1:40000');
  assert.equal(pluginEnv().sock_proxy, '127.0.0.1:40000');
  setPluginProxy('');
  assert.equal(pluginEnv(), process.env);
});

test('device mounts: only plain names and tailnet addresses are used', { skip: process.platform === 'win32' }, (t) => {
  const file = path.join(tempDir(t), 'config.json');
  const others = [
    { name: 'Old Laptop #2', url: 'https://old.example-net.ts.net/' },
    { name: '../../etc', url: 'https://elsewhere.example.com' },
    { name: 'line', url: 'https://a.example-net.ts.net\nremote = /' },
    { name: 'login', url: 'https://a.example-net.ts.net@example.com' },
    { name: 'plain', url: 'http://a.example-net.ts.net' },
    { name: '--', url: 'https://a.example-net.ts.net' },
    'not an object',
  ];
  fs.writeFileSync(file, JSON.stringify({ computers: { others: others.slice(0, 5) } }));
  const script = path.join(__dirname, '..', 'server-tools', 'linux', 'jarvis-devices.py');
  const plan = () => JSON.parse(execFileSync('python3', ['-I', script, '--plan', file], { encoding: 'utf8' }));
  assert.deepEqual(plan(), { 'old-laptop-2': 'https://old.example-net.ts.net/api/share' });
  fs.writeFileSync(file, JSON.stringify({ computers: { others: others.slice(5) } }));
  assert.deepEqual(plan(), {});
  fs.writeFileSync(file, '{}');
  assert.deepEqual(plan(), {});
});
