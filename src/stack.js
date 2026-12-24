'use strict';

/**
 * The "stack": the other programs Jarvis Media depends on (a torrent client, a
 * media server, anything else). Jarvis starts any that are not running: once
 * shortly after it starts, every few minutes, and when someone opens the site
 * or the TV app. So the single login task (scripts\start.ps1) brings up the
 * whole stack, and a program that quits or crashes comes back by itself.
 *
 * Which programs: stack.json in the project folder if it exists (written by
 * scripts\configure-stack.ps1, not in git), otherwise stack.example.json (in
 * git). Each entry is a preset name, a preset with overrides, or a full custom
 * entry:
 *
 *   { "services": [
 *       { "preset": "qbittorrent" },
 *       { "preset": "plex", "exe": "D:\\Plex\\Plex Media Server.exe" },
 *       { "name": "Sonarr", "role": "other", "exe": "C:\\ProgramData\\Sonarr\\bin\\Sonarr.exe", "process": "Sonarr.exe" }
 *   ] }
 *
 * On Linux systemd starts and restarts these programs, so Jarvis only reports
 * whether each one's port answers. The same entries work on both.
 *
 * Nothing a request sends decides what is launched: only this file's entries.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { readConfigFile } = require('./configFile');

/**
 * @typedef {object} StackService
 * @property {string} name
 * @property {'torrent' | 'media' | 'other'} role
 * @property {string} exe          Program to start (%VARS% are expanded)
 * @property {string[]} args          (%VARS% are expanded)
 * @property {Record<string, string>} [env] Extra environment variables for the program
 * @property {string} process      Image name that means "running", e.g. qbittorrent.exe
 * @property {number} [port]       Informational: where its web UI or API listens
 * @property {number} graceSec     After a launch, wait this long before trying again
 * @property {string} [skipWhile]  Regex of process names; while one runs (an updater), do not launch
 * @property {string} [note]
 */

/** @type {Record<string, Omit<StackService, 'args' | 'graceSec'> & { graceSec?: number, args?: string[] }>} */
const PRESETS = {
  qbittorrent: {
    name: 'qBittorrent', role: 'torrent', port: 8080,
    exe: '%ProgramFiles%\\qBittorrent\\qbittorrent.exe', process: 'qbittorrent.exe',
  },
  transmission: {
    name: 'Transmission', role: 'torrent', port: 9091,
    exe: '%ProgramFiles%\\Transmission\\transmission-qt.exe', process: 'transmission-qt.exe',
    note: 'Started and kept running only; Find Downloads currently needs qBittorrent.',
  },
  deluge: {
    name: 'Deluge', role: 'torrent', port: 8112,
    exe: '%ProgramFiles%\\Deluge\\deluge.exe', process: 'deluge.exe',
    note: 'Started and kept running only; Find Downloads currently needs qBittorrent.',
  },
  plex: {
    name: 'Plex Media Server', role: 'media', port: 32400,
    exe: '%ProgramFiles%\\Plex\\Plex Media Server\\Plex Media Server.exe', process: 'Plex Media Server.exe',
    // Plex's updater stops the server and runs an installer; never race it.
    graceSec: 90, skipWhile: '^(msiexec|PlexMediaServer-.*|Plex.*(Setup|Install).*)\\.exe$',
  },
  jellyfin: {
    name: 'Jellyfin', role: 'media', port: 8096,
    exe: '%ProgramFiles%\\Jellyfin\\Server\\jellyfin.exe', process: 'jellyfin.exe',
    graceSec: 90,
    note: 'If Jellyfin was installed as a Windows service, Windows starts it instead. The Library tab currently needs Plex.',
  },
  emby: {
    name: 'Emby Server', role: 'media', port: 8096,
    exe: '%APPDATA%\\Emby-Server\\system\\EmbyServer.exe', process: 'EmbyServer.exe',
    graceSec: 90, note: 'The Library tab currently needs Plex.',
  },
  // Search helpers installed by server-tools\install-search-tools.ps1. Both listen on this PC only.
  jackett: {
    name: 'Jackett', role: 'other', port: 9117,
    exe: '%USERPROFILE%\\JarvisTools\\Jackett\\JackettConsole.exe', process: 'JackettConsole.exe',
    args: ['--DataFolder', '%USERPROFILE%\\JarvisTools\\Jackett-data', '--NoUpdates'],
    note: 'Searches dozens of public sites for Find Downloads (through qBittorrent\'s jackett plugin).',
  },
  // Cloudflare WARP tunnel for torrents and searches (server-tools\install-warp.ps1): a proxy on 127.0.0.1 only.
  warp: {
    name: 'WARP tunnel', role: 'other', port: 40000,
    exe: '%USERPROFILE%\\JarvisTools\\warp\\sing-box.exe', process: 'sing-box.exe',
    args: ['run', '-c', '%USERPROFILE%\\JarvisTools\\warp\\sing-box.json'],
    graceSec: 20,
    note: 'qBittorrent and Jackett connect only through this; if it is down they cannot connect at all.',
  },
  flaresolverr: {
    name: 'FlareSolverr', role: 'other', port: 8191,
    exe: '%USERPROFILE%\\JarvisTools\\flaresolverr\\flaresolverr.exe', process: 'flaresolverr.exe',
    env: { HOST: '127.0.0.1', PORT: '8191', LOG_LEVEL: 'info' },
    note: 'Gets Jackett past browser-check pages on some sites.',
  },
};

