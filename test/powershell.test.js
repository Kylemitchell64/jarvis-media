'use strict';

// The Windows scripts, run in Windows PowerShell in a folder of their own. They
// change a real PC when run whole, so each test takes only the part it is about
// out of the script, and everything that part calls is a stand-in.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const options = { skip: process.platform === 'win32' ? false : 'Windows PowerShell only', concurrency: 4 };

// Get-Part <script> <kind> <text>: the source of one function, or of the first
// if-statement whose condition contains the text.
const GET_PART = `
$ErrorActionPreference = 'Stop'
function Get-Part([string]$File, [string]$Kind, [string]$Text) {
    $ast = [Management.Automation.Language.Parser]::ParseFile($File, [ref]$null, [ref]$null)
    $found = $ast.Find({ param($n)
        if ($Kind -eq 'function') { return $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Text }
        return $n -is [Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text.Contains($Text)
    }, $true)
    if (-not $found) { throw "no $Kind $Text in $File" }
    return $found.Extent.Text
}
function Ok([string]$t) { }
function Say([string]$t) { }
function Step([string]$t) { }
function Warn([string]$t) { Write-Output "WARN $t" }
`;

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/**
 * Runs a script in `dir`, with the repository's own folder as $Repo.
 * @param {string} dir @param {string} script @param {Record<string, string>} [env]
 * @returns {Promise<{ out: string, code: number }>}
 */
function run(dir, script, env = {}) {
  const file = path.join(dir, `test-${Math.random().toString(36).slice(2)}.ps1`);
  fs.writeFileSync(file, `$Repo = '${ROOT}'\n${GET_PART}\n${script}`);
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { cwd: dir, env: { ...process.env, ...env }, timeout: 60000 }, (err, stdout, stderr) => {
      resolve({ out: `${stdout}${stderr}`.replace(/\r/g, '').trim(), code: err ? Number(err.code) || 1 : 0 });
    });
  });
}

describe('Windows scripts', options, () => {
it('install: an old .env keeps the site tailnet-only, and comments behind a value are not part of it', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, '.env'), [
    'PORT=8099   # moved', 'DELETE_PIN="12#4"', 'ACCESS_MODE=tailscale  # not on the LAN',
    'ACCESS_OWNERS=a@example.com, b@example.com', 'ACCESS_MEMBERS=*', 'PUBLIC_URL=https://jarvis.example.ts.net', 'ALLOWED_HOSTS=films.example',
  ].join('\r\n'));
  const { out } = await run(dir, `
. "$Repo\\scripts\\common.ps1"
$cfg = Get-Content "$Repo\\jarvis-config.example.json" -Raw | ConvertFrom-Json
$oldEnv = '${path.join(dir, '.env')}'
Invoke-Expression (Get-Part "$Repo\\scripts\\install.ps1" 'if' '$oldEnv')
@{ port = $cfg.port; pin = $cfg.deletePin; access = $cfg.access; hosts = $cfg.allowedHosts } | ConvertTo-Json -Compress -Depth 5
$ProjectDir = '${dir}'; $ConfigFile = '${path.join(dir, 'none.json')}'
Get-JarvisPort`);
  const [json, port] = out.split('\n');
  const got = JSON.parse(json);
  assert.deepEqual(got.access, { mode: 'tailscale', owners: ['a@example.com', 'b@example.com'], members: '*', publicUrl: 'https://jarvis.example.ts.net' });
  assert.deepEqual([got.port, got.pin, got.hosts], [8099, '12#4', ['films.example']]);
  assert.equal(port, '8099');
});

it('enable-tailscale -Disable: finishes although Tailscale prints a warning, leaves Jellyfin published and qBittorrent on this PC only', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'tailscale.cmd'), `@echo off\r\necho %*>>"%~dp0calls.txt"\r\nif "%2"=="status" type "%~dp0serve.json"\r\necho Warning: client version differs 1>&2\r\n`);
  const disable = () => run(dir, `
. "$Repo\\scripts\\common.ps1"
$Disable = $true; $port = 8090
$TailscaleExe = '${path.join(dir, 'tailscale.cmd')}'
function Read-JarvisConfig { [pscustomobject]@{} }
function Set-Access($cfg, $values) { Write-Output "access $($values.mode)" }
function Save-Config($cfg) { }
function Set-QbtWebUiAddress($address) { Write-Host "qbt $address"; $true }
function Restart-JarvisAndWait { Write-Host 'restarted'; $true }
Invoke-Expression (Get-Part "$Repo\\scripts\\admin\\enable-tailscale.ps1" 'if' '$Disable')`);
  fs.writeFileSync(path.join(dir, 'serve.json'), '{ "TCP": { "8920": { "HTTPS": true } } }');
  const { out, code } = await disable();
  assert.deepEqual([code, out], [0, 'access lan\nrestarted']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split(/\s*\r?\n/), ['serve --https=443 off', 'serve --http=80 off', 'serve status --json']);
  fs.writeFileSync(path.join(dir, 'serve.json'), '{ "TCP": { "443": { "HTTPS": true } } }');
  assert.match((await disable()).out, /^WARN The site is still published/);
});

