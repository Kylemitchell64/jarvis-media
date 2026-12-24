'use strict';

/**
 * Jarvis Media entry point. All behaviour lives in src/; this file only loads
 * the environment, builds the app, and manages the process lifecycle.
 *
 *   node server.js           start the server
 *   node server.js --check   verify config and dependencies, then exit
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns');
const { readConfigFile } = require('./src/configFile');
const { recordCrash } = require('./src/crashLog');
const { startBackgroundJobs } = require('./src/background');

// Prefer IPv4 for outgoing connections. On home networks whose IPv6 path is
// unreliable (measured on this PC: 71% of IPv6 connections to TMDB reset
// mid-handshake, IPv4 none), IPv6-first made TMDB fail in bursts. Node's
// IPv6-to-IPv4 fallback only covers failed connects, not resets after one.
dns.setDefaultResultOrder('ipv4first');

// jarvis-config.json (one file per install, made by Setup.cmd) wins; .env is
// only read when there is no config file. Real environment variables still
// override either, for development. A trial copy (JARVIS_TRIAL=1) reads
// neither: its settings come from the environment the script gives it.
const trial = process.env.JARVIS_TRIAL === '1';
const configFile = trial ? null : readConfigFile(__dirname);
if (!configFile && !trial) require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const settingsEnv = configFile ? { ...configFile.env, ...process.env } : process.env;

const { version } = require('./package.json');
const { loadConfig } = require('./src/config');
const { createLogger } = require('./src/logger');
const { createApp } = require('./src/app');
const { runPreflight } = require('./src/preflight');
const { describe } = require('./src/security');

const SHUTDOWN_GRACE_MS = 5000;
const checkOnly = process.argv.includes('--check');

/**
 * The short commit this copy runs, read from .git without spawning git.
 * A copy made from another computer has a COMMIT file instead (src/routes/setup.js).
 * '' for a Download ZIP install.
 * @returns {string}
 */
function gitCommit() {
  try {
    return fs.readFileSync(path.join(__dirname, 'COMMIT'), 'utf8').trim().slice(0, 7);
  } catch { /* not such a copy */ }
  try {
    let gitDir = path.join(__dirname, '.git');
    // A git worktree (the trial copy is one) has a .git file: "gitdir: <path>".
    if (fs.statSync(gitDir).isFile()) {
      gitDir = path.resolve(__dirname, fs.readFileSync(gitDir, 'utf8').replace(/^gitdir:\s*/, '').trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref: ')) return head.slice(0, 7);
    // A linked worktree has its own HEAD, but its branches live in the main repository ("commondir").
    const commonFile = path.join(gitDir, 'commondir');
    const commonDir = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir;
    const ref = head.slice(5);
    const loose = path.join(commonDir, ...ref.split('/'));
    if (fs.existsSync(loose)) return fs.readFileSync(loose, 'utf8').trim().slice(0, 7);
    const packed = fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8');
    const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
    return line ? line.slice(0, 7) : '';
  } catch {
    return '';
  }
}

/** @returns {string} */
function lanAddress() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return 'localhost';
}

async function main() {
  /** @type {import('./src/config').Config} */
  let config;
  try {
    if (configFile?.error) throw new Error(configFile.error);
    config = loadConfig(settingsEnv, { rootDir: __dirname, version, commit: gitCommit() });
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
    return;
  }

  const logger = createLogger({ file: checkOnly ? undefined : config.logFile, stdout: !checkOnly });
  const { app, services } = createApp({ config, logger });

  if (checkOnly) {
    process.exitCode = (await runPreflight({ config, services })) ? 0 : 1;
    return;
  }

  const crashFile = path.join(config.dataDir, 'crashes.jsonl');
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled promise rejection', { error: describe(reason) });
  });
  process.on('uncaughtException', (err) => {
    // State is unknown after this; log and let the next login (or start.ps1) restart us.
    logger.error('uncaught exception, exiting', { error: describe(err), stack: err?.stack });
    recordCrash(crashFile, err); // the next start tells the owner
    setTimeout(() => process.exit(1), 200);
  });

  // Tailscale mode: only Tailscale Serve (and this PC) can reach the server.
  const server = config.listenHost ? app.listen(config.port, config.listenHost) : app.listen(config.port);

  server.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`port ${config.port} is already in use. Is Jarvis Media already running?`);
    } else {
      logger.error('could not start listening', { error: describe(err) });
    }
    setTimeout(() => process.exit(1), 200);
  });

  server.on('listening', async () => {
    logger.info(`Jarvis Media ${config.version}${config.commit ? ` (${config.commit})` : ''} listening`, {
      local: `http://localhost:${config.port}`,
      network: config.listenHost ? config.publicUrl || 'through Tailscale Serve' : `http://${lanAddress()}:${config.port}`,
      access: config.accessMode,
      qbt: config.qbtBaseUrl,
      plex: config.plexBaseUrl,
      plexSignedIn: await services.plex.hasToken(),
      delete: services.pinGuard.enabled ? 'on, PIN required' : 'off',
    });
    for (const warning of config.warnings) logger.warn(warning);
    const { stack } = services;
    logger.info('stack', { config: stack.source || 'none', programs: stack.services.map((s) => s.name) });
    startBackgroundJobs({ config, services, crashFile, logger });
  });

  let stopping = false;
  /** @param {string} signal */
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, shutting down`);
    // Links handed out in the last second are saved lazily; write them now so
    // Add still accepts them after the restart.
    services.flushDownloads();
    services.plexEvents.stop();
    void services.notifier.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
