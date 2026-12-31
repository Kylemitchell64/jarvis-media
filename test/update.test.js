'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, json } = require('./helpers');
const { createUpdate, launchDetached, greenShas, pickTarget, cleanTitle, REFUSALS, CHECK_EVERY_MS } = require('../src/update');

// Made-up commits: 40 hex digits, the shape git prints.
const HEAD = '1'.repeat(40);
const GREEN = '2'.repeat(40);
const TIP = '3'.repeat(40);
const OLDER = '4'.repeat(40);
const RUN_LIMIT_MS = 20 * 60 * 1000;
const WRITE = { 'x-requested-with': 'jarvis' };

const TAILNET = {
  ACCESS_MODE: 'tailscale',
  ACCESS_OWNERS: 'owner@example.com',
  ACCESS_MEMBERS: 'kid@example.com',
  PUBLIC_URL: 'https://jarvis.example.ts.net',
};
/** The headers Tailscale Serve adds for a signed-in tailnet user. */
const viaServe = (/** @type {string} */ login) => ({
  'x-forwarded-for': '100.101.102.103',
  'tailscale-user-login': login,
  'tailscale-user-name': 'Someone',
});

/** @param {string} code */
const failure = (code) => Object.assign(new Error(`fake ${code}`), { code });

/**
 * What git and gh say on a healthy copy: main, no local changes, one green
 * commit (GREEN) behind the tip (TIP), which CI has not passed yet.
 */
const GOOD = {
  'git rev-parse --abbrev-ref HEAD': 'main\n',
  'git status --porcelain': '',
  'git fetch --quiet origin main': '',
  'gh run list --workflow ci.yml --branch main --status success --limit 30 --json headSha': JSON.stringify([{ headSha: GREEN }, { headSha: OLDER }]),
  'git rev-list --max-count=30 origin/main': `${TIP}\n${GREEN}\n${OLDER}\n`,
  'git rev-parse HEAD': `${HEAD}\n`,
  [`git merge-base --is-ancestor ${HEAD} ${GREEN}`]: '',
  [`git rev-list --count ${HEAD}..${GREEN}`]: '3\n',
  [`git log --max-count=5 --format=%s ${HEAD}..${GREEN}`]: 'Fix the poster cache\n\nAdd the About panel  \n',
};

/**
 * A stand-in for git and gh: answers by the whole command line, and fails for
 * any command the table does not name. Every command is recorded.
 * @param {Record<string, string | Error>} table
 */