it('update: a second deploy is refused while one runs, and a missing npm is a failed install', async (t) => {
  const dir = tempDir(t);
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  execFileSync('git', ['init', '--quiet', dir]);
  fs.mkdirSync(path.join(dir, 'logs'));
  const { out } = await run(dir, `
$held = [IO.File]::Open('${path.join(dir, 'logs', 'deploy.lock')}', 'OpenOrCreate', 'ReadWrite', 'None')
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '${path.join(dir, 'scripts', 'update.ps1')}'
$held.Close()
$ErrorActionPreference = 'Continue'
Invoke-Expression (Get-Part "$Repo\\scripts\\update.ps1" 'function' 'Install-Packages')
cmd /c exit 0
$env:Path = ''
"installed: $(Install-Packages 2>$null)"`);
  assert.match(out, /RESULT: failed - another deploy is running/);
  assert.match(out, /installed: False/);
});

it('update: an install that cannot run is rolled back, with the config from before', async (t) => {
  // The restart, the task scheduler, npm and the health check are stand-ins:
  // the real ones would act on the Jarvis that runs on this PC.
  const dir = tempDir(t);
  const live = path.join(dir, 'live');
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', '-C', live, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(live, 'scripts'), { recursive: true });
  for (const script of ['restart.ps1', 'get-tv-app.ps1']) fs.writeFileSync(path.join(live, 'scripts', script), 'exit 0\r\n');
  fs.writeFileSync(path.join(live, '.gitignore'), 'logs/\nbackups/\njarvis-config.json\n');
  fs.writeFileSync(path.join(live, 'jarvis-config.json'), '{ "port": 8099 }');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', live]);
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', path.join(dir, 'origin.git')]);
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', path.join(dir, 'origin.git'));
  git('add', '.');
  git('commit', '--quiet', '-m', 'old');
  const old = git('rev-parse', 'HEAD');
  git('commit', '--quiet', '--allow-empty', '-m', 'new');
  git('push', '--quiet', 'origin', 'main');
  const next = git('rev-parse', 'HEAD');
  git('reset', '--quiet', '--hard', old);
  const { out } = await run(dir, `
$ErrorActionPreference = 'Continue'
$global:installs = 0
function global:npm {
    $global:installs++
    if ($global:installs -eq 1) { Set-Content '${path.join(live, 'jarvis-config.json')}' 'changed'; Start-NoSuchProgram }
    $global:LASTEXITCODE = 0
}
function global:Get-ScheduledTask { }
function global:Invoke-RestMethod { [pscustomobject]@{ ok = $true; commit = "$(git -C '${live}' rev-parse HEAD)" } }
& '${path.join(live, 'scripts', 'update.ps1')}' -SkipCiCheck -SkipTrial`);
  assert.match(out, /RESULT: failed - .* was rolled back \(npm ci failed\)\. Back on .* and healthy/);
  assert.equal(git('rev-parse', 'HEAD'), old);
  assert.equal(fs.readFileSync(path.join(live, 'jarvis-config.json'), 'utf8'), '{ "port": 8099 }');
  assert.match(fs.readFileSync(path.join(live, 'logs', 'deploy.log'), 'utf8'), new RegExp(`rolled-back ${old.slice(0, 7)} -> ${next.slice(0, 7)} npm ci failed`));
  assert.equal(fs.existsSync(path.join(live, 'logs', 'deploy-in-progress')), false);
});

