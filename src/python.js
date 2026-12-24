'use strict';

/**
 * Where python.exe is, by full path. Running plain "python" lets Windows pick a
 * python.exe in the working directory first (the plugin folder here), so the
 * plugins are always run with an absolute path found on PATH. The Microsoft
 * Store stub in WindowsApps is skipped: it opens the Store instead of running.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PYTHON_NAMES = process.platform === 'win32' ? ['python.exe', 'python3.exe', 'python'] : ['python3', 'python'];

/** @type {string | null | undefined} */
let cached;

/** @returns {string | null} */
function findPython() {
  if (cached !== undefined) return cached;
  cached = null;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir) || /WindowsApps/i.test(dir)) continue;
    for (const name of PYTHON_NAMES) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          cached = candidate;
          return cached;
        }
      } catch { /* not here */ }
    }
  }
  return cached;
}

/**
 * Arguments that keep a plugin run from picking up stray settings: -E ignores
 * PYTHON* environment variables and -s the user site-packages. (Not -I: that
 * also drops the script's own folder, which the plugins import from.)
 */
const PYTHON_FLAGS = ['-E', '-s'];

/**
 * The plugin folder qBittorrent uses. QBT_NOVA_DIR names it when qBittorrent
 * runs as another user, as it does under systemd on Linux.
 */
const novaDir = () => {
  if (process.env.QBT_NOVA_DIR) return process.env.QBT_NOVA_DIR;
  const dataDir = process.platform === 'win32' ? process.env.LOCALAPPDATA || '' : path.join(os.homedir(), '.local', 'share');
  return path.join(dataDir, 'qBittorrent', 'nova3');
};

/** A plugin's plain module name, e.g. "examplesite". @param {unknown} name */
const isPluginName = (name) => typeof name === 'string' && /^[a-z0-9_]{1,40}$/i.test(name);

/**
 * When torrent traffic goes through the WARP tunnel, plugins Jarvis runs itself
 * (page-link lookups, source tests) must use it too, the same way qBittorrent
 * tells its own plugin runs: the qbt_socks_proxy variable that nova3's helpers
 * read. Empty: no proxy.
 */
let pluginProxy = '';
/** @param {string} url e.g. socks5h://127.0.0.1:40000 */
function setPluginProxy(url) { pluginProxy = url; }
/** @returns {NodeJS.ProcessEnv} */
function pluginEnv() {
  if (!pluginProxy) return process.env;
  // qBittorrent before 5.2 reads sock_proxy, as host:port. Set both: a helper
  // that finds neither name connects directly.
  return { ...process.env, qbt_socks_proxy: pluginProxy, sock_proxy: pluginProxy.replace(/^\w+:\/\//, '') };
}

module.exports = { findPython, PYTHON_FLAGS, novaDir, isPluginName, setPluginProxy, pluginEnv };
