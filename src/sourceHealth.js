'use strict';

/**
 * Keeps the search sources (qBittorrent search plugins) healthy without
 * anyone watching them:
 *
 *  1. Official plugins are updated through qBittorrent's own updater, which
 *     only fetches from qBittorrent's official plugin repository.
 *  2. Every plugin, on or off, is tested with a real search. A plugin that
 *     fails twice in a row is switched off (a dead site only slows searches
 *     down); one that works again is switched back on. Both send a push.
 *  3. Community plugins listed in sources.json (docs/SOURCES.md) are
 *     compared with their upstream copy, and a newer version is announced,
 *     never installed: new third-party code gets read by a person first.
 *
 * Runs 10 minutes after the server starts, then once a day. The last report is
 * kept in data/source-health.json and served at GET /api/sources.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { replaceFile } = require('./replaceFile');
const { findPython, PYTHON_FLAGS, isPluginName, novaDir: defaultNovaDir, pluginEnv } = require('./python');

const FIRST_RUN_DELAY_MS = 10 * 60 * 1000;
const RUN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TEST_TIMEOUT_MS = 40 * 1000;
const FAILS_BEFORE_OFF = 2;
const PROBE_QUERY = 'inception';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const KILL_GRACE_MS = 5000;
const OUTAGE_SHARE = 0.75;
const UPDATE_SETTLE_CHECKS = 6;
const UPDATE_SETTLE_MS = 5000;

/**
 * End a plugin run with the workers it started. Linux has no taskkill: there the
 * run leads its own process group, and the whole group is ended.
 * @param {number} pid
 * @param {{ platform?: string, run?: (file: string, args: string[]) => void, kill?: (pid: number, signal: string) => void }} [system]
 */
function killTree(pid, {
  platform = process.platform,
  run = (file, args) => { execFile(file, args, { windowsHide: true }, () => undefined); },
  kill = (id, signal) => { process.kill(id, signal); },
} = {}) {
  if (platform === 'win32') {
    run('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  try {
    kill(-pid, 'SIGKILL');
  } catch { /* it ended by itself */ }
}

/**
 * Run one plugin's search the way qBittorrent does, and count result lines.
 * The whole process tree is killed on timeout (a hung site otherwise leaves
 * Python workers behind).
 * @param {string} novaDir
 * @param {string} name
 * @returns {Promise<{ ok: boolean, results: number, error?: string, ms: number }>}
 */
function testPluginWithPython(novaDir, name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const python = findPython();
    if (!python) return resolve({ ok: false, results: 0, error: 'Python is not installed', ms: 0 });
    if (!isPluginName(name)) return resolve({ ok: false, results: 0, error: 'not a plain plugin name', ms: 0 });
    const child = spawn(python, [...PYTHON_FLAGS, path.join(novaDir, 'nova2.py'), name, 'all', PROBE_QUERY], { cwd: novaDir, env: pluginEnv(), windowsHide: true, detached: process.platform !== 'win32' });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    /** @type {NodeJS.Timeout | undefined} */
    let deadline;
    const timer = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      // If the process tree will not die (or keeps its pipes open), stop waiting anyway.
      deadline = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish('timed out');
      }, KILL_GRACE_MS);
    }, TEST_TIMEOUT_MS);
    let done = false;
    /** @param {string} [problem] */
    const finish = (problem) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      // link|name|size|seeds|... — a row with no size is a message, not a torrent
      // (the stock Jackett plugin prints "Jackett: api key error!" that way).
      const results = out.split(/\r?\n/).filter((l) => /^\S+\|/.test(l) && Number(l.split('|')[2]) > 0).length;
      const ms = Date.now() - started;
      if (results > 0) return resolve({ ok: true, results, ms });
      const reason = problem || (ms >= TEST_TIMEOUT_MS ? 'timed out' : (err.match(/Connection error: [^\r\n"]+/) || [err.trim().split(/\r?\n/).pop() || 'no results'])[0]);
      resolve({ ok: false, results: 0, error: String(reason).slice(0, 160), ms });
    };
    child.on('error', (e) => finish(e.message));
    child.on('close', () => finish());
  });
}

