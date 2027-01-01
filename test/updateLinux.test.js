'use strict';

// server-tools/linux/update.sh against a real git repository under a stand-in
// root folder. systemctl, runuser, curl and npm are stand-ins too: the live
// "server" is the commit that was checked out when the service last started.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const LINUX_TOOLS = path.join(__dirname, '..', 'server-tools', 'linux');
const UPDATE = path.join(LINUX_TOOLS, 'update.sh');
const skip = process.platform !== 'linux' && 'the updater runs on Linux';
const ORIGIN_URL = 'https://github.com/example/jarvis-media';

const STUBS = {
  // "test" run as jarvis by itself is the installer asking what jarvis can write.
  runuser: '#!/bin/sh\nshift 3\n[ "$1" != test ] || [ -e "$STUB/jarvis-can-write" ] || exit 1\nexec "$@"\n',
  tar: '#!/bin/sh\n[ "$1" != -xpf ] || [ ! -e "$STUB/disk-full" ] || exit 2\nPATH=/usr/bin:/bin exec tar "$@"\n',
  npm: '#!/bin/sh\n# npm ci --prefix <folder> ...\n[ ! -e "$STUB/no-registry" ] || exit 1\nmkdir -p "$3/node_modules" && cp "$3/package.json" "$3/node_modules/installed-for"\n',
  systemctl: `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
const [verb] = process.argv.slice(2);
const stub = process.env.STUB, app = path.join(process.env.JARVIS_ROOT, 'var/lib/jarvis/app');
fs.appendFileSync(path.join(stub, 'calls'), process.argv.slice(2).join(' ') + '\\n');
if (verb === 'stop') fs.rmSync(path.join(stub, 'running'), { force: true });
if (verb === 'start') {
  fs.writeFileSync(path.join(stub, 'running'), execFileSync('git', ['-C', app, 'rev-parse', '--short=7', 'HEAD']));
  // A new version may rewrite the data as soon as it starts.
  if (fs.existsSync(path.join(app, 'migrates'))) fs.writeFileSync(path.join(app, 'data', 'list.json'), 'new format');
  // The power goes out: the updater is killed where it stands.
  if (fs.existsSync(path.join(stub, 'cut'))) { fs.rmSync(path.join(stub, 'cut')); process.kill(process.ppid, 'SIGKILL'); }
}
`,
  curl: `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const url = process.argv.find((a) => a.startsWith('http'));
const stub = process.env.STUB, root = path.join(process.env.JARVIS_ROOT, 'var/lib/jarvis');
const read = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; } };
const say = (value) => process.stdout.write(JSON.stringify(value));
if (url.startsWith('https://api.github.com/repos/example/jarvis-media/')) {
  say({ workflow_runs: JSON.parse(read(path.join(stub, 'green'))).map((head_sha) => ({ head_sha })) });
} else {
  const { port, pathname } = new URL(url);
  if (port !== (read(path.join(stub, 'port')) ?? '8090')) {
    const commit = read(path.join(root, 'update-new', 'COMMIT'));
    if (commit === null || fs.existsSync(path.join(root, 'update-new', 'unstartable'))) process.exit(7);
    say({ ok: true, commit: commit.slice(0, 7) });
  } else {
    const commit = read(path.join(stub, 'running'));
    if (commit === null) process.exit(7);
    if (pathname === '/api/health' && fs.existsSync(path.join(stub, 'slow'))) process.exit(28);
    if (pathname === '/api/health') say({ ok: !fs.existsSync(path.join(root, 'app', 'unhealthy')), commit });
    else {
      const answer = read(path.join(stub, pathname === '/api/plex/playing' ? 'playing' : 'restart'));
      if (answer === 'error') process.exit(22);
      process.stdout.write(answer);
    }
  }
}
`,
};

/**
 * A server on its first commit, with a newer one on main that CI passed.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} [added] files the newer commit adds
 */
