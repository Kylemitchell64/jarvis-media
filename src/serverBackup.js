'use strict';

/**
 * How the nightly backup of a Linux server is doing (server-tools/linux/backup.sh).
 * The script runs as root and leaves a small status file without secrets, which
 * this reads. Only a computer where its timer is installed has anything to watch.
 */

const fs = require('node:fs');

const STATUS_FILE = '/var/lib/jarvis-backup/status.json';
const TIMER_FILE = '/etc/systemd/system/jarvis-backup.timer';

/**
 * @typedef {object} ServerBackup
 * @property {boolean} ok whether the last run succeeded
 * @property {number | null} lastOkAt when a backup last succeeded, in ms
 * @property {number} since when there was last reason to expect one: that, or the timer's installation
 * @property {string} detail what the last run said
 */

/**
 * @param {object} [options]
 * @param {string} [options.statusFile]
 * @param {string} [options.timerFile]
 * @param {string} [options.platform]
 */
function createServerBackup({ statusFile = STATUS_FILE, timerFile = TIMER_FILE, platform = process.platform } = {}) {
  const supported = () => platform === 'linux';

  /** @returns {Promise<ServerBackup | null>} null while the timer is not installed */
  async function status() {
    let installed;
    try {
      installed = (await fs.promises.stat(timerFile)).mtimeMs;
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') throw err;
      return null;
    }
    let text;
    try {
      text = await fs.promises.readFile(statusFile, 'utf8');
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'ENOENT') throw err;
      return { ok: true, lastOkAt: null, since: installed, detail: '' };
    }
    const data = JSON.parse(text);
    const lastOkAt = Number.isFinite(data?.lastOkAt) ? data.lastOkAt * 1000 : null;
    return { ok: data?.ok === true, lastOkAt, since: lastOkAt ?? installed, detail: String(data?.detail || '').slice(0, 200) };
  }

  return { supported, status };
}

module.exports = { createServerBackup };
