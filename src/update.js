'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { AppError } = require('./errors');
const { replaceFile } = require('./replaceFile');

/**
 * The owner's "Update available": the same question scripts\update.ps1 asks
 * before it deploys. The target is the newest commit on main that CI has
 * passed (the last green ci.yml runs, read with gh). This copy can be updated
 * only as a git checkout of main with no local changes. Nothing else is
 * contacted: git talks to origin and gh to GitHub, as the script does.
 *
 * Starting an update runs scripts\update.ps1 with fixed arguments. Nothing
 * from the request reaches the command line. The script restarts this server,
 * so it runs detached in a hidden window and writes to logs\update.log. A
 * small record in data\ says that it is running, so a restarted server still
 * knows, and the page can wait for it.
 */

const HOUR_MS = 60 * 60 * 1000;
/** Every few hours: the check is cheap, but GitHub need not hear from every page load. */
const CHECK_EVERY_MS = 4 * HOUR_MS;
const FIRST_CHECK_DELAY_MS = 60 * 1000;
/** A page request waits this long at most for a check; the check itself carries on. */
const WAIT_FOR_CHECK_MS = 20 * 1000;
/** The same number of green runs scripts\update.ps1 reads. */
const GREEN_RUNS_CHECKED = 30;
const TITLES_SHOWN = 5;
const TITLE_MAX_CHARS = 120;
/** A run still going after this long has failed or hung: stop calling it running. */
const RUN_MAX_MS = 20 * 60 * 1000;
const LOCAL_GIT_TIMEOUT_MS = 15 * 1000;
const FETCH_TIMEOUT_MS = 90 * 1000;
const GH_TIMEOUT_MS = 30 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const SHORT_SHA_LENGTH = 7;
const FULL_SHA = /^[0-9a-f]{40}$/;


/** What the owner is told when this copy cannot be updated from the page. */
const REFUSALS = {
  'not-git': 'This copy was not installed with git, so it cannot update itself. Download the newest ZIP and run Setup.cmd again.',
  'other-branch': 'This copy is not on main, so it cannot update itself.',
  'local-changes': 'This folder has uncommitted changes. Commit or discard them first.',
};

/**
 * @typedef {object} Probe What the last check found
 * @property {'current' | 'available' | 'unknown' | 'unsupported'} state
 * @property {string} [reason] why unsupported: not-git, other-branch or local-changes
 * @property {string} [target] full sha of the newest green commit on main
 * @property {number} [behind] how many commits the target is ahead
 * @property {string[]} [titles] the first few commit titles of those commits
 */

/** @typedef {(file: string, args: string[], options: { cwd: string, timeoutMs: number }) => Promise<string>} RunCommand */
/** @typedef {(file: string, args: string[], options: { cwd: string, logFile: string }) => number} LaunchDetached */

/**
 * The green commits from `gh run list --json headSha`.
 * @param {unknown} runs
 * @returns {Set<string>}
 */
function greenShas(runs) {
  if (!Array.isArray(runs)) throw new Error('gh did not return a list of runs');
  const shas = runs.map((run) => String(run?.headSha ?? '')).filter((sha) => FULL_SHA.test(sha));
  return new Set(shas);
}

/**
 * The first commit in `git rev-list` order (newest first) that CI has passed.
 * @param {string} revList
 * @param {Set<string>} green
 * @returns {string} '' when none of the commits listed passed
 */
function pickTarget(revList, green) {
  for (const line of revList.split('\n')) {
    const sha = line.trim();
    if (green.has(sha)) return sha;
  }
  return '';
}

/** One line, plain text, short enough to read on a phone. */
const cleanTitle = (/** @type {string} */ line) => line.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX_CHARS);

/**
 * Run a program with fixed arguments and no shell. Resolves with its output;
 * rejects on a non-zero exit, a timeout or a missing program (err.code).
 * @type {RunCommand}
 */