function fakeRun(table) {
  /** @type {string[]} */
  const calls = [];
  /** @type {import('../src/update').RunCommand} */
  const run = async (file, args) => {
    const key = [file, ...args].join(' ');
    calls.push(key);
    if (!(key in table)) throw failure('NOANSWER');
    const answer = table[key];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { run, calls };
}

/** A folder that looks like the live copy: a git checkout unless told otherwise. */
function checkout({ git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-update-'));
  if (git) fs.writeFileSync(path.join(root, '.git'), 'gitdir: ../elsewhere\n');
  return root;
}

/**
 * The update module with fakes: a clock the test moves, a launch that records
 * its calls, and a process that stays alive until the test says otherwise.
 * @param {string} root
 * @param {object} [options]
 * @param {Record<string, string | Error>} [options.table]
 * @param {(file: string, args: string[], options: object) => number} [options.launch]
 * @param {string} [options.runningCommit]
 */
function makeUpdate(root, { table = GOOD, launch, runningCommit = 'abc1234' } = {}) {
  const fake = fakeRun(table);
  /** @type {{ file: string, args: string[], options: { cwd: string, logFile: string } }[]} */
  const launches = [];
  const clock = { now: 1_700_000_000_000 };
  const alive = { value: true };
  /** @type {{ warn: string[], info: string[], error: string[] }} */
  const logged = { warn: [], info: [], error: [] };
  const logger = {
    debug: () => undefined,
    info: (/** @type {string} */ m) => logged.info.push(m),
    warn: (/** @type {string} */ m) => logged.warn.push(m),
    error: (/** @type {string} */ m) => logged.error.push(m),
  };
  const update = createUpdate({
    rootDir: root,
    dataDir: path.join(root, 'data'),
    logFile: path.join(root, 'logs', 'update.log'),
    runningCommit,
    logger: /** @type {any} */ (logger),
    now: () => clock.now,
    platform: 'win32',
    run: fake.run,
    launch: (file, args, options) => {
      launches.push({ file, args, options });
      return launch ? launch(file, args, options) : 4242;
    },
    isAlive: () => alive.value,
  });
  return { update, calls: fake.calls, launches, clock, alive, logged };
}

// --- Pure helpers ----------------------------------------------------------

test('update: green commits are read from gh JSON, and only real commit ids are kept', () => {
  assert.throws(() => greenShas({}), /not return a list/);
  const green = greenShas([{ headSha: GREEN }, { headSha: 'not a commit' }, {}]);
  assert.deepEqual([...green], [GREEN]);
  assert.equal(greenShas([]).size, 0);
});

test('update: the target is the first commit, newest first, that CI passed', () => {
  assert.equal(pickTarget(`${TIP}\n${GREEN}\n${OLDER}\n`, new Set([GREEN, OLDER])), GREEN);
  assert.equal(pickTarget(`${TIP}\n${OLDER}\n`, new Set([GREEN])), '');
});

test('update: commit titles are one short line each', () => {
  assert.equal(cleanTitle('  Add\tthe  About panel '), 'Add the About panel');
  assert.equal(cleanTitle('x'.repeat(300)).length, 120);
});

// --- Availability, as scripts\update.ps1 decides it -----------------------

test('update: a newer green commit is offered, with its size and the first titles', async () => {
  const { update } = makeUpdate(checkout());
  const s = await update.status();
  assert.equal(s.state, 'available');
  assert.equal(s.target, GREEN.slice(0, 7), 'the newest commit CI passed, not the unfinished tip');
  assert.equal(s.behind, 3);
  assert.deepEqual(s.titles, ['Fix the poster cache', 'Add the About panel']);
  assert.equal(s.current, 'abc1234');
  assert.equal(s.canStart, true);
  assert.match(s.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('update: the copy already on the newest green commit is current, and nothing starts', async () => {
  const { update, launches } = makeUpdate(checkout(), {
    table: { ...GOOD, 'git rev-parse HEAD': `${GREEN}\n` },
    runningCommit: GREEN.slice(0, 7),
  });
  assert.equal((await update.status()).state, 'current');
  await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.status === 409 && /newest version/.test(err.message));
  assert.equal(launches.length, 0);
});

test('update: a new version that is checked out but not running is still offered', async () => {
  const update = makeUpdate(checkout(), { table: {
    ...GOOD,
    'git rev-parse HEAD': `${GREEN}\n`,
    [`git merge-base --is-ancestor abc1234 ${GREEN}`]: '',
    [`git rev-list --count abc1234..${GREEN}`]: '1\n',
    [`git log --max-count=5 --format=%s abc1234..${GREEN}`]: 'Cut off halfway\n',
  } }).update;
  const status = await update.status();
  assert.equal(status.state, 'available');
  assert.deepEqual(status.titles, ['Cut off halfway']);
});

test('update: a deploy cut off by a reboot is offered again; one that is under way is left alone', async () => {
  const root = checkout();
  const marker = path.join(root, 'logs', 'deploy-in-progress');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, `${HEAD}\r\n`);
  const make = () => makeUpdate(root, { runningCommit: GREEN.slice(0, 7), table: { ...GOOD, 'git rev-parse HEAD': `${GREEN}\n` } });
  const now = 1_700_000_000;
  fs.utimesSync(marker, now - 60, now - 60);
  assert.equal((await make().update.status()).state, 'unknown');
  fs.utimesSync(marker, now - 86400, now - 86400);
  assert.equal((await make().update.status()).state, 'available');
});

test('update: a green commit behind this copy is not offered, so the page never rolls back', async () => {
  const { update } = makeUpdate(checkout(), {
    // git exits 1 for "not an ancestor": the answer, not a failure.
    table: { ...GOOD, [`git merge-base --is-ancestor ${HEAD} ${GREEN}`]: Object.assign(new Error('not an ancestor'), { code: 1 }) },
  });
  assert.equal((await update.status()).state, 'current');
});

test('update: no green commit among the last 30 is unknown, not an error', async () => {
  const { update, launches } = makeUpdate(checkout(), {
    table: { ...GOOD, 'gh run list --workflow ci.yml --branch main --status success --limit 30 --json headSha': '[]', 'git rev-list --max-count=30 origin/main': `${TIP}\n` },
  });
  assert.equal((await update.status()).state, 'unknown');
  await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.status === 409);
  assert.equal(launches.length, 0);
});

test('update: local changes, another branch and a ZIP install are each refused, and nothing starts', async () => {
  const cases = [
    { reason: 'local-changes', root: checkout(), table: { ...GOOD, 'git status --porcelain': ' M src/app.js\n' } },
    { reason: 'other-branch', root: checkout(), table: { ...GOOD, 'git rev-parse --abbrev-ref HEAD': 'feat/x\n' } },
    { reason: 'not-git', root: checkout({ git: false }), table: GOOD },
    { reason: 'not-git', root: checkout(), table: { ...GOOD, 'git rev-parse --abbrev-ref HEAD': failure('ENOENT') } },
  ];
  for (const { reason, root, table } of cases) {
    const { update, launches } = makeUpdate(root, { table });
    const s = await update.status();
    assert.equal(s.state, 'unsupported', reason);
    assert.equal(s.reason, reason);
    assert.equal(s.canStart, false);
    await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.status === 409 && err.message === REFUSALS[reason], reason);
    assert.equal(launches.length, 0, `${reason}: no script started`);
  }
});

test('update: a ZIP install never runs git or gh at all', async () => {
  const { update, calls } = makeUpdate(checkout({ git: false }));
  await update.status();
  assert.deepEqual(calls, []);
});

test('update: GitHub or git failing is quiet: unknown, nothing started, and the log has no detail', async () => {
  const { update, launches, logged } = makeUpdate(checkout(), {
    table: { ...GOOD, 'git fetch --quiet origin main': failure('ETIMEDOUT') },
  });
  const s = await update.status();
  assert.equal(s.state, 'unknown');
  assert.equal(s.canStart, false);
  await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.status === 409 && /nothing was started/.test(err.message));
  assert.equal(launches.length, 0);
  assert.deepEqual(logged.warn, ['update check did not finish', 'update check did not finish'], 'one warning per check, no upstream text');
});