function server(t, added = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-updater-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  const app = path.join(root, 'var', 'lib', 'jarvis', 'app');
  const stub = path.join(dir, 'stub');
  const bin = path.join(dir, 'bin');
  const origin = path.join(dir, 'origin');
  for (const folder of [stub, bin, origin]) fs.mkdirSync(folder, { recursive: true });
  for (const [name, text] of Object.entries(STUBS)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });

  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB: stub, JARVIS_ROOT: root,
    JARVIS_HEALTH_SECONDS: '1', JARVIS_TRIAL_SECONDS: '15',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  /** @param {string} base @param {Record<string, string>} files */
  const write = (base, files) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
      fs.writeFileSync(path.join(base, name), text);
    }
  };
  /** @param {string} name @param {Record<string, string>} files */
  const commit = (name, files) => {
    write(origin, files);
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', name);
    return git(origin, 'rev-parse', 'HEAD');
  };

  git(origin, 'init', '-q', '-b', 'main');
  const first = commit('first', {
    '.gitignore': '.env\ndata/\nlogs/\nnode_modules/\njarvis-config.json\n',
    'package.json': '{"version":"1"}\n',
    'server.js': 'setInterval(() => {}, 1000);\n',
    'src/config.js': '// JARVIS_TRIAL\n',
  });
  fs.mkdirSync(path.dirname(app), { recursive: true });
  git(dir, 'clone', '-q', origin, app);
  git(app, 'remote', 'set-url', 'origin', ORIGIN_URL);
  git(app, 'config', `url.${origin}.insteadOf`, ORIGIN_URL);
  write(app, {
    'jarvis-config.json': '{"port":8090}', 'data/list.json': 'old format', 'data/kept/other/copy': 'theirs',
    'node_modules/installed-for': '{"version":"1"}\n', 'logs/jarvis.log': '',
  });
  const next = commit('second', { 'package.json': '{"version":"2"}\n', ...added });

  write(stub, { green: JSON.stringify([next, first]), running: first.slice(0, 7), playing: '{"items":[]}', restart: '{"watching":false}' });

  const state = path.join(root, 'var', 'lib', 'jarvis-update');
  const read = (/** @type {string} */ file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  return {
    dir, root, app, stub, state, env, git, commit, first, next,
    /** @param {string[]} args */
    update: (...args) => {
      const r = spawnSync('bash', [UPDATE, ...args], { env, encoding: 'utf8', timeout: 60000 });
      return { code: r.status, signal: r.signal, out: r.stdout + r.stderr, result: /^RESULT: .*$/m.exec(r.stdout)?.[0] ?? '' };
    },
    head: () => git(app, 'rev-parse', 'HEAD'),
    live: (/** @type {string} */ file) => read(path.join(app, file)),
    calls: () => read(path.join(stub, 'calls')) ?? '',
    set: (/** @type {string} */ name, /** @type {string} */ value) => fs.writeFileSync(path.join(stub, name), value),
    backups: () => {
      const folder = path.join(state, 'backups');
      return fs.existsSync(folder) ? fs.readdirSync(folder).map((n) => path.join(folder, n)) : [];
    },
    marker: () => read(path.join(state, 'deploy-in-progress')),
  };
}

const inTar = (/** @type {string} */ file) => execFileSync('tar', ['-tf', file], { encoding: 'utf8' }).split('\n');
const fromTar = (/** @type {string} */ file, /** @type {string} */ name) => execFileSync('tar', ['-xOf', file, name], { encoding: 'utf8' });

