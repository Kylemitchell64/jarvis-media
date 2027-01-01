'use strict';

// server-tools/linux/backup.sh and restore.sh against a fake root folder, with
// stand-ins for the commands that would need root or a running system.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const TOOLS = path.join(__dirname, '..', 'server-tools', 'linux');
const skip = process.platform !== 'linux' && 'needs Linux';
const PLEX = 'var/lib/plexmediaserver/Library/Application Support/Plex Media Server';
const APP = 'var/lib/jarvis/app';

/** @param {string} file @param {string} sql */
function database(file, sql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
}
/** @param {string} file @param {string} column */
const value = (file, column = 'v') => {
  const db = new DatabaseSync(file, { readOnly: true });
  const row = /** @type {any} */ (db.prepare(`SELECT ${column} AS v FROM t`).get());
  db.close();
  return row.v;
};
const table = (/** @type {string} */ v) => `CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${v}')`;

/** A server with every program, as far as the scripts look. @param {import('node:test').TestContext} t */
function server(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  const at = (/** @type {string} */ file) => path.join(root, file);
  const write = (/** @type {string} */ file, /** @type {string} */ text) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };
  const read = (/** @type {string} */ file) => fs.readFileSync(at(file), 'utf8');

  write(`${APP}/server.js`, '');
  write(`${APP}/package.json`, '{\n  "version": "1.2.3"\n}\n');
  write(`${APP}/jarvis-config.json`, '{"port": 8090, "note": "saved", "backupFolder": "/var/lib/jarvis/config-backup"}');
  write('var/lib/jarvis/config-backup/tv-signing-key.jks', 'x');
  write(`${APP}/.env`, 'DELETE_PIN=not-a-real-one\n');
  write(`${APP}/data/watchlist.json`, '["saved"]');
  write(`${APP}/data/kept/other/copy.json`, '{}');
  write(`${APP}/data/golinks/tsnet/key`, 'this computer only');
  database(at(`${APP}/data/golinks/links.db`), table('saved'));
  database(at(`${PLEX}/Plug-in Support/Databases/com.plexapp.plugins.library.db`), `${table('saved')};
    CREATE TABLE library_sections (id INTEGER, name TEXT); CREATE TABLE section_locations (library_section_id INTEGER, root_path TEXT);
    CREATE TABLE media_parts (file TEXT, size INTEGER);
    INSERT INTO library_sections VALUES (1, 'Movies'); INSERT INTO section_locations VALUES (1, '/srv/media/Movies');
    INSERT INTO media_parts VALUES ('/srv/media/Movies/Film (2020)/film.mkv', 1024)`);
  database(at(`${PLEX}/Plug-in Support/Databases/com.plexapp.plugins.library.blobs.db`), table('blobs'));
  write(`${PLEX}/Preferences.xml`, '<?xml version="1.0" encoding="utf-8"?>\n<Preferences MachineIdentifier="saved" PlexOnlineToken="sign-in-then" CertificateUUID="c"/>');
  database(at('var/lib/jellyfin/data/jellyfin.db'), table('saved'));
  write('var/lib/jellyfin/root/default/Movies/options.xml', '<saved/>');
  write('etc/jellyfin/system.xml', '<saved/>');
  write('var/lib/qbittorrent/qBittorrent/config/qBittorrent.conf', 'saved');
  write('var/lib/qbittorrent/qBittorrent/config/lockfile', '');
  write('var/lib/qbittorrent/qBittorrent/data/nova3/engines/mine.txt', 'saved');
  write('var/lib/jarvis-search/jackett/ServerConfig.json', 'saved');
  write('var/lib/jarvis-search/jackett/log.txt', 'noise');
  for (const file of ['sing-box.json', 'wgcf-account.toml', 'wgcf-profile.conf']) write(`var/lib/jarvis-warp/${file}`, 'saved');
  write('etc/systemd/system/jarvis-media.service', '[Unit]');
  write('etc/systemd/system/jarvis-media.service.d/dns.conf', '[Unit]');
  write('etc/polkit-1/rules.d/50-jarvis-restart.rules', '//');
  write('srv/media/Movies/Film (2020)/film.mkv', 'x');

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(dir, 'calls');
  const stub = (/** @type {string} */ name, /** @type {string} */ body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('id', 'echo 0');
  stub('chown', ':');
  stub('sleep', ':');
  stub('runuser', 'shift 3; exec "$@"');
  stub('systemctl', `echo "$*" >> "${calls}"`);
  // Jarvis does not come up with the restored settings while "broken" is there.
  stub('curl', `case "$*" in *8090*) [ -e "${dir}/broken" ] && grep -q saved "${at(`${APP}/jarvis-config.json`)}" && exit 22 ;; esac; exit 0`);
  const env = { ...process.env, JARVIS_ROOT: root, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
  const run = (/** @type {string} */ script, /** @type {string[]} */ ...args) => {
    const done = spawnSync('bash', [path.join(TOOLS, script), ...args], { env, encoding: 'utf8' });
    const out = done.stdout + done.stderr;
    return { code: done.status, out, result: out.trim().split('\n').pop() || '' };
  };
  const backups = path.join(root, 'var/backups/jarvis');
  const made = () => fs.readdirSync(backups).filter((n) => n.startsWith('jarvis-')).sort();
  const status = () => JSON.parse(read('var/lib/jarvis-backup/status.json'));
  return { dir, root, env, at, write, read, run, stub, backups, made, status, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '') };
}