test('update: GitHub is asked at most once every few hours, however often the page asks', async () => {
  const { update, calls, clock } = makeUpdate(checkout());
  await update.status();
  await update.status();
  await update.status();
  assert.equal(calls.filter((c) => c.startsWith('git fetch')).length, 1);
  clock.now += CHECK_EVERY_MS + 1000;
  await update.status();
  assert.equal(calls.filter((c) => c.startsWith('git fetch')).length, 2);
});

// --- Starting it ------------------------------------------------------------

test('update: start runs scripts\\update.ps1 with fixed arguments, detached, logging to logs\\update.log', async () => {
  const root = checkout();
  const { update, launches } = makeUpdate(root);
  const s = await update.startUpdate();
  assert.equal(launches.length, 1);
  assert.equal(launches[0].file, process.execPath);
  assert.deepEqual(launches[0].args, [path.join(root, 'scripts', 'run-update.js')]);
  assert.equal(launches[0].options.cwd, root);
  assert.equal(launches[0].options.logFile, path.join(root, 'logs', 'update.log'));
  assert.equal(s.state, 'updating');
  assert.equal(s.canStart, false);
  assert.match(s.startedAt, /^\d{4}-/);
});

test('update: only one run at a time, and a finished run is no longer counted', async () => {
  const { update, launches, alive } = makeUpdate(checkout());
  const [first, second] = await Promise.allSettled([update.startUpdate(), update.startUpdate()]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(/** @type {any} */ (second.reason).status, 409);
  assert.equal(launches.length, 1, 'two clicks start one script');

  await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.status === 409 && /already running/.test(err.message));
  alive.value = false;
  assert.equal((await update.status()).state, 'available');
  await update.startUpdate();
  assert.equal(launches.length, 2);
});

test('update: a run that never finishes stops blocking after the time limit', async () => {
  const { update, clock } = makeUpdate(checkout());
  await update.startUpdate();
  assert.equal((await update.status()).state, 'updating');
  clock.now += RUN_LIMIT_MS + 1000;
  assert.equal((await update.status()).state, 'available');
});

test('update: a script that will not start gives a plain error, and leaves no run record', async () => {
  const root = checkout();
  const { update } = makeUpdate(root, {
    launch: () => {
      throw failure('ENOENT');
    },
  });
  await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => {
    assert.equal(err.status, 500);
    assert.equal(err.message, 'Could not start the update. See logs\\jarvis.log.');
    return !err.message.includes(root);
  });
  assert.equal(fs.existsSync(path.join(root, 'data', 'update-run.json')), false);
});

// --- Through the server -----------------------------------------------------