test('updater: a healthy update backs up, switches, and says so', { skip }, (t) => {
  const s = server(t);
  const run = s.update();
  assert.equal(run.code, 0, run.out);
  assert.match(run.result, /^RESULT: ok - updated to [0-9a-f]{7} and healthy/);
  assert.equal(s.head(), s.next);
  assert.equal(s.live('node_modules/installed-for'), '{"version":"2"}\n');
  assert.match(s.calls(), /^stop jarvis-media.service\nstart jarvis-media.service\n$/);

  const [backup, ...more] = s.backups();
  assert.equal(more.length, 0);
  assert.equal(fs.statSync(backup).mode & 0o777, 0o700);
  const saved = inTar(path.join(backup, 'state.tar'));
  assert.ok(saved.includes('jarvis-config.json') && saved.includes('data/list.json'));
  assert.ok(!saved.some((n) => n.startsWith('data/kept/')), 'the other computers\' copies are not saved again');

  assert.equal(s.marker(), null);
  assert.equal(s.live('logs/deploy-in-progress'), null);
  assert.match(s.live('logs/deploy.log'), /^\S+ ok [0-9a-f]{7} -> [0-9a-f]{7} updated/);
  assert.ok(!fs.existsSync(path.join(s.root, 'var/lib/jarvis/update-new')));
  assert.ok(!fs.existsSync(path.join(s.root, 'var/lib/jarvis/update-old-modules')));

  assert.match(s.update().result, /already on [0-9a-f]{7}, nothing changed/);
  assert.equal(s.backups().length, 1);
});

test('updater: a version that fails its trial never touches the live site', { skip }, (t) => {
  const s = server(t, { unstartable: '' });
  const run = s.update();
  assert.equal(run.code, 1, run.out);
  assert.match(run.result, /trial of [0-9a-f]{7} failed .* The live site was not changed/);
  assert.equal(s.head(), s.first);
  assert.equal(s.calls(), '', 'the service was never stopped');
  assert.equal(s.backups().length, 0);
  assert.match(s.live('logs/deploy.log'), / trial-failed /);
});

test('updater: a version that is not healthy live is rolled back with its data', { skip }, (t) => {
  const s = server(t, { unhealthy: '', migrates: '' });
  const run = s.update();
  assert.equal(run.code, 1, run.out);
  assert.match(run.result, /was rolled back \(not healthy within 1 s\)\. Back on [0-9a-f]{7} and healthy/);
  assert.equal(s.head(), s.first);
  assert.equal(s.live('node_modules/installed-for'), '{"version":"1"}\n');
  assert.equal(s.live('data/list.json'), 'old format');
  assert.equal(s.live('data/kept/other/copy'), 'theirs');
  assert.equal(s.live('jarvis-config.json'), '{"port":8090}');
  assert.equal(fromTar(path.join(s.backups()[0], 'failed-state.tar'), 'data/list.json'), 'new format');
  assert.equal(s.marker(), null);
  assert.match(s.live('logs/deploy.log'), / rolled-back /);
});

test('updater: nothing changes while something plays, or when that cannot be asked', { skip }, (t) => {
  const s = server(t);
  const refused = (/** @type {RegExp} */ why, /** @type {string[]} */ ...args) => {
    const run = s.update(...args);
    assert.equal(run.code, 1, run.out);
    assert.match(run.result, why);
    assert.equal(s.head(), s.first);
    assert.equal(s.calls(), '');
  };
  s.set('playing', '{"items":[{"title":"A film"}]}');
  refused(/something is playing; nothing changed/);
  refused(/something is playing; nothing changed/, '--even-if-down');
  s.set('playing', 'error');
  refused(/could not say whether something is playing/);
  s.set('playing', '{"items":[]}');
  s.set('restart', '{"watching":true}');
  refused(/something is playing, or Jarvis cannot tell/);
  s.set('restart', 'error');
  refused(/something is playing, or Jarvis cannot tell/);
  refused(/something is playing, or Jarvis cannot tell/, '--even-if-down');
  s.set('restart', '{"watching":false}');
  s.set('playing', 'error');
  refused(/could not say whether something is playing/, '--even-if-down');
});

test('updater: a server that is down is updated only with --even-if-down', { skip }, (t) => {
  const s = server(t);
  fs.rmSync(path.join(s.stub, 'running'));
  assert.match(s.update().result, /could not say whether something is playing/);
  const run = s.update('--even-if-down');
  assert.equal(run.code, 0, run.out);
  assert.equal(s.head(), s.next);
});