it('enable-golinks: joined means the tailnet knows the device, not that a file is there', async (t) => {
  const dir = tempDir(t);
  const joined = async (/** @type {string} */ peers) => {
    fs.writeFileSync(path.join(dir, 'status.json'), `{ "Peer": ${peers} }`);
    fs.writeFileSync(path.join(dir, 'tailscale.cmd'), '@type "%~dp0status.json"\r\n@echo warning 1>&2\r\n');
    return (await run(dir, `
. "$Repo\\scripts\\common.ps1"
$TailscaleExe = '${path.join(dir, 'tailscale.cmd')}'
Invoke-Expression (Get-Part "$Repo\\scripts\\admin\\enable-golinks.ps1" 'function' 'Test-GoJoined')
Invoke-Expression (Get-Part "$Repo\\scripts\\admin\\enable-golinks.ps1" 'function' 'Get-GoDevices')
"$(Test-GoJoined) $(Test-GoJoined @('k2'))"`)).out;
  };
  assert.equal(await joined('{ "k1": { "DNSName": "google-tv.example.ts.net.", "Online": true } }'), 'False False');
  assert.equal(await joined('null'), 'False False');
  assert.equal(await joined('{ "k1": { "DNSName": "tv.example.ts.net.", "Online": true }, "k2": { "DNSName": "go.example.ts.net.", "Online": true } }'), 'True False', 'the one that was there before is not the new one');
  assert.equal(await joined('{ "k2": { "DNSName": "go.example.ts.net.", "Online": false } }'), 'False False', 'left from an earlier install');
});

it('enable-jellyfin: before the wizard is done only this PC can open it', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'network.xml');
  fs.writeFileSync(file, '<?xml version="1.0" encoding="utf-8"?>\n<NetworkConfiguration><EnableIPv6>false</EnableIPv6><LocalNetworkAddresses /></NetworkConfiguration>');
  const { out } = await run(dir, `
Invoke-Expression (Get-Part "$Repo\\scripts\\admin\\enable-jellyfin.ps1" 'function' 'Set-LoopbackOnly')
Set-LoopbackOnly '${file}'
Set-LoopbackOnly '${file}'
Set-LoopbackOnly '${path.join(dir, 'none', 'network.xml')}'
Set-LoopbackOnly '${path.join(dir, 'new.xml')}'
Invoke-Expression (Get-Part "$Repo\\scripts\\admin\\enable-jellyfin.ps1" 'function' 'Test-LoopbackOnly')
foreach ($name in 'network.xml', 'new.xml', 'other.xml') { Test-LoopbackOnly (Join-Path '${dir}' $name) }`);
  assert.equal(out, 'True\nTrue\nFalse\nTrue\nTrue\nTrue\nFalse');
  assert.match(fs.readFileSync(path.join(dir, 'new.xml'), 'utf8').replace(/\s+/g, ''), /<NetworkConfiguration><LocalNetworkAddresses><string>127\.0\.0\.1<\/string><\/LocalNetworkAddresses><\/NetworkConfiguration>$/);
  assert.match(fs.readFileSync(file, 'utf8').replace(/\s+/g, ''), /<EnableIPv6>false<\/EnableIPv6><LocalNetworkAddresses><string>127\.0\.0\.1<\/string><\/LocalNetworkAddresses>/);
});

it('search tools: a new version that does not unpack leaves the installed one in place', async (t) => {
  const dir = tempDir(t);
  const tools = path.join(dir, 'tools');
  fs.mkdirSync(path.join(tools, 'Jackett'), { recursive: true });
  fs.writeFileSync(path.join(tools, 'Jackett', 'JackettConsole.exe'), 'old');
  fs.writeFileSync(path.join(dir, 'broken.zip'), 'not a zip');
  fs.mkdirSync(path.join(dir, 'new', 'Jackett'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'new', 'Jackett', 'JackettConsole.exe'), 'new');
  execFileSync(path.join(String(process.env.SystemRoot), 'System32', 'tar.exe'), ['-a', '-cf', path.join(dir, 'good.zip'), '-C', path.join(dir, 'new'), 'Jackett']);
  const { out } = await run(dir, `
. "$Repo\\server-tools\\tool-downloads.ps1"
$ErrorActionPreference = 'Continue'
foreach ($zip in 'broken.zip', 'good.zip') {
    try { Expand-Tool (Join-Path '${dir}' $zip) '${tools}' 'Jackett' 'JackettConsole.exe' { Write-Output 'stopped' } 2>$null } catch { "$_" }
    Get-Content '${path.join(tools, 'Jackett', 'JackettConsole.exe')}'
}`);
  assert.equal(out, 'Jackett did not unpack; the installed version was kept\nold\nstopped\nnew');
  assert.deepEqual(fs.readdirSync(tools), ['Jackett']);
});

