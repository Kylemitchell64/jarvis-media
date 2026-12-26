'use strict';

const fs = require('node:fs');
const { AppError } = require('./errors');
const { replaceFile, setAside } = require('./replaceFile');

/**
 * Deleting titles that are stored on a contributor (docs/DEVICES.md). Its folders
 * are mounted read-only, so Plex here cannot do it: the contributor's own Jarvis
 * is asked, and it takes that only from its main server.
 *
 * Plex on a main server keeps entries whose files are missing, or a computer that
 * is off would empty its library. So what was deleted is written down: it stays out
 * of Jarvis's pages, and its entry is taken out of Plex once the mount shows it gone.
 */

/** A file on another computer: the computer's id, then the path its share uses. */
const MOUNTED = /^\/mnt\/jarvis\/([a-z0-9-]+)\/(.+)$/;
const BATCH = 100;
const TIDY_MS = 60 * 1000;
/** The mount reads its list again every two minutes. A file still there after this is a new one. */
const STALE_MS = 15 * 60 * 1000;
/** When to look again at an entry Plex was asked to drop, or would not. */
const RETRY_MS = 60 * 60 * 1000;

/** @typedef {{ at: number, key: string, next?: number }} Gone when it was deleted, and Plex's key of the film or episode */
/** @param {string} file */
const defaultExists = (file) => fs.promises.access(file).then(() => true, () => false);

/**
 * @param {object} deps
 * @param {Pick<ReturnType<typeof import('./computers').createComputers>, 'enabled' | 'assertOn' | 'deleteFiles'>} deps.computers
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {string} deps.dataFile
 * @param {() => void} [deps.onChange] an entry left Plex
 * @param {(file: string) => Promise<boolean>} [deps.exists]
 * @param {() => number} [deps.now]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createDeviceFiles({ computers, plex, dataFile, onChange = () => undefined, exists = defaultExists, now = Date.now, logger }) {
  /** @type {Map<string, Gone>} */
  const gone = new Map();
  try {
    for (const [file, was] of Object.entries(JSON.parse(fs.readFileSync(dataFile, 'utf8')))) if (MOUNTED.test(file) && Number.isFinite(was?.at)) gone.set(file, was);
  } catch (/** @type {any} */ err) {
    setAside(dataFile, err, now(), logger);
  }
  function save() {
    try {
      replaceFile(dataFile, JSON.stringify(Object.fromEntries(gone)));
    } catch (/** @type {any} */ err) {
      logger?.warn('could not write down what was deleted on another computer', { error: String(err?.message || err) });
    }
  }
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  let tidying = false;

  /** Take the versions whose files were all deleted out of Plex. @param {string} key @returns {Promise<boolean>} whether it was gone already */
  async function removeEntry(key) {
    const answer = await plex.raw(`/library/metadata/${key}`, { retries: 0 });
    if (answer.status === 404) {
      await answer.arrayBuffer().catch(() => undefined);
      return true;
    }
    if (!answer.ok) throw new Error(`Plex answered HTTP ${answer.status}`);
    /** @type {any[]} */
    const media = (/** @type {any} */ (await answer.json())).MediaContainer?.Metadata?.[0]?.Media || [];
    const dead = media.filter((m) => m.Part?.length && m.Part.every((/** @type {any} */ p) => gone.has(String(p.file))));
    if (!dead.length) return true;
    const targets = dead.length === media.length ? [key] : dead.map((m) => `${key}/media/${Number(m.id)}`);
    for (const target of targets) {
      const res = await plex.deleteItem(target);
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`Plex answered HTTP ${res.status}`);
    }
    onChange();
    return false; // forgotten once Plex really stopped listing it
  }

  async function tidy() {
    if (tidying || !gone.size) return;
    tidying = true;
    try {
      let changed = false;
      for (const [file, was] of [...gone]) {
        if (now() < (was.next ?? 0)) continue;
        const [, id, rest] = MOUNTED.exec(file) || [];
        // With the mount away, every file looks deleted.
        if (!(await exists(`/mnt/jarvis/${id}/${String(rest).split('/')[0]}`))) continue;
        if (await exists(file)) {
          if (now() - was.at < STALE_MS) continue;
          gone.delete(file);
          changed = true;
          onChange();
          continue;
        }
        try {
          if (await removeEntry(was.key)) gone.delete(file);
          else was.next = now() + RETRY_MS;
        } catch (/** @type {any} */ err) {
          if (!was.next) logger?.warn('Plex still lists a title that was deleted on another computer', { error: String(err?.message || err) });
          was.next = now() + RETRY_MS;
        }
        changed = true;
      }
      if (changed) save();
    } finally {
      tidying = false;
    }
  }

  return {
    get enabled() { return computers.enabled; },
    /** @param {string} file */
    isOnDevice: (file) => MOUNTED.test(file),
    /** @param {string} file */
    isGone: (file) => gone.has(file),
    tidy,

    /** Every computer has to be on before the first file goes. @param {{ file: string, key: string }[]} files @param {string} title */
    async remove(files, title) {
      /** @type {Map<string, Map<string, string>>} */
      const byDevice = new Map();
      for (const { file, key } of files) {
        const [, id, rest] = MOUNTED.exec(file) || [];
        if (!id || !/^\d+$/.test(key)) throw new AppError(400, 'That file is not on another computer');
        byDevice.set(id, (byDevice.get(id) || new Map()).set(rest, key));
      }
      for (const id of byDevice.keys()) await computers.assertOn(id);
      for (const [id, list] of byDevice) {
        const all = [...list];
        for (let i = 0; i < all.length; i += BATCH) {
          const batch = all.slice(i, i + BATCH);
          await computers.deleteFiles(id, { title, files: batch.map(([rest]) => rest) });
          for (const [rest, key] of batch) gone.set(`/mnt/jarvis/${id}/${rest}`, { at: now(), key });
          save();
        }
      }
    },

    start() {
      if (timer) return;
      timer = setInterval(() => { tidy().catch((err) => logger?.warn('could not tidy up after deleting', { error: String(err?.message || err) })); }, TIDY_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createDeviceFiles };