test('updater: without a config file the port is the one in .env', { skip }, (t) => {
  const s = server(t);
  fs.rmSync(path.join(s.app, 'jarvis-config.json'));
  fs.writeFileSync(path.join(s.app, '.env'), '# PORT=1\nPORT="8095" # moved\n');
  s.set('port', '8095');
  const run = s.update();
  assert.equal(run.code, 0, run.out);
  assert.equal(s.head(), s.next);
});

test('updater: a rollback that could not put the data back is finished from the same backup', { skip }, (t) => {
  const s = server(t, { unhealthy: '', migrates: '' });
  s.set('disk-full', '');
  assert.match(s.update().result, /could not be put back, so Jarvis is left stopped/);
  assert.match(s.calls(), /stop jarvis-media.service\n$/);
  assert.equal(s.live('jarvis-config.json'), '{"port":8090}');
  assert.equal(s.live('data/list.json'), 'new format');

  fs.rmSync(path.join(s.stub, 'disk-full'));
  fs.writeFileSync(path.join(s.app, 'data', 'list.json'), 'half written');
  const run = s.update();
  assert.match(run.result, /the last rollback was not finished\)\. Back on [0-9a-f]{7} and healthy/, run.out);
  assert.equal(s.head(), s.first);
  assert.equal(s.live('data/list.json'), 'old format');
  assert.equal(s.live('jarvis-config.json'), '{"port":8090}');
  assert.equal(s.backups().length, 1);
  assert.equal(fromTar(path.join(s.backups()[0], 'failed-state.tar'), 'data/list.json'), 'new format');
  assert.equal(s.marker(), null);
});

test('updater: a server healthy again after an unfinished rollback keeps its newer data', { skip }, (t) => {
  const s = server(t, { unhealthy: '', migrates: '' });
  s.set('disk-full', '');
  assert.match(s.update().result, /left stopped/);
  const [kept] = s.backups();

  // A reboot starts the old version, which is used for a while.
  fs.rmSync(path.join(s.stub, 'disk-full'));
  s.set('running', s.first.slice(0, 7));
  fs.writeFileSync(path.join(s.app, 'data', 'list.json'), 'written weeks later');
  // The backups are named by the second.
  spawnSync('sleep', ['1']);
  const run = s.update();
  assert.ok(run.result.endsWith(`An earlier roll-back did not finish; its backup is kept in ${kept}`), run.out);
  assert.equal(s.live('data/list.json'), 'written weeks later');
  assert.equal(s.backups().length, 2);
  assert.equal(fromTar(path.join(kept, 'state.tar'), 'data/list.json'), 'old format');
  assert.equal(fromTar(path.join(kept, 'failed-state.tar'), 'data/list.json'), 'new format');
  assert.equal(s.marker(), null);
});

test('updater: a server that is slow to answer is not taken for one that is down', { skip }, (t) => {
  const s = server(t);
  s.set('slow', '');
  s.set('playing', 'error');
  assert.match(s.update('--even-if-down').result, /could not say whether something is playing/);
  assert.equal(s.head(), s.first);
  assert.equal(s.calls(), '');
});

test('updater: a config file saved with a byte order mark still gives its port', { skip }, (t) => {
  const s = server(t);
  fs.writeFileSync(path.join(s.app, 'jarvis-config.json'), '\ufeff{"port":8095}');
  s.set('port', '8095');
  const run = s.update();
  assert.equal(run.code, 0, run.out);
  assert.equal(s.head(), s.next);
});

test('updater: local changes and local commits are left alone', { skip }, (t) => {
  const s = server(t);
  fs.writeFileSync(path.join(s.app, 'server.js'), '// mine\n');
  assert.match(s.update().result, /has uncommitted changes/);
  s.git(s.app, 'commit', '-qam', 'mine');
  assert.match(s.update().result, /commits that are not on main/);
  assert.equal(s.live('server.js'), '// mine\n');
  assert.equal(s.calls(), '');
});