const DEFAULT_GRACE_SEC = 60;
const STARTUP_DELAY_MS = 40 * 1000;     // let Windows' own login autostarts go first
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const ON_REQUEST_MIN_GAP_MS = 60 * 1000; // a page load checks at most once a minute
const PORT_TIMEOUT_MS = 2000;

/** @param {string} value */
const expandEnv = (value) => value.replace(/%([^%]+)%/g, (match, name) => process.env[name] ?? match);

/**
 * @param {unknown} entry
 * @param {number} index
 * @returns {StackService}
 */
function normalise(entry, index) {
  if (!entry || typeof entry !== 'object') throw new Error(`stack entry ${index + 1} is not an object`);
  const raw = /** @type {Record<string, any>} */ (entry);
  const preset = raw.preset ? PRESETS[String(raw.preset).toLowerCase()] : undefined;
  if (raw.preset && !preset) {
    throw new Error(`stack entry ${index + 1}: unknown preset "${raw.preset}" (known: ${Object.keys(PRESETS).join(', ')})`);
  }
  /** @type {Record<string, any>} */
  const merged = { ...preset, ...raw };
  for (const key of ['name', 'exe', 'process']) {
    if (typeof merged[key] !== 'string' || !merged[key].trim()) {
      throw new Error(`stack entry ${index + 1} needs "${key}" (or a "preset")`);
    }
  }
  const role = ['torrent', 'media'].includes(merged.role) ? merged.role : 'other';
  return {
    name: merged.name,
    role,
    exe: expandEnv(merged.exe),
    args: Array.isArray(merged.args) ? merged.args.map((/** @type {unknown} */ a) => expandEnv(String(a))) : [],
    env: merged.env && typeof merged.env === 'object' ? Object.fromEntries(Object.entries(merged.env).map(([k, v]) => [k, String(v)])) : undefined,
    process: merged.process.toLowerCase().endsWith('.exe') ? merged.process : `${merged.process}.exe`,
    port: Number.isInteger(merged.port) ? merged.port : undefined,
    graceSec: Number.isFinite(merged.graceSec) ? merged.graceSec : DEFAULT_GRACE_SEC,
    skipWhile: typeof merged.skipWhile === 'string' ? merged.skipWhile : undefined,
    note: typeof merged.note === 'string' ? merged.note : undefined,
  };
}

/**
 * @param {string} rootDir
 * @returns {{ services: StackService[], source: string | null, error?: string }}
 */