function runCommand(file, args, { cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_OUTPUT_BYTES }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

/**
 * Start a program in its own hidden process, so it outlives this server.
 * Returns its pid. A program that could not start has no pid, and throws.
 * @type {LaunchDetached}
 */
function launchDetached(file, args, { cwd, logFile }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const out = fs.openSync(logFile, 'a');
  try {
    const child = spawn(file, args, { cwd, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
    // A failed start also emits 'error'; without a listener that would crash the server.
    child.on('error', () => undefined);
    child.unref();
    if (!child.pid) throw new Error('the program did not start');
    return child.pid;
  } finally {
    fs.closeSync(out);
  }
}

/** @param {number} pid */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (/** @type {any} */ err) {
    // EPERM: the process exists but belongs to someone else.
    return err?.code === 'EPERM';
  }
}

/**
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
function waitFor(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} deps
 * @param {string} deps.rootDir the folder this server runs from (the live copy)
 * @param {string} deps.dataDir where the record of a running update is kept
 * @param {string} deps.logFile where the script's output goes (logs\update.log)
 * @param {string} deps.runningCommit the short commit this server runs
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 * @param {RunCommand} [deps.run] git and gh; a fake in tests
 * @param {LaunchDetached} [deps.launch] starts the script; a fake in tests
 * @param {(pid: number) => boolean} [deps.isAlive]
 */
function createUpdate({ rootDir, dataDir, logFile, runningCommit, logger, now = Date.now, run = runCommand, launch = launchDetached, isAlive = processAlive }) {
  const runFile = path.join(dataDir, 'update-run.json');
  const markerFile = path.join(rootDir, 'logs', 'deploy-in-progress');
  /** @type {{ pid: number, startedAt: number } | null} */
  let started = null;
  // Starts scripts\update.ps1; see there for why it is not started directly.
  const runnerPath = path.join(rootDir, 'scripts', 'run-update.js');
  /** @type {{ at: number, probe: Probe }} */
  let last = { at: 0, probe: { state: 'unknown' } };
  /** @type {Promise<Probe> | null} */
  let checking = null;
  // Set while a start is being prepared, so two clicks cannot both start one.
  let starting = false;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  /** @param {string[]} args @param {number} [timeoutMs] */
  const git = (args, timeoutMs = LOCAL_GIT_TIMEOUT_MS) => run('git', args, { cwd: rootDir, timeoutMs });

  /** @returns {{ pid: number, startedAt: number } | null} */
  function readRun() {
    try {
      const record = JSON.parse(fs.readFileSync(runFile, 'utf8'));
      return Number.isInteger(record?.pid) && Number.isFinite(record?.startedAt) ? record : null;
    } catch {
      return null;
    }
  }

  /** @param {{ pid: number, startedAt: number }} record */
  function writeRun(record) {
    started = record;
    try {
      replaceFile(runFile, JSON.stringify(record));
    } catch (/** @type {any} */ err) {
      logger.warn('the running update could not be written down', { code: String(err?.code ?? 'error') });
    }
  }

  /**
   * scripts\update.ps1 keeps the last good commit in this file until its deploy is healthy.
   * @returns {{ commit: string, recent: boolean } | null}
   */
  function unfinished() {
    try {
      const commit = fs.readFileSync(markerFile, 'utf8').trim();
      return /^[0-9a-f]{40}$/.test(commit) ? { commit, recent: now() - fs.statSync(markerFile).mtimeMs < RUN_MAX_MS } : null;
    } catch {
      return null;
    }
  }

  function runningNow() {
    const record = started ?? readRun();
    return !!record && now() - record.startedAt < RUN_MAX_MS && isAlive(record.pid);
  }

  /** @param {string} older @param {string} newer */
  async function isAncestor(older, newer) {
    try {
      await git(['merge-base', '--is-ancestor', older, newer]);
      return true;
    } catch (/** @type {any} */ err) {
      // Exit code 1 is the answer "no"; anything else is a failure to ask.
      if (err?.code === 1) return false;
      throw err;
    }
  }

  /** @returns {Promise<Probe>} */
  async function inspect() {
    // Git's own files, not the server's commit: a ZIP install has none.
    if (!fs.existsSync(path.join(rootDir, '.git'))) return { state: 'unsupported', reason: 'not-git' };
    let branch;
    try {
      branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    } catch (/** @type {any} */ err) {
      if (err?.code === 'ENOENT') return { state: 'unsupported', reason: 'not-git' };
      throw err;
    }
    // The same refusals scripts\update.ps1 makes, so the page can say why.
    if (branch !== 'main') return { state: 'unsupported', reason: 'other-branch' };
    const cutOff = unfinished();
    if (cutOff?.recent) return { state: 'unknown' }; // somebody is deploying right now
    if ((await git(['status', '--porcelain'])).trim()) return { state: 'unsupported', reason: 'local-changes' };

    await git(['fetch', '--quiet', 'origin', 'main'], FETCH_TIMEOUT_MS);
    const runs = JSON.parse(await run('gh', [
      'run', 'list', '--workflow', 'ci.yml', '--branch', 'main', '--status', 'success',
      '--limit', String(GREEN_RUNS_CHECKED), '--json', 'headSha',
    ], { cwd: rootDir, timeoutMs: GH_TIMEOUT_MS }));
    const target = pickTarget(await git(['rev-list', `--max-count=${GREEN_RUNS_CHECKED}`, 'origin/main']), greenShas(runs));
    if (!target) return { state: 'unknown' };

    const head = (await git(['rev-parse', 'HEAD'])).trim();
    // Only forward moves are offered; a target behind this copy would be a rollback.
    // Checked out but not running: an update that was cut off, so it is still to do.
    const from = target !== head ? head : cutOff?.commit ?? (runningCommit && !head.startsWith(runningCommit) ? runningCommit : head);
    if (target === from || !(await isAncestor(from, target))) return { state: 'current', target };

    const behind = Number.parseInt((await git(['rev-list', '--count', `${from}..${target}`])).trim(), 10) || 0;
    const titles = (await git(['log', `--max-count=${TITLES_SHOWN}`, '--format=%s', `${from}..${target}`]))
      .split('\n').map(cleanTitle).filter(Boolean);
    return { state: 'available', target, behind, titles };
  }

  /** Ask git and GitHub once. Never rejects: a failure is quiet and reads as 'unknown'. @returns {Promise<Probe>} */
  function check() {
    if (!checking) {
      checking = inspect()
        .catch((/** @type {any} */ err) => {
          logger.warn('update check did not finish', { code: String(err?.code ?? 'error') });
          return /** @type {Probe} */ ({ state: 'unknown' });
        })
        .then((probe) => {
          last = { at: now(), probe };
          return probe;
        })
        .finally(() => {
          checking = null;
        });
    }
    return checking;
  }

  function view() {
    const record = readRun();
    const running = runningNow();
    const probe = last.probe;
    const state = running ? 'updating' : probe.state;
    return {
      state,
      reason: probe.reason || '',
      current: runningCommit,
      target: probe.target ? probe.target.slice(0, SHORT_SHA_LENGTH) : '',
      behind: probe.behind || 0,
      titles: probe.titles || [],
      canStart: state === 'available' && !starting,
      checkedAt: last.at ? new Date(last.at).toISOString() : null,
      startedAt: running && record ? new Date(record.startedAt).toISOString() : null,
    };
  }

  return {
    /**
     * What the page shows. Asks GitHub only when the last answer is old, and
     * waits briefly for that answer so the first page after a restart is not empty.
     */
    async status() {
      if (!runningNow()) {
        const stale = !last.at || now() - last.at > CHECK_EVERY_MS;
        const pending = checking ?? (stale ? check() : null);
        if (pending) await waitFor(pending, WAIT_FOR_CHECK_MS);
      }
      return view();
    },

    /**
     * Start scripts\update.ps1 if the newest green commit is ahead of this one.
     * Checks again first, so the answer is current. Returns the new status.
     */
    async startUpdate() {
      if (starting || runningNow()) throw new AppError(409, 'An update is already running.');
      starting = true;
      try {
        const probe = await check();
        if (probe.state === 'unsupported') throw new AppError(409, REFUSALS[probe.reason || 'not-git']);
        if (probe.state === 'current') throw new AppError(409, 'Jarvis is already on the newest version.');
        if (probe.state !== 'available') throw new AppError(409, 'Could not check for updates just now, so nothing was started. Try again later.');
        let pid;
        try {
          pid = launch(process.execPath, [runnerPath], { cwd: rootDir, logFile });
        } catch (/** @type {any} */ err) {
          logger.error('could not start the update script', { code: String(err?.code ?? 'error') });
          throw new AppError(500, 'Could not start the update. See logs\\jarvis.log.');
        }
        writeRun({ pid, startedAt: now() });
        logger.info('update started', { from: runningCommit, behind: probe.behind || 0 });
        return view();
      } finally {
        starting = false;
      }
    },

    /** Check shortly after the start and then every few hours, without holding the process open. */
    scheduleChecks() {
      const first = setTimeout(() => {
        if (!runningNow()) void check();
      }, FIRST_CHECK_DELAY_MS);
      const repeat = setInterval(() => {
        if (!runningNow()) void check();
      }, CHECK_EVERY_MS);
      first.unref();
      repeat.unref();
      timers.push(first, repeat);
    },

    stopChecks() {
      for (const timer of timers.splice(0)) {
        clearTimeout(timer);
        clearInterval(timer);
      }
    },
  };
}

module.exports = { createUpdate, launchDetached, greenShas, pickTarget, cleanTitle, REFUSALS, CHECK_EVERY_MS };