/** One backup, then everything on the server changes. @param {ReturnType<typeof server>} s */
function backUpAndChange(s) {
  assert.equal(s.run('backup.sh').code, 0);
  const folder = path.join(s.backups, s.made()[0]);
  s.write(`${APP}/jarvis-config.json`, '{"port": 8090, "note": "newer"}');
  s.write(`${APP}/data/watchlist.json`, '["newer"]');
  s.write(`${APP}/data/kept/other/copy.json`, '{"newer":true}');
  fs.rmSync(s.at(`${PLEX}/Plug-in Support/Databases/com.plexapp.plugins.library.db`));
  database(s.at(`${PLEX}/Plug-in Support/Databases/com.plexapp.plugins.library.db`), table('newer'));
  s.write(`${PLEX}/Plug-in Support/Databases/com.plexapp.plugins.library.db-wal`, 'of the newer database');
  s.write(`${PLEX}/Preferences.xml`, '<Preferences MachineIdentifier="newer" PlexOnlineToken="sign-in-now"/>');
  s.write('var/lib/jarvis-warp/sing-box.json', 'newer');
  return folder;
}

test('linux backup: everything is copied, verified and reported; nothing secret is printed', { skip }, (t) => {
  const s = server(t);
  execFileSync('sh', ['-c', 'git init -q -b main . && git add server.js && git -c user.name=t -c user.email=t@example.invalid commit -qm start'], { cwd: s.at(APP) });
  fs.symlinkSync('/etc/hostname', s.at(`${APP}/data/a-link`));
  const { code, result, out } = s.run('backup.sh');
  assert.equal(code, 0, out);
  assert.match(result, /^RESULT: ok - \d+ files.*read back and verified, in /);
  assert.doesNotMatch(out, /not-a-real-one|sign-in-then/);

  const folder = path.join(s.backups, s.made()[0]);
  assert.match(s.made()[0], /^jarvis-\d{8}-\d{6}$/);
  assert.equal(fs.statSync(s.backups).mode & 0o777, 0o700);
  const files = /** @type {string[]} */ (fs.readdirSync(folder, { recursive: true }));
  for (const file of ['code/jarvis.bundle', 'jarvis/jarvis-config.json', 'jarvis/.env', 'jarvis/data/watchlist.json', 'jarvis/data/golinks/links.db',
    'plex/com.plexapp.plugins.library.db', 'plex/com.plexapp.plugins.library.blobs.db', 'plex/Preferences.xml', 'jellyfin/data/jellyfin.db',
    'jellyfin/config/system.xml', 'jellyfin/root/default/Movies/options.xml', 'qbittorrent/config/qBittorrent.conf', 'qbittorrent/engines/mine.txt',
    'jackett/ServerConfig.json', 'warp/wgcf-account.toml', 'units/jarvis-media.service', 'units/jarvis-media.service.d/dns.conf',
    'polkit/50-jarvis-restart.rules', 'tv-signing/tv-signing-key.jks', 'packages.txt', 'media-list.txt', 'manifest.sha256']) assert.ok(files.includes(file), file);
  for (const file of files) assert.doesNotMatch(file, /kept|tsnet|lockfile|log\.txt|a-link/);
  const preferences = fs.readFileSync(path.join(folder, 'plex/Preferences.xml'), 'utf8');
  assert.match(preferences, /MachineIdentifier="saved"/);
  assert.doesNotMatch(preferences, /sign-in-then|Certificate/);
  assert.match(fs.readFileSync(path.join(folder, 'media-list.txt'), 'utf8'), /film\.mkv/);
  assert.equal(s.status().ok, true);
  assert.equal(fs.statSync(s.at('var/lib/jarvis-backup/status.json')).mode & 0o777, 0o644);
  assert.equal(s.calls(), '', 'nothing is stopped');
  assert.equal(s.run('restore.sh', folder, '--check').code, 0);
});

