'use strict';

/**
 * Restarting from the Settings: Jarvis itself, or the whole computer. Jarvis only
 * ends; what started it (systemd, or scripts\start.ps1) brings it back. The
 * routes are owner-only: they are not in RULES in access.js. Nothing from the
 * request reaches a command line.
 *
 * On Linux Jarvis may restart the computer once a polkit rule says so (see
 * docs/DEVICES.md); until then the page does not offer it.
 */

const express = require('express');
const { execFile } = require('node:child_process');
const { AppError } = require('./errors');
const { route } = require('./security');

/** Long enough for the page to get its answer first. */
const ANSWER_FIRST_MS = 500;
const COMMAND_TIMEOUT_MS = 10 * 1000;
const LOGIN = ['org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager'];

/** @param {string} file @param {string[]} args @returns {Promise<string>} */
const runCommand = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: COMMAND_TIMEOUT_MS }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

/**
 * @param {object} deps
 * @param {string} deps.name what this computer is called
 * @param {() => Promise<boolean>} deps.idle whether nobody is watching anything
 * @param {import('./logger').Logger} [deps.logger]
 * @param {NodeJS.Platform} [deps.platform]
 * @param {boolean} [deps.supervised] whether something starts Jarvis again when it ends
 * @param {typeof runCommand} [deps.run]
 * @param {() => void} [deps.end] end this server
 * @param {number} [deps.waitMs]
 */
function createRestart({
  name, idle, logger, platform = process.platform, supervised = Boolean(process.env.INVOCATION_ID || process.env.JARVIS_SUPERVISED), run = runCommand,
  end = () => { process.kill(process.pid, 'SIGTERM'); }, waitMs = ANSWER_FIRST_MS,
}) {
  let restarting = false;

  const canRestartComputer = async () => platform === 'win32'
    || (platform === 'linux' && /"yes"/.test(await run('busctl', ['call', ...LOGIN, 'CanReboot']).catch(() => '')));

  async function status() {
    const [computer, quiet] = await Promise.all([canRestartComputer(), idle().catch(() => false)]);
    // Windows starts Jarvis when somebody signs in.
    return { name, jarvis: supervised, computer, watching: !quiet, needsSignIn: platform === 'win32' };
  }

  /** @param {unknown} what */
  async function restart(what) {
    if (what !== 'jarvis' && what !== 'computer') throw new AppError(400, 'Say what to restart');
    if (what === 'jarvis' ? !supervised : !await canRestartComputer()) throw new AppError(409, what === 'jarvis' ? 'Nothing would start Jarvis again here.' : 'Jarvis may not restart this computer.');
    if (restarting) throw new AppError(409, 'It is restarting already.');
    restarting = true;
    logger?.warn('restarting, as asked in Settings', { what });
    setTimeout(async () => {
      try {
        if (what === 'jarvis') end();
        else if (platform === 'win32') await run('shutdown.exe', ['/r', '/t', '5']);
        else await run('systemctl', ['reboot']);
      } catch (/** @type {any} */ err) {
        logger?.error('could not restart', { what, error: String(err?.message || err) });
      }
      // Still here after a while: it did not work, so it can be tried again.
      setTimeout(() => { restarting = false; }, 60 * 1000).unref();
    }, waitMs).unref();
  }

  const router = express.Router();
  router.get('/restart', route(async (_req, res) => { res.json(await status()); }));
  router.post('/restart', route(async (req, res) => {
    await restart(req.body?.what);
    res.status(202).json({ success: true });
  }));
  return { router, status, restart };
}

module.exports = { createRestart };
