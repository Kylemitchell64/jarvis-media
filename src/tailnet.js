'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');

const STATUS_TIMEOUT_MS = 10 * 1000;
const MAX_STATUS_BYTES = 8 * 1024 * 1024;

/** @typedef {{ host: string, name: string, os: string, online: boolean }} TailnetComputer */

/** Tailscale's own command, from its usual place: PATH can miss it in a service. */
const TAILSCALE = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')
  : '/usr/bin/tailscale';

/** @returns {Promise<string>} */
function readStatus() {
  return new Promise((resolve, reject) => {
    execFile(TAILSCALE, ['status', '--json'], { timeout: STATUS_TIMEOUT_MS, maxBuffer: MAX_STATUS_BYTES, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/**
 * This computer and the owner's other computers on the tailnet. Machines of
 * invited people, shared ones and tagged ones are left out: only the owner's
 * own account may become a device.
 * @param {string} text output of `tailscale status --json`
 * @returns {{ self: string, computers: TailnetComputer[] }}
 */
function parseStatus(text) {
  const status = JSON.parse(text);
  const hostOf = (/** @type {any} */ m) => String(m?.DNSName || '').replace(/\.$/, '').toLowerCase();
  const user = status?.Self?.UserID;
  const computers = Object.values(status?.Peer || {})
    .filter((/** @type {any} */ p) => p.UserID === user && !p.Tags?.length && !p.ShareeNode && hostOf(p))
    .map((/** @type {any} */ p) => ({ host: hostOf(p), name: String(p.HostName || ''), os: String(p.OS || ''), online: p.Online === true }));
  return { self: hostOf(status?.Self), computers };
}

/** @param {() => Promise<string>} [run] fake for tests */
const createTailnet = (run = readStatus) => ({ status: async () => parseStatus(await run()) });

module.exports = { createTailnet, parseStatus };