test('update routes: the owner sees the offer, members and access tokens are refused, and nothing starts for them', async (t) => {
  const root = checkout();
  const fake = fakeRun(GOOD);
  /** @type {unknown[][]} */
  const launched = [];
  const app = await startApp({
    env: TAILNET,
    rootDir: root,
    updateOptions: { platform: 'win32', run: fake.run, launch: (...args) => (launched.push(args), 4242) },
  });
  t.after(app.close);

  const owner = await app.api('/api/update', { headers: viaServe('owner@example.com') });
  assert.equal(owner.status, 200);
  assert.equal(owner.data.state, 'available');

  const member = await app.api('/api/update', { headers: viaServe('kid@example.com') });
  assert.equal(member.status, 403);
  assert.equal(member.data.error, 'Only the owner can do that.');
  const memberStart = await app.api('/api/update', { method: 'POST', headers: { ...viaServe('kid@example.com'), ...WRITE } });
  assert.equal(memberStart.status, 403);

  const { token } = await app.services.access.createToken('reader');
  const agent = await app.api('/api/update', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(agent.status, 403);
  assert.equal(agent.data.error, 'Access tokens are read-only.');
  assert.equal(launched.length, 0);
});

test('update routes: a start from another site is refused, and the body cannot change the command', async (t) => {
  const root = checkout();
  const fake = fakeRun(GOOD);
  /** @type {{ args: string[] }[]} */
  const launched = [];
  const app = await startApp({
    rootDir: root,
    updateOptions: { platform: 'win32', run: fake.run, launch: (_file, args) => (launched.push({ args }), 4242), isAlive: () => true },
  });
  t.after(app.close);

  const crossSite = await app.api('/api/update', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site', ...WRITE } });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.data.error, 'Cross-site request refused');
  assert.equal(launched.length, 0);

  const hostile = { commit: 'deadbeef', args: ['-Command', 'Remove-Item -Recurse C:\\'], command: 'calc.exe' };
  const started = await app.api('/api/update', { method: 'POST', body: hostile, headers: WRITE });
  assert.equal(started.status, 202);
  assert.equal(started.data.state, 'updating');
  assert.deepEqual(launched[0].args, [path.join(root, 'scripts', 'run-update.js')]);
  assert.ok(!JSON.stringify(started.data).includes(root), 'no paths in the answer');
});

test('update routes: a ZIP install shows no offer and refuses to start, with a plain message', async (t) => {
  const app = await startApp({ updateOptions: { platform: 'win32', run: fakeRun(GOOD).run, launch: () => 4242 } });
  t.after(app.close);
  const s = await app.api('/api/update');
  assert.equal(s.status, 200);
  assert.equal(s.data.state, 'unsupported');
  assert.equal(s.data.reason, 'not-git');
  const started = await app.api('/api/update', { method: 'POST', headers: WRITE });
  assert.equal(started.status, 409);
  assert.equal(started.data.error, REFUSALS['not-git']);
});

test('update routes: a failed check never breaks the page', async (t) => {
  const root = checkout();
  const app = await startApp({
    rootDir: root,
    updateOptions: { platform: 'win32', run: fakeRun({ ...GOOD, 'git fetch --quiet origin main': failure('ENOTFOUND') }).run, launch: () => 4242 },
  });
  t.after(app.close);
  const s = await app.api('/api/update');
  assert.equal(s.status, 200);
  assert.equal(s.data.state, 'unknown');
  assert.equal((await app.api('/api/health')).status, 200);
});

// --- Linux ------------------------------------------------------------------

const SHOW = 'systemctl show --property=LoadState,ActiveState jarvis-update.service';
const START = 'systemctl start --no-block jarvis-update.service';
const unitSays = (/** @type {string} */ load, /** @type {string} */ active) => `LoadState=${load}\nActiveState=${active}\n`;
const GIT_ONLY = Object.fromEntries(Object.entries(GOOD).filter(([command]) => !command.startsWith('gh ')));
const LINUX = {
  ...GIT_ONLY,
  'git config --get remote.origin.url': 'https://github.com/example/jarvis-media.git\n',
  [SHOW]: unitSays('loaded', 'inactive'),
  [START]: '',
};

/** @param {{ table?: Record<string, string | Error>, idle?: boolean, root?: string }} [options] */
function makeLinux({ table = LINUX, idle = true, root = checkout() } = {}) {
  const answers = { ...table };
  const fake = fakeRun(answers);
  /** @type {string[]} */
  const asked = [];
  const clock = { now: 1_700_000_000_000 };
  const update = createUpdate({
    rootDir: root,
    dataDir: path.join(root, 'data'),
    logFile: path.join(root, 'logs', 'update.log'),
    runningCommit: 'abc1234',
    logger: /** @type {any} */ ({ debug() {}, info() {}, warn() {}, error() {} }),
    platform: 'linux',
    now: () => clock.now,
    run: fake.run,
    launch: () => { throw new Error('Linux starts the unit, never a script'); },
    idle: async () => idle,
    request: /** @type {any} */ (async (/** @type {string} */ url) => {
      asked.push(url);
      return Response.json({ workflow_runs: [{ head_sha: GREEN }, { head_sha: OLDER }] });
    }),
  });
  return { update, answers, calls: fake.calls, asked, clock };
}

test('update on Linux: the green runs come from GitHub\'s public API, without gh', async () => {
  const { update, asked, calls } = makeLinux();
  const s = await update.status();
  assert.equal(s.state, 'available');
  assert.equal(s.target, GREEN.slice(0, 7));
  assert.equal(s.log, 'logs/deploy.log on the server');
  assert.deepEqual(asked, ['https://api.github.com/repos/example/jarvis-media/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=30']);
  assert.ok(!calls.some((c) => c.startsWith('gh ')));
});

test('update on Linux: the button starts the fixed unit, and the unit says when it runs', async () => {
  const { update, answers, calls, clock } = makeLinux();
  assert.equal((await update.startUpdate()).state, 'updating');
  assert.deepEqual(calls.filter((c) => c.startsWith('systemctl start')), [START]);
  await assert.rejects(update.startUpdate(), /already running/);

  clock.now += 60 * 1000;
  answers[SHOW] = unitSays('loaded', 'activating');
  assert.equal((await update.status()).state, 'updating', 'a restarted server asks the unit');
  answers[SHOW] = unitSays('loaded', 'failed');
  assert.equal((await update.status()).state, 'available');
});

test('update on Linux: nothing starts while something plays', async () => {
  const { update, calls } = makeLinux({ idle: false });
  await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.status === 409 && /playing/.test(err.message));
  assert.ok(!calls.includes(START));
});

test('update on Linux: the button refuses while a Live TV screen is on', async (t) => {
  const fake = fakeRun(LINUX);
  const app = await startApp({
    rootDir: checkout(),
    updateOptions: { platform: 'linux', run: fake.run },
    upstream: ({ url }) => {
      if (url.host === 'api.github.com') return json({ workflow_runs: [{ head_sha: GREEN }] });
      return url.pathname === '/status/sessions' ? json({ MediaContainer: {} }) : undefined;
    },
  });
  t.after(app.close);
  // Turning a real screen on needs a library and a converter.
  app.services.liveTv.watching = () => true;
  const refused = await app.api('/api/update', { method: 'POST', headers: WRITE });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /playing/);
  assert.ok(!fake.calls.includes(START));
  app.services.liveTv.watching = () => false;
  assert.equal((await app.api('/api/update', { method: 'POST', headers: WRITE })).status, 202);
  assert.ok(fake.calls.includes(START));
});