/** @param {string} text */
const versionOf = (text) => (/^#\s*VERSION:\s*([\d.]+)/m.exec(text) || [])[1] || '';

/** "1.10" > "1.9" @param {string} a @param {string} b */
function newer(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./qbt').createQbt>} deps.qbt
 * @param {{ send: (message: string, options?: { audience?: 'all' | 'owner' }) => Promise<boolean> }} [deps.notifier]
 * @param {string} deps.dataFile           where the report and failure counts are kept
 * @param {string} deps.sourcesFile        sources.json in the search sources folder
 * @param {import('./logger').Logger} [deps.logger]
 * @param {() => number} [deps.now]
 * @param {(name: string) => Promise<{ ok: boolean, results: number, error?: string, ms: number }>} [deps.testPlugin]
 * @param {(url: string) => Promise<string>} [deps.fetchText]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 */
function createSourceHealth({
  qbt, notifier, dataFile, sourcesFile, logger, now = Date.now, testPlugin, fetchText,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const novaDir = defaultNovaDir();
  const test = testPlugin || ((name) => testPluginWithPython(novaDir, name));
  const getText = fetchText || (async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  });
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  /** @type {Promise<any> | null} */
  let running = null;

  /** @returns {{ fails: Record<string, number>, report: any }} */
  function load() {
    try {
      const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      return { fails: saved.fails || {}, report: saved.report || null };
    } catch {
      return { fails: {}, report: null };
    }
  }
  /** @param {any} state */
  function save(state) {
    replaceFile(dataFile, JSON.stringify(state, null, 2));
  }

  /** @param {string} names @param {boolean} on */
  const setEnabled = (names, on) =>
    qbt.call('/api/v2/search/enablePlugin', { method: 'POST', headers: FORM, body: `names=${encodeURIComponent(names)}&enable=${on}` });

  /**
   * @param {{ testSources?: boolean }} [options] testSources: also run a test search on every site.
   *   Off for the daily run, so torrent sites are only ever contacted when someone searches.
   */
  async function check({ testSources = true } = {}) {
    const state = load();
    /** @type {string[]} */
    const news = [];

    // 1. Official plugins: qBittorrent's own updater (official repository only).
    let officialUpdate = 'ok';
    await qbt.call('/api/v2/search/updatePlugins', { method: 'POST', headers: FORM, body: '' })
      .catch((/** @type {any} */ e) => { officialUpdate = `failed: ${e?.message || e}`; });
    // qBittorrent updates in the background; wait until the plugin list stops changing.
    let plugins = await qbt.call('/api/v2/search/plugins');
    for (let i = 0; i < UPDATE_SETTLE_CHECKS; i++) {
      await sleep(UPDATE_SETTLE_MS);
      const again = await qbt.call('/api/v2/search/plugins');
      const sig = (/** @type {any} */ list) => (Array.isArray(list) ? list.map((x) => `${x.name}@${x.version}`).join(',') : '');
      const settled = sig(again) === sig(plugins);
      plugins = again;
      if (settled) break;
    }
    if (!Array.isArray(plugins)) throw new Error('qBittorrent did not list its search plugins');

    // 2. Test every plugin, on or off; then decide. If nearly all failed it is
    // this PC's internet, not the sites, so nothing is switched off.
    const outcomes = [];
    const previous = new Map((state.report?.plugins || []).map((/** @type {any} */ r) => [r.name, r]));
    for (const p of plugins) {
      if (testSources) { outcomes.push({ p, outcome: await test(String(p.name)) }); continue; }
      // Not tested this time: keep the last result, change nothing.
      const last = previous.get(String(p.name));
      outcomes.push({ p, skipped: true, outcome: { ok: last ? !!last.ok : true, results: last?.results ?? 0, error: last?.error, ms: (last?.seconds ?? 0) * 1000 } });
    }
    const failedCount = outcomes.filter((o) => !o.outcome.ok).length;
    const outage = testSources && outcomes.length >= 3 && failedCount / outcomes.length >= OUTAGE_SHARE;
    /** @type {any[]} */
    const results = [];
    for (const { p, outcome, skipped } of outcomes) {
      const name = String(p.name);
      let enabled = !!p.enabled;
      try {
      if (outage || skipped) {
        // Leave everything as it is; the next check decides.
      } else if (outcome.ok) {
        state.fails[name] = 0;
        if (!enabled) {
          await setEnabled(name, true);
          enabled = true;
          news.push(`${name} works again and was switched back on`);
        }
      } else {
        state.fails[name] = (state.fails[name] || 0) + 1;
        if (enabled && state.fails[name] >= FAILS_BEFORE_OFF) {
          await setEnabled(name, false);
          enabled = false;
          news.push(`${name} failed ${state.fails[name]} checks in a row (${outcome.error}) and was switched off`);
        }
      }
      } catch (/** @type {any} */ err) {
        logger?.warn('could not switch a search source on or off', { name, error: String(err?.message || err) });
      }
      results.push({ name, version: p.version, enabled, ok: outcome.ok, results: outcome.results, error: outcome.error, seconds: Math.round(outcome.ms / 100) / 10 });
    }

    // 3. Community plugins: announce newer upstream versions, never install them.
    /** @type {any[]} */
    const updates = [];
    let community = {};
    try {
      community = JSON.parse(fs.readFileSync(sourcesFile, 'utf8')).community || {};
    } catch { /* no list: nothing to compare */ }
    for (const [name, url] of Object.entries(community)) {
      const installed = plugins.find((p) => p.name === name);
      if (!installed) continue;
      const known = (state.report?.updates || []).find((/** @type {any} */ u) => u.name === name);
      try {
        const upstream = versionOf(await getText(String(url)));
        if (upstream && newer(upstream, String(installed.version))) {
          updates.push({ name, installed: installed.version, upstream, url });
          if (known?.upstream !== upstream) news.push(`${name} ${upstream} is available (installed ${installed.version}); review it before installing`);
        }
      } catch (/** @type {any} */ e) {
        if (known && newer(known.upstream, String(installed.version))) updates.push(known); // or the next good answer would be news again
        logger?.warn('could not check a community plugin for updates', { name, error: String(e?.message || e) });
      }
    }

    if (outage) news.push(`almost every source failed (${failedCount} of ${outcomes.length}), probably an internet problem; nothing was switched off`);
    const report = {
      checkedAt: new Date(now()).toISOString(),
      sourcesTested: testSources,
      sourcesTestedAt: testSources ? new Date(now()).toISOString() : state.report?.sourcesTestedAt ?? null,
      officialUpdate,
      working: results.filter((r) => r.ok).length,
      plugins: results,
      updates,
    };
    state.report = report;
    save(state);
    logger?.info('search source check', { working: report.working, of: results.length, changes: news });
    if (news.length && notifier) notifier.send(`Search sources: ${news.join('; ')}`, { audience: 'owner' }).catch(() => false);
    return report;
  }

  return {
    /** Run a check now (one at a time). @param {{ testSources?: boolean }} [options] */
    check(options) {
      running ??= check(options).finally(() => { running = null; });
      return running;
    },
    /** The last report, or null before the first check. */
    lastReport: () => load().report,
    start() {
      // Daily: plugin updates only (qBittorrent's and GitHub's servers), no test searches.
      const run = () => this.check({ testSources: false }).catch((e) => logger?.warn('search source check failed', { error: String(e?.message || e) }));
      timers.push(setTimeout(run, FIRST_RUN_DELAY_MS));
      timers.push(setInterval(run, RUN_INTERVAL_MS));
      for (const t of timers) t.unref();
    },
    stop() {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
    },
  };
}

module.exports = { createSourceHealth, killTree, newer, versionOf };