function loadStackConfig(rootDir) {
  // The install's jarvis-config.json can carry the stack too ("stack": { "services": [...] }).
  const configFile = readConfigFile(rootDir);
  const fromConfig = /** @type {any} */ (configFile?.stack);
  if (fromConfig && Array.isArray(fromConfig.services)) {
    try {
      return { services: fromConfig.services.map(normalise), source: 'jarvis-config.json' };
    } catch (/** @type {any} */ err) {
      return { services: [], source: 'jarvis-config.json', error: `jarvis-config.json stack: ${err?.message || err}` };
    }
  }
  for (const name of ['stack.json', 'stack.example.json']) {
    const file = path.join(rootDir, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    try {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      const list = Array.isArray(parsed?.services) ? parsed.services : [];
      return { services: list.map(normalise), source: name };
    } catch (/** @type {any} */ err) {
      return { services: [], source: name, error: `${name}: ${err?.message || err}` };
    }
  }
  return { services: [], source: null };
}

/** @returns {Promise<string[]>} image names of every running process */
function listProcessesWindows() {
  return new Promise((resolve, reject) => {
    // A timeout so one hung tasklist cannot stall the supervisor for good.
    execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.split(/\r?\n/).map((line) => line.split('","')[0].replace(/^"/, '')).filter(Boolean));
    });
  });
}

/**
 * Whether something on this machine accepts connections on a port.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function portAnswers(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (/** @type {boolean} */ open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(PORT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Start a program detached, so it does not depend on this server staying up.
 * @param {StackService} service
 */
async function launchDetached(service) {
  const child = spawn(service.exe, service.args, {
    cwd: path.dirname(service.exe),
    env: service.env ? { ...process.env, ...service.env } : process.env,
    detached: true,
    stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

/**
 * @param {object} deps
 * @param {string} deps.rootDir
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {() => Promise<string[]>} [deps.listProcesses]
 * @param {(service: StackService) => Promise<void>} [deps.launch]
 * @param {(file: string) => boolean} [deps.exists]
 * @param {boolean} [deps.external] something else (systemd) runs the programs: report on them, never launch
 * @param {(port: number) => Promise<boolean>} [deps.isPortOpen]
 * @param {boolean} [deps.trial] a trial copy: no programs are managed
 */
function createStack({
  rootDir,
  logger,
  now = Date.now,
  trial = false,
  listProcesses,
  launch = launchDetached,
  exists = fs.existsSync,
  external = process.platform !== 'win32' && !listProcesses,
  isPortOpen = portAnswers,
}) {
  const processNames = listProcesses ?? listProcessesWindows;
  // A trial copy manages no programs, not even on a page load (see touch below).
  const config = trial ? /** @type {ReturnType<typeof loadStackConfig>} */ ({ services: [], source: 'trial' }) : loadStackConfig(rootDir);
  if (config.error) logger?.warn('stack config unreadable; not managing any programs', { error: config.error });
  const { services } = config;
  /** @type {Map<string, number>} */
  const lastLaunch = new Map();
  /** @type {Map<string, string>} */
  const lastState = new Map();
  /** @type {Promise<StackStatus[]> | null} */
  let inFlight = null;
  /** Whether the check under way starts what is down, or only looks. */
  let inFlightStarts = false;
  let lastCheck = 0;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  /**
   * @typedef {{ name: string, role: string, port?: number, state: 'running' | 'starting' | 'updating' | 'not installed' | 'failed', note?: string }} StackStatus
   */

  /** @returns {Promise<StackStatus[]>} */
  const reportExternal = () => Promise.all(services.map(async (s) => ({
    name: s.name, role: s.role, port: s.port, note: s.note,
    state: /** @type {StackStatus['state']} */ (s.port && await isPortOpen(s.port) ? 'running' : 'failed'),
  })));

  /**
   * Check every program and start the ones that are down.
   * @param {string} reason why this check runs (logged with any launch)
   * @param {{ startMissing?: boolean }} [options]
   * @returns {Promise<StackStatus[]>}
   */
  function ensure(reason, { startMissing = true } = {}) {
    if (external) return reportExternal();
    if (inFlight) {
      // A look at the state starts nothing, so it does not count as this check.
      return startMissing && !inFlightStarts ? inFlight.then(() => ensure(reason), () => ensure(reason)) : inFlight;
    }
    inFlightStarts = startMissing;
    if (startMissing) lastCheck = now();
    inFlight = (async () => {
      if (!services.length) return [];
      const running = await processNames();
      const names = new Set(running.map((n) => n.toLowerCase()));
      /** @type {StackStatus[]} */
      const out = [];
      for (const s of services) {
        const base = { name: s.name, role: s.role, port: s.port, note: s.note };
        /** @type {StackStatus['state']} */
        let state;
        const launchedAt = lastLaunch.get(s.name);
        if (names.has(s.process.toLowerCase())) {
          state = 'running';
        } else if (launchedAt !== undefined && now() - launchedAt < s.graceSec * 1000) {
          state = 'starting';
        } else if (s.skipWhile && running.some((n) => new RegExp(/** @type {string} */ (s.skipWhile), 'i').test(n))) {
          state = 'updating';
        } else if (!exists(s.exe)) {
          state = 'not installed';
        } else if (!startMissing) {
          state = 'failed';
        } else {
          lastLaunch.set(s.name, now());
          try {
            await launch(s);
            logger?.info(`stack: started ${s.name}`, { reason });
            state = 'starting';
          } catch (/** @type {any} */ err) {
            logger?.warn(`stack: could not start ${s.name}`, { reason, error: String(err?.message || err) });
            state = 'failed';
          }
        }
        if (lastState.get(s.name) !== state && (state === 'not installed' || state === 'updating')) {
          logger?.warn(`stack: ${s.name} is ${state}`, { exe: s.exe });
        }
        lastState.set(s.name, state);
        out.push({ ...base, state });
      }
      return out;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return {
    services,
    source: config.source,
    error: config.error,
    ensure,
    /** Current state without starting anything. */
    status: () => ensure('status', { startMissing: false }),
    /** Called on page and API requests; checks at most once a minute, never blocks. */
    touch() {
      if (external || !services.length || now() - lastCheck < ON_REQUEST_MIN_GAP_MS) return;
      ensure('site opened').catch((err) => logger?.warn('stack check failed', { error: String(err?.message || err) }));
    },
    /** Begin the timed checks (the server calls this once it is listening). */
    start() {
      if (external || !services.length) return;
      const run = (/** @type {string} */ why) => ensure(why).catch((err) => logger?.warn('stack check failed', { error: String(err?.message || err) }));
      // Count the startup delay as a recent check so a page load does not jump ahead of Windows' own autostarts.
      lastCheck = now() + STARTUP_DELAY_MS - ON_REQUEST_MIN_GAP_MS;
      timers.push(setTimeout(() => run('server started'), STARTUP_DELAY_MS));
      timers.push(setInterval(() => run('timed check'), CHECK_INTERVAL_MS));
      for (const t of timers) t.unref();
    },
    stop() {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
    },
  };
}

module.exports = { createStack, loadStackConfig, PRESETS };