test('update on Linux: a copy without git is not told about the updater', async () => {
  const { update, answers } = makeLinux({ root: checkout({ git: false }) });
  answers['systemctl show --property=LoadState,ActiveState jarvis-update.service'] = unitSays('not-found', 'inactive');
  assert.equal((await update.status()).reason, 'not-git');
});

test('update on Linux: without the unit the page is told that updates are by hand', async () => {
  for (const show of [unitSays('not-found', 'inactive'), failure('ENOENT')]) {
    const { update, calls, asked } = makeLinux({ table: { ...LINUX, [SHOW]: show } });
    const s = await update.status();
    assert.equal(s.state, 'unsupported');
    assert.equal(s.reason, 'no-updater');
    await assert.rejects(update.startUpdate(), (/** @type {any} */ err) => err.message === REFUSALS['no-updater']);
    assert.ok(!calls.includes(START));
    assert.deepEqual(asked, []);
  }
});

test('update on Windows: the same answers as before, and systemd is never asked', async () => {
  const { update, calls } = makeUpdate(checkout());
  const s = await update.startUpdate();
  assert.equal(s.log, 'logs\\update.log on the PC');
  assert.ok(!calls.some((c) => c.startsWith('systemctl')));
});

// The other tests fake the launch. PowerShell exits at once when it is started
// detached, so this one runs the real launcher and runner on a harmless script.
test('update: the real launch runs the script and writes its log', { skip: process.platform !== 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'run-update.js'), path.join(root, 'scripts', 'run-update.js'));
  fs.writeFileSync(path.join(root, 'scripts', 'update.ps1'), "Write-Host 'RESULT: ok - test'\r\n");
  const logFile = path.join(root, 'logs', 'update.log');

  launchDetached(process.execPath, [path.join(root, 'scripts', 'run-update.js')], { cwd: root, logFile });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !fs.readFileSync(logFile, 'utf8').includes('RESULT:')) await new Promise((r) => setTimeout(r, 200));
  assert.match(fs.readFileSync(logFile, 'utf8'), /RESULT: ok - test/);
});
