'use strict';

/**
 * Copies of the other computers' data (snapshot.js), kept here in case one of
 * their drives dies. Fetched once a day while that computer is on.
 *
 * A copy only counts once it has been opened: every file must match its hash,
 * every list must parse and every row of every database must read. Until then
 * the older copies stay. The kept ones are read again each week, because a copy
 * nobody has read since is a hope, not a backup.
 */

const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { AppError } = require('./errors');
const { MANIFEST, checkManifest, verifyApart } = require('./copyCheck');
const { replaceFile } = require('./replaceFile');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TICK_MS = 30 * 60 * 1000;
const FIRST_TICK_MS = 5 * 60 * 1000;
/** A little under a day, so the time does not creep later each day. */
const COPY_EVERY_MS = 22 * HOUR_MS;
const RECHECK_EVERY_MS = 7 * DAY_MS;
const KEEP = 7;
/** A file that stops arriving is given up after this long; a large one may take as long as it needs. */
const STALLED_MS = 60 * 1000;
/** Left free on this drive whatever happens. */
const RESERVE_BYTES = 5 * 1024 ** 3;
const PARTIAL = '.new';
/** When the copies were last read again, and which could not be: reading them after every start would be for nothing. */
const CHECKED = 'checked.json';

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./computers').createComputers>} deps.computers
 * @param {string} deps.dir
 * @param {import('./logger').Logger} deps.logger
 * @param {() => number} [deps.now]
 * @param {(dir: string) => Promise<{ bsize: number, bavail: number }>} [deps.statfs]
 * @param {number} [deps.stalledMs]
 */