test('updater: only a full commit that is on main and passed CI can be named', { skip }, (t) => {
  const s = server(t);
  const unpassed = s.commit('third', { 'package.json': '{"version":"3"}\n' });
  assert.match(s.update('main').result, /give nothing, a full commit id/);
  assert.match(s.update('a'.repeat(40)).result, /is not on main/);
  assert.match(s.update(unpassed).result, /CI has not passed/);
  assert.equal(s.head(), s.first);
  // Without a name, the newest commit that passed is taken, not the tip.
  assert.equal(s.update().code, 0);
  assert.equal(s.head(), s.next);
  // Naming an older one goes back to it.
  assert.equal(s.update(s.first).code, 0);
  assert.equal(s.head(), s.first);
});

test('updater: cut off halfway, the next run finishes the job', { skip }, (t) => {
  const s = server(t);
  s.set('cut', '');
  assert.equal(s.update().signal, 'SIGKILL');
  assert.match(s.marker(), new RegExp(`^${s.first} `));
  assert.equal(s.live('logs/deploy-in-progress'), `${s.first}\n`);

  fs.rmSync(path.join(s.stub, 'running'));
  const run = s.update();
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /The last update was cut off/);
  assert.equal(s.head(), s.next);
  assert.equal(s.marker(), null);
  assert.equal(s.live('logs/deploy-in-progress'), null);
});

test('updater: cut off and then unhealthy, it goes back to what was there before the cut', { skip }, (t) => {
  const s = server(t, { unhealthy: '', migrates: '' });
  s.set('cut', '');
  assert.equal(s.update().signal, 'SIGKILL');
  assert.equal(s.live('data/list.json'), 'new format');
  const run = s.update();
  assert.match(run.result, /Back on [0-9a-f]{7} and healthy/, run.out);
  assert.equal(s.head(), s.first);
  assert.equal(s.live('node_modules/installed-for'), '{"version":"1"}\n');
  assert.equal(s.live('data/list.json'), 'old format');
});

test('updater: cut off and then unable to prepare, it goes back instead of staying half switched', { skip }, (t) => {
  const s = server(t);
  s.set('cut', '');
  assert.equal(s.update().signal, 'SIGKILL');
  fs.rmSync(path.join(s.stub, 'running'));
  s.set('no-registry', '');
  const run = s.update();
  assert.match(run.result, /was rolled back \(npm ci failed\)\. Back on [0-9a-f]{7} and healthy/, run.out);
  assert.equal(s.head(), s.first);
  assert.equal(s.live('node_modules/installed-for'), '{"version":"1"}\n');
  assert.equal(s.marker(), null);
});

test('updater: cut off but healthy since, a later failure does not roll newer data back', { skip }, (t) => {
  const s = server(t);
  s.set('cut', '');
  assert.equal(s.update().signal, 'SIGKILL');
  fs.writeFileSync(path.join(s.app, 'data', 'list.json'), 'written weeks later');
  const third = s.commit('third', { 'package.json': '{"version":"3"}\n' });
  s.set('green', JSON.stringify([third, s.next]));
  s.set('no-registry', '');
  const run = s.update();
  assert.match(run.result, /The live site was not changed/, run.out);
  assert.equal(s.head(), s.next);
  assert.equal(s.live('data/list.json'), 'written weeks later');
  assert.equal(s.marker(), null);
  assert.equal(s.live('logs/deploy-in-progress'), null);
  assert.ok(!fs.existsSync(path.join(s.root, 'var/lib/jarvis/update-old-modules')));
});