it('install: says so when WARP is switched off but qBittorrent still uses its proxy', async (t) => {
  const dir = tempDir(t);
  const ini = path.join(dir, 'qBittorrent.ini');
  const left = async (/** @type {string} */ type) => {
    fs.writeFileSync(ini, `[Network]\r\nProxy\\IP=127.0.0.1\r\nProxy\\Port=@Variant(\\0\\0\\0\\x85\\x9c@)\r\nProxy\\Type=${type}\r\n`);
    return (await run(dir, `
Invoke-Expression (Get-Part "$Repo\\scripts\\install.ps1" 'function' 'Test-WarpProxyLeft')
Test-WarpProxyLeft '${ini}'`)).out;
  };
  assert.equal(await left('SOCKS5'), 'True');
  assert.equal(await left('None'), 'False');
});

it('install: an old .env without members lets nobody else in', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, '.env'), 'ACCESS_MODE=tailscale\r\nACCESS_OWNERS=a@example.com');
  const { out } = await run(dir, `
. "$Repo\\scripts\\common.ps1"
$cfg = Get-Content "$Repo\\jarvis-config.example.json" -Raw | ConvertFrom-Json
$oldEnv = '${path.join(dir, '.env')}'
Invoke-Expression (Get-Part "$Repo\\scripts\\install.ps1" 'if' '$oldEnv')
ConvertTo-Json @{ members = $cfg.access.members } -Compress`);
  assert.equal(out, '{"members":[]}');
});

it('update: in a window that stays open, a deploy that ended does not block the next one', async (t) => {
  const dir = tempDir(t);
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  execFileSync('git', ['init', '--quiet', dir]);
  const { out } = await run(dir, `
$ErrorActionPreference = 'Continue'
foreach ($i in 1, 2) { & '${path.join(dir, 'scripts', 'update.ps1')}' }
$held = [IO.File]::Open('${path.join(dir, 'logs', 'deploy.lock')}', 'OpenOrCreate', 'ReadWrite', 'None')
'free'`);
  assert.equal(out.match(/RESULT: failed - This folder has uncommitted changes/g)?.length, 2, out);
  assert.match(out, /free$/);
});

it('configure-qbt: keeps the folders from the config, and without them the ones qBittorrent has', async (t) => {
  const dir = tempDir(t);
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  const ini = path.join(dir, 'qBittorrent', 'qBittorrent.ini');
  fs.mkdirSync(path.dirname(ini));
  const folders = async (/** @type {object} */ config) => {
    fs.writeFileSync(path.join(dir, 'jarvis-config.json'), JSON.stringify(config));
    fs.writeFileSync(ini, `[BitTorrent]\r\nSession\\DefaultSavePath=${dir.replaceAll('\\', '\\\\')}\\\\mine\r\n`);
    const { out } = await run(dir, `
function global:Get-Process { }
& '${path.join(dir, 'scripts', 'configure-qbt.ps1')}'`, { APPDATA: dir, USERPROFILE: dir });
    assert.match(out, /RESULT: ok/);
    return [...fs.readFileSync(ini, 'utf8').matchAll(/(?:DefaultSavePath|TempPath)=(.*)/g)].map((m) => path.relative(dir, m[1].trim().replaceAll('\\\\', '\\')));
  };
  assert.deepEqual(await folders({}), ['mine', 'Videos\\incomplete']);
  assert.deepEqual(await folders({ downloads: { folder: path.join(dir, 'films'), incompleteFolder: path.join(dir, 'half') } }), ['films', 'half']);
});

it('configure-stack: a program keeps the path it was given, and other programs stay', async (t) => {
  const dir = tempDir(t);
  for (const folder of ['scripts', 'src']) fs.cpSync(path.join(ROOT, folder), path.join(dir, folder), { recursive: true });
  const file = path.join(dir, 'jarvis-config.json');
  const mine = { preset: 'plex', exe: 'D:\\Plex\\Plex Media Server.exe' };
  const other = { name: 'Sonarr', role: 'other', exe: 'D:\\Sonarr.exe', process: 'Sonarr.exe' };
  fs.writeFileSync(file, JSON.stringify({ stack: { services: [{ preset: 'deluge' }, mine, other] } }));
  const choose = async (/** @type {string} */ more) => {
    await run(dir, `& '${path.join(dir, 'scripts', 'configure-stack.ps1')}' -TorrentClient qbittorrent -MediaServer plex -NoRestart ${more}`);
    return JSON.parse(fs.readFileSync(file, 'utf8')).stack.services;
  };
  assert.deepEqual(await choose(''), [{ preset: 'qbittorrent' }, mine, other]);
  assert.deepEqual(await choose('-Extra @()'), [{ preset: 'qbittorrent' }, mine]);
});
});
