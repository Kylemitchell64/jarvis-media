'use strict';

// Runs scripts\update.ps1 for the owner's Update button (src/update.js).
// The server starts this file detached, because the deploy restarts the server
// and has to outlive it. PowerShell cannot be started detached itself: without
// a console it exits at once and says nothing. Node can, and gives it a hidden one.

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'update.ps1');
const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
  cwd: path.dirname(__dirname),
  windowsHide: true,
  stdio: ['ignore', 'inherit', 'inherit'],
});
if (result.error) console.error(`RESULT: failed - PowerShell did not start (${result.error.message})`);
process.exitCode = result.status ?? 1;