test('linux backup: missing programs are skipped; without git the version is kept', { skip }, (t) => {
  const s = server(t);
  for (const part of ['var/lib/plexmediaserver', 'var/lib/jellyfin', 'var/lib/jarvis-search', `${APP}/data/golinks`]) fs.rmSync(s.at(part), { recursive: true });
  const { code, result, out } = s.run('backup.sh');
  assert.equal(code, 0, out);
  assert.match(result, /skipped, not found here: go links, Plex, Jellyfin, Jackett, in /);
  const folder = path.join(s.backups, s.made()[0]);
  assert.match(fs.readFileSync(path.join(folder, 'code/version.txt'), 'utf8'), /version 1\.2\.3/);
  assert.match(fs.readFileSync(path.join(folder, 'media-list.txt'), 'utf8'), /film\.mkv/);
});

test('linux backup: only the newest 7 that the script made are kept', { skip }, (t) => {
  const s = server(t);
  assert.equal(s.run('backup.sh').code, 0);
  for (let day = 1; day <= 8; day++) {
    const name = `jarvis-2020010${day}-000000`;
    fs.mkdirSync(path.join(s.backups, name));
    fs.writeFileSync(path.join(s.backups, name, '.jarvis-backup'), '');
  }
  // Not the script's: no marker, or another name.
  for (const name of ['jarvis-20190101-000000', 'jarvis-mine']) fs.mkdirSync(path.join(s.backups, name));
  fs.writeFileSync(path.join(s.backups, 'jarvis-mine', '.jarvis-backup'), '');
  const real = s.made().find((n) => !n.startsWith('jarvis-20200') && !n.startsWith('jarvis-2019') && n !== 'jarvis-mine');
  fs.renameSync(path.join(s.backups, String(real)), path.join(s.backups, 'jarvis-20200109-000000'));
  assert.equal(s.run('backup.sh').code, 0);
  const left = s.made();
  const kept = [4, 5, 6, 7, 8, 9].map((d) => `jarvis-2020010${d}-000000`);
  assert.deepEqual(left.slice(0, 7), ['jarvis-20190101-000000', ...kept]);
  assert.equal(left.length, 9, 'and the new one, and the folder with another name');
  assert.ok(left.includes('jarvis-mine'));
});

test('linux backup: short space or a missing drive fails, keeps what was there and says so', { skip }, (t) => {
  const s = server(t);
  assert.equal(s.run('backup.sh').code, 0);
  const before = s.made();
  const good = s.status().lastOkAt;
  s.stub('df', 'printf "h\\nd 100 99 1000 9%% /\\n"');
  const short = s.run('backup.sh');
  assert.equal(short.code, 1);
  assert.match(short.result, /^RESULT: failed - not enough room/);
  assert.deepEqual(s.made(), before);
  assert.deepEqual({ ok: s.status().ok, lastOkAt: s.status().lastOkAt }, { ok: false, lastOkAt: good });

  const missing = s.run('backup.sh', '--to', path.join(s.dir, 'no-such-drive'));
  assert.match(missing.result, /is the drive mounted/);
  assert.ok(!fs.existsSync(path.join(s.dir, 'no-such-drive')));
});

test('linux backup: a --to run leaves the nightly status alone, whether it works or fails', { skip }, (t) => {
  const s = server(t);
  const drive = path.join(s.dir, 'drive');
  fs.mkdirSync(drive);
  assert.equal(s.run('backup.sh', '--to', drive).code, 0);
  assert.ok(!fs.existsSync(s.at('var/lib/jarvis-backup/status.json')));

  for (const nightly of ['{"ok":false,"at":9,"lastOkAt":5,"detail":"nightly"}\n', '{"ok":true,"at":9,"lastOkAt":9,"detail":"nightly"}\n']) {
    s.write('var/lib/jarvis-backup/status.json', nightly);
    fs.rmSync(drive, { recursive: true });
    fs.mkdirSync(drive);
    const good = s.run('backup.sh', '--to', drive);
    assert.equal(good.code, 0, good.out);
    const bad = s.run('backup.sh', '--to', path.join(s.dir, 'no-such-drive'));
    assert.equal(bad.code, 1, bad.out);
    assert.equal(s.read('var/lib/jarvis-backup/status.json'), nightly);
  }
});

