'use strict';

/**
 * Everything ci.yml checks, on this computer: `npm run check:all`. For a merge
 * while GitHub's checks are not running. It names the commit
 * it checked, so it refuses to start with changes that are not committed, and
 * it says which checks could not run instead of passing them.
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const TAIL_LINES = 40;

/** Long values next to words like "key", and names of the tailnet. Rough: gitleaks replaces it when installed. */
const SECRET_LIKE = /(key|token|password|secret)["']?\s*[:=]\s*["'][A-Za-z0-9_-]{16,}|\btail[0-9a-f]{6}\.ts\.net/i;

/** @param {string} command @param {string[]} args @param {boolean} [shell] npm is a script on Windows */
function run(command, args, shell = false) {
  const r = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', shell, maxBuffer: 64 * 1024 * 1024 });
  return { missing: Boolean(r.error), ok: r.status === 0, output: `${r.stdout || ''}${r.stderr || ''}` };
}
const git = (/** @type {string[]} */ ...args) => run('git', args).output.trim();

function secrets() {
  const real = run('gitleaks', ['git', '.', '--redact', '--no-banner', '--exit-code', '1']);
  if (!real.missing) return { ...real, note: '' };
  const added = git('diff', 'origin/main...HEAD', '--', '.', ':!package-lock.json').split('\n').filter((l) => l.startsWith('+') && SECRET_LIKE.test(l));
  // Line numbers only: what it found may be a secret.
  return { missing: false, ok: added.length === 0, output: `${added.length} added lines look like secrets`, note: 'rough check of the added lines only: gitleaks is not installed' };
}

const npm = (/** @type {string[]} */ ...args) => () => ({ ...run('npm', args, true), note: '' });
/** @type {Array<[string, () => { missing: boolean, ok: boolean, output: string, note: string }]>} */
const CHECKS = [
  ['Lint', npm('run', 'lint')],
  ['Types', npm('run', 'typecheck')],
  ['Tests', npm('test')],
  ['Browser tests', npm('run', 'test:browser')],
  ['Dependency audit', npm('audit', '--omit=dev', '--audit-level=high')],
  ['PowerShell files', () => ({ ...run(process.platform === 'win32' ? 'powershell.exe' : 'pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', '.github/scripts/Test-PowerShell.ps1']), note: '' })],
  ['Secrets', secrets],
];

if (git('status', '--porcelain')) {
  console.error('There are changes that are not committed. Commit them first: the result is about one commit.');
  process.exit(2);
}
const commit = git('rev-parse', 'HEAD');
const results = CHECKS.map(([name, check]) => {
  const r = check();
  const state = r.missing ? 'NOT RUN' : r.ok ? 'ok' : 'FAILED';
  console.log(`${state.padEnd(8)} ${name}${r.note ? ` (${r.note})` : ''}`);
  if (state === 'FAILED') console.log(r.output.split('\n').slice(-TAIL_LINES).join('\n'));
  return state;
});
const moved = git('rev-parse', 'HEAD') !== commit || git('status', '--porcelain') !== '';
if (moved) console.error('The checkout changed while the checks ran, so the result does not count.');
const failed = moved || results.includes('FAILED');
console.log(`${failed ? 'FAILED' : 'PASSED'} ${commit}`);
process.exit(failed ? 1 : 0);