test('updater: a second run at the same time is refused', { skip }, async (t) => {
  const s = server(t);
  fs.mkdirSync(s.state, { recursive: true });
  // Left by an earlier backup, and held by nobody.
  fs.writeFileSync(path.join(s.state, 'backup.lock'), '');
  const holder = spawn('flock', [path.join(s.state, 'update.lock'), 'sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  const run = s.update();
  assert.equal(run.code, 1, run.out);
  assert.match(run.result, /another update is running/);
  assert.equal(s.head(), s.first);
  assert.equal(s.live('logs/deploy.log'), null);
  holder.stdin.end('\n');
});

test('updater: a changed updater in the repository is mentioned, not installed', { skip }, (t) => {
  const s = server(t, { 'server-tools/linux/update.sh': '#!/bin/bash\necho newer\n' });
  const run = s.update();
  assert.equal(run.code, 0, run.out);
  assert.match(run.result, /updater itself has changed; reinstall it from a fresh clone \(docs\/DEVICES\.md, Updating on Linux\)$/);
});

test('updater: installing from a folder jarvis can write to is refused', { skip }, (t) => {
  const s = server(t);
  s.set('jarvis-can-write', '');
  const run = spawnSync('bash', [path.join(LINUX_TOOLS, 'install-updater.sh')], { env: s.env, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^RESULT: failed - the user jarvis can write to .*fresh clone/);
  assert.ok(!fs.existsSync(path.join(s.root, 'opt/jarvis-tools/update.sh')));
});

test('updater: installing puts the script, unit and rule in place, and can be run again', { skip }, (t) => {
  const s = server(t);
  const install = () => spawnSync('bash', [path.join(LINUX_TOOLS, 'install-updater.sh')], { env: s.env, encoding: 'utf8' });
  for (let time = 0; time < 2; time++) {
    const run = install();
    assert.equal(run.status, 0, run.stdout + run.stderr);
  }
  const installed = (/** @type {string} */ file) => path.join(s.root, file);
  assert.equal(fs.readFileSync(installed('opt/jarvis-tools/update.sh'), 'utf8'), fs.readFileSync(UPDATE, 'utf8'));
  assert.equal(fs.statSync(installed('opt/jarvis-tools/update.sh')).mode & 0o777, 0o755);
  // As systemd reads it: keys under their section, comments left out.
  /** @type {Record<string, Record<string, string>>} */
  const unit = {};
  let section = '';
  for (const line of fs.readFileSync(installed('etc/systemd/system/jarvis-update.service'), 'utf8').split('\n')) {
    const header = /^\[(.+)\]$/.exec(line);
    const at = line.indexOf('=');
    if (header) unit[section = header[1]] = {};
    else if (at > 0 && !/^[#;]/.test(line)) unit[section][line.slice(0, at)] = line.slice(at + 1);
  }
  assert.equal(unit.Service.Type, 'oneshot');
  assert.equal(unit.Service.ExecStart, '/bin/bash /opt/jarvis-tools/update.sh', 'no arguments, and never the live copy');

  // As polkit runs it.
  /** @type {((action: object, subject: object) => unknown)[]} */
  const rules = [];
  vm.runInNewContext(fs.readFileSync(installed('etc/polkit-1/rules.d/51-jarvis-update.rules'), 'utf8'), {
    polkit: { addRule: (/** @type {(typeof rules)[number]} */ rule) => rules.push(rule), Result: { YES: 'yes' } },
  });
  const allowed = (user = 'jarvis', unitName = 'jarvis-update.service', verb = 'start', id = 'org.freedesktop.systemd1.manage-units') =>
    rules.some((rule) => rule({ id, lookup: (/** @type {string} */ key) => ({ unit: unitName, verb })[key] }, { user }) === 'yes');
  assert.equal(allowed(), true);
  assert.equal(allowed('someone'), false);
  assert.equal(allowed('jarvis', 'jarvis-media.service'), false);
  assert.equal(allowed('jarvis', 'jarvis-update.service', 'stop'), false);
  assert.equal(allowed('jarvis', 'jarvis-update.service', 'start', 'org.freedesktop.systemd1.manage-unit-files'), false);
  assert.match(s.calls(), /daemon-reload/);
});