test('linux backup: a TV signing key that is not here is listed as left out', { skip }, (t) => {
  const s = server(t);
  fs.rmSync(s.at('var/lib/jarvis/config-backup/tv-signing-key.jks'));
  const { code, result, out } = s.run('backup.sh');
  assert.equal(code, 0, out);
  assert.match(result, /skipped, not found here: TV app signing key/);
  assert.match(fs.readFileSync(path.join(s.backups, s.made()[0], 'backup-info.txt'), 'utf8'), /TV app signing key/);
});

/** Holds the updater's lock, as a running update does. @param {ReturnType<typeof server>} s @param {import('node:test').TestContext} t */
async function updating(s, t) {
  const lock = s.at('var/lib/jarvis-update/update.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const holder = spawn('flock', [lock, 'sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  return { lock, finish: () => holder.stdin.end('\n') };
}
const free = (/** @type {string} */ lock) => spawnSync('flock', ['-n', lock, 'true']).status === 0;

test('linux backup: waits for a running update to finish', { skip }, async (t) => {
  const s = server(t);
  const update = await updating(s, t);
  const backup = spawn('bash', [path.join(TOOLS, 'backup.sh')], { env: s.env, stdio: 'ignore' });
  t.after(() => backup.kill());
  const ended = new Promise((resolve) => backup.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(backup.exitCode, null, 'still waiting');
  assert.deepEqual(s.made(), []);
  update.finish();
  assert.equal(await ended, 0);
  assert.equal(s.made().length, 1);
  assert.ok(free(update.lock));
});

test('linux backup: an update that does not finish in time is a failure that shows', { skip }, async (t) => {
  const s = server(t);
  const update = await updating(s, t);
  s.env.JARVIS_LOCK_SECONDS = '1';
  const { code, result, out } = s.run('backup.sh');
  assert.equal(code, 1, out);
  assert.match(result, /^RESULT: failed - an update was still running after/);
  assert.equal(s.status().ok, false);
  assert.deepEqual(s.made(), []);
  update.finish();
});

test('linux backup: holds the update lock while it copies, and lets go of it', { skip }, (t) => {
  const s = server(t);
  execFileSync('sh', ['-c', 'git init -q -b main . && git add server.js && git -c user.name=t -c user.email=t@example.invalid commit -qm start'], { cwd: s.at(APP) });
  const lock = s.at('var/lib/jarvis-update/update.lock');
  const seen = path.join(s.dir, 'seen');
  fs.mkdirSync(s.at(`${APP}/logs`));
  s.stub('dpkg-query', `flock -n "${lock}" true || echo held >> "${seen}"\nbash "${path.join(TOOLS, 'update.sh')}" >/dev/null 7>&- 8>&- 9>&-\nexit 0`);
  // What runs as jarvis must not be handed the lock: it could keep it for good.
  s.stub('runuser', `[ ! -e /proc/$$/fd/7 ] && [ ! -e /proc/$$/fd/8 ] || echo inherited >> "${seen}"; shift 3; exec "$@"`);
  const { code, out } = s.run('backup.sh');
  assert.equal(code, 0, out);
  assert.equal(fs.readFileSync(seen, 'utf8'), 'held\n');
  assert.ok(free(lock));
  // An update asked for during the backup is in the log the page points to.
  assert.match(s.read(`${APP}/logs/deploy.log`), /^\S+ refused .*a backup is running, try again in a few minutes; nothing changed\n$/);
});

test('linux restore: a damaged backup changes nothing', { skip }, (t) => {
  const s = server(t);
  const folder = backUpAndChange(s);
  for (const damage of [
    () => fs.appendFileSync(path.join(folder, 'warp/sing-box.json'), '!'),
    () => fs.writeFileSync(path.join(folder, 'jarvis/extra.json'), '{}'),
  ]) {
    damage();
    for (const args of [[folder], [folder, '--check']]) {
      const { code, result } = s.run('restore.sh', ...args);
      assert.equal(code, 1);
      assert.match(result, /damaged/);
    }
    assert.match(s.read(`${APP}/jarvis-config.json`), /newer/);
    assert.equal(s.calls(), '');
  }
});

test('linux restore: puts everything back, keeps what was there and this computer\'s Plex sign-in', { skip }, (t) => {
  const s = server(t);
  const folder = backUpAndChange(s);
  const { code, result, out } = s.run('restore.sh', folder);
  assert.equal(code, 0, out);
  assert.match(result, /^RESULT: ok - restored: warp, jackett, qbittorrent, plex, jellyfin, jarvis\./);
  assert.doesNotMatch(out, /sign-in-now|not-a-real-one/);
  assert.match(s.read(`${APP}/jarvis-config.json`), /saved/);
  assert.equal(fs.statSync(s.at(`${APP}/jarvis-config.json`)).mode & 0o777, 0o600);
  assert.equal(s.read(`${APP}/data/watchlist.json`), '["saved"]');
  assert.equal(s.read(`${APP}/data/kept/other/copy.json`), '{"newer":true}', 'copies of other computers stay');
  assert.equal(s.read(`${APP}/data/golinks/tsnet/key`), 'this computer only');
  const db = `${PLEX}/Plug-in Support/Databases/com.plexapp.plugins.library.db`;
  assert.equal(value(s.at(db)), 'saved');
  assert.ok(!fs.existsSync(s.at(`${db}-wal`)));
  assert.match(s.read(`${PLEX}/Preferences.xml`), /MachineIdentifier="saved" PlexOnlineToken="sign-in-now"/);
  assert.equal(s.read('var/lib/jarvis-warp/sing-box.json'), 'saved');
  const aside = fs.readdirSync(s.at(APP)).find((n) => n.startsWith('jarvis-config.json.before-restore-'));
  assert.match(s.read(`${APP}/${aside}`), /newer/);
  assert.match(s.calls(), /stop jarvis-media\nstart jarvis-media/);
});

test('linux restore: --only touches that program, and puts the old files back when it does not come up', { skip }, (t) => {
  const s = server(t);
  const folder = backUpAndChange(s);
  fs.writeFileSync(path.join(s.dir, 'broken'), '');
  const { code, result, out } = s.run('restore.sh', folder, '--only', 'jarvis');
  assert.equal(code, 1, out);
  assert.match(result, /failed: jarvis \(the old files are back and it runs\)/);
  assert.match(s.read(`${APP}/jarvis-config.json`), /newer/);
  assert.equal(s.read(`${APP}/data/watchlist.json`), '["newer"]');
  assert.equal(s.read(`${APP}/data/golinks/tsnet/key`), 'this computer only');
  assert.equal(s.read('var/lib/jarvis-warp/sing-box.json'), 'newer');
  assert.deepEqual(fs.readdirSync(s.at(APP)).filter((n) => n.includes('before-restore')), []);
  assert.doesNotMatch(s.calls(), /warp|plex|jellyfin|qbittorrent|jackett/);
  assert.match(s.calls(), /stop jarvis-media\nstart jarvis-media\n[^]*stop jarvis-media\nstart jarvis-media/);
});

test('linux restore: on a new computer every folder it creates is given to the program that uses it', { skip }, (t) => {
  const s = server(t);
  const folder = backUpAndChange(s);
  fs.rmSync(s.at('var/lib/qbittorrent/qBittorrent'), { recursive: true });
  const owners = path.join(s.dir, 'owners');
  s.stub('chown', `echo "$*" >> "${owners}"`);
  const { code, out } = s.run('restore.sh', folder, '--only', 'qbittorrent');
  assert.equal(code, 0, out);
  const given = fs.readFileSync(owners, 'utf8').split('\n');
  for (const made of ['', '/data', '/data/nova3']) {
    assert.ok(given.includes(`qbittorrent:qbittorrent ${s.at(`var/lib/qbittorrent/qBittorrent${made}`)}`), made);
  }
});

test('linux backup and restore: a linked folder above a file is not followed', { skip }, (t) => {
  const s = server(t);
  assert.equal(s.run('backup.sh').code, 0);
  // Out of the way of the next run, which may start within the same second and take the same name.
  const folder = path.join(s.backups, 'jarvis-20200101-000000');
  fs.renameSync(path.join(s.backups, s.made()[0]), folder);
  const data = s.at('var/lib/qbittorrent/qBittorrent/data');
  const elsewhere = path.join(s.dir, 'elsewhere');
  fs.renameSync(data, elsewhere);
  fs.symlinkSync(elsewhere, data);
  const backup = s.run('backup.sh');
  assert.equal(backup.code, 1, backup.out);
  assert.match(backup.result, /is a link or is under one/);

  fs.rmSync(path.join(elsewhere, 'nova3'), { recursive: true });
  const restore = s.run('restore.sh', folder, '--only', 'qbittorrent');
  assert.equal(restore.code, 1, restore.out);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});