function createKeptCopies({ computers, dir, logger, now = Date.now, statfs = fsp.statfs, stalledMs = STALLED_MS }) {
  /** @type {Map<string, { onSince: number | null, old: boolean, checkedAt: number, retriedAt: number, bad: string[] }>} */
  const states = new Map();
  /** @type {Promise<void> | null} */
  let running = null;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];

  /** @param {string} id */
  const stateOf = (id) => {
    let s = states.get(id);
    if (!s) {
      s = { onSince: null, old: false, checkedAt: 0, retriedAt: 0, bad: [] };
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(dir, id, CHECKED), 'utf8'));
        if (Number.isFinite(saved.checkedAt) && Array.isArray(saved.bad)) Object.assign(s, { checkedAt: saved.checkedAt, bad: saved.bad });
      } catch { /* never read again yet */ }
      states.set(id, s);
    }
    return s;
  };
  /** The day-named copies of one computer, oldest first. @param {string} id */
  const copiesOf = async (id) => (await fsp.readdir(path.join(dir, id)).catch(() => [])).filter((n) => /^\d{4}-\d{2}-\d{2}T\d{4}$/.test(n)).sort();
  /** @param {string} name */
  const timeOf = (name) => Date.parse(`${name.slice(0, 13)}:${name.slice(13)}:00Z`);

  /** @param {string} id */
  async function fetchCopy(id) {
    const manifest = checkManifest(await computers.copyManifest(id));
    const total = manifest.files.reduce((sum, f) => sum + f.size, 0);
    const home = path.join(dir, id);
    const partial = path.join(home, PARTIAL);
    await fsp.rm(partial, { recursive: true, force: true });
    await fsp.mkdir(partial, { recursive: true });
    const disk = await statfs(home);
    if (disk.bavail * disk.bsize - total < RESERVE_BYTES) throw new Error('not enough free space here');
    try {
      for (const [index, f] of manifest.files.entries()) {
        const to = path.join(partial, f.path);
        await fsp.mkdir(path.dirname(to), { recursive: true });
        const body = await computers.copyFile(id, manifest.id, index);
        let left = f.size;
        const limit = new Transform({
          transform(chunk, _encoding, done) {
            stalled.refresh();
            left -= chunk.length;
            done(left < 0 ? new Error(`${f.path} is longer than announced`) : null, chunk);
          },
        });
        const stalled = setTimeout(() => limit.destroy(new Error(`${f.path} stopped arriving`)), stalledMs);
        try {
          await pipeline(Readable.fromWeb(/** @type {any} */ (body)), limit, fs.createWriteStream(to));
        } finally {
          clearTimeout(stalled);
        }
      }
      await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 2));
      await verifyApart(partial);
      const name = new Date(now()).toISOString().slice(0, 16).replace(/:/g, '');
      await fsp.rm(path.join(home, name), { recursive: true, force: true });
      await fsp.rename(partial, path.join(home, name));
    } catch (err) {
      await fsp.rm(partial, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    // Only after the new one is in place, and never a computer's last one.
    for (const old of (await copiesOf(id)).slice(0, -KEEP)) await fsp.rm(path.join(home, old), { recursive: true, force: true });
    logger.info('kept a copy of another computer\'s data', { computer: id, files: manifest.files.length, megabytes: Math.round(total / 1024 ** 2) });
  }

  /** @param {string} id */
  async function recheck(id) {
    const s = stateOf(id);
    const due = now() - s.checkedAt >= RECHECK_EVERY_MS;
    // One that could not be read is tried again the next day: its file may only have been in use.
    if (!due && (!s.bad.length || now() - s.retriedAt < DAY_MS)) return;
    s.retriedAt = now();
    const names = await copiesOf(id);
    if (due) s.checkedAt = now();
    /** @type {string[]} */
    const bad = [];
    for (const name of due ? names : names.filter((n) => s.bad.includes(n))) {
      await verifyApart(path.join(dir, id, name)).catch((err) => {
        bad.push(name);
        logger.warn('a kept copy cannot be read any more', { computer: id, copy: name, error: String(err?.message || err) });
      });
    }
    s.bad = bad;
    try {
      if (names.length) replaceFile(path.join(dir, id, CHECKED), JSON.stringify({ checkedAt: s.checkedAt, bad }));
    } catch (/** @type {any} */ err) {
      logger.warn('could not write down when the kept copies were read', { computer: id, error: String(err?.message || err) });
    }
  }

  async function round() {
    for (const c of await computers.list()) {
      const s = stateOf(c.id);
      await recheck(c.id);
      if (!c.online) {
        s.onSince = null;
        continue;
      }
      s.onSince ??= now();
      const names = await copiesOf(c.id);
      if (names.length && now() - timeOf(names[names.length - 1]) < COPY_EVERY_MS) continue;
      try {
        await fetchCopy(c.id);
        s.old = false;
      } catch (/** @type {any} */ err) {
        s.old = err instanceof AppError && err.status === 404; // a Jarvis from before this existed
        if (!s.old) logger.warn('no copy of another computer\'s data this time', { computer: c.id, error: String(err?.message || err) });
      }
    }
  }

  function check() {
    running ??= round().finally(() => { running = null; });
    return running;
  }

  return {
    check,

    /** For each computer: its newest good copy, and whether it should have a newer one. */
    async report() {
      return Promise.all((await computers.list()).map(async (c) => {
        const s = stateOf(c.id);
        const good = (await copiesOf(c.id)).filter((n) => !s.bad.includes(n));
        const last = good.length ? timeOf(good[good.length - 1]) : null;
        const manifest = last === null ? null : await fsp.readFile(path.join(dir, c.id, good[good.length - 1], MANIFEST), 'utf8').then(JSON.parse).catch(() => null);
        return {
          id: c.id, name: c.name, last, count: good.length, damaged: s.bad.length, outdated: s.old,
          missing: /** @type {string[]} */ (manifest?.missing || []),
          /** It has been on long enough for several tries. */
          late: !s.old && s.onSince !== null && now() - s.onSince > 3 * HOUR_MS && (last === null || now() - last > COPY_EVERY_MS + 6 * HOUR_MS),
        };
      }));
    },

    start() {
      const run = () => check().catch((err) => logger.warn('keeping copies failed', { error: String(err?.message || err) }));
      timers.push(setTimeout(run, FIRST_TICK_MS), setInterval(run, TICK_MS));
      for (const t of timers) t.unref?.();
    },
    stop() { for (const t of timers) clearTimeout(t); timers.length = 0; },
  };
}

module.exports = { createKeptCopies };
