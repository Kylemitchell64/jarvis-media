'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { replaceFile, setAside } = require('./replaceFile');

/**
 * Other computers' media in this computer's libraries (docs/DEVICES.md). Each
 * paired computer is mounted at /mnt/jarvis/<id>/movies and /tv. This keeps
 * only what can be played listed: titles of a computer that is off leave
 * Jarvis's own pages within a minute, and Plex and Jellyfin after ten. An extra
 * drive of this computer (firstDrive.js) is kept the same way, but its titles
 * leave at once: a drive does not restart, somebody pulled it out.
 *
 * Tested on Plex on 2026-12-23: when a folder is taken out of a library and put
 * back, titles Plex has identified keep their watched marks, progress and
 * rating. The added date is lost, and so are the marks of titles it could not
 * identify, so those are written down first and put back after.
 */

const CHECK_MS = 30 * 1000;
/** One lost request is not a computer that is off. */
const MISSES = 2;
/** Longer than a restart, so a Windows update does not empty the libraries. */
const DETACH_MS = 10 * 60 * 1000;
/** How often a computer that is on is looked through for new and deleted files. */
const LOOK_MS = 2 * 60 * 1000;
const READ_MS = 20 * 1000;
const MAX_DEPTH = 5;
const KEEP_MARKS_MS = 90 * 24 * 60 * 60 * 1000;
/** Looking for titles that came back reads the whole library, so it slows down while none do. */
const RESTORE_FIRST_MS = 60 * 1000;
const RESTORE_MAX_MS = 60 * 60 * 1000;

/** The extra drive, among the ids of computers (which have no capitals). */
const DRIVE = 'DRIVE';
const ROOT = '/mnt/jarvis';
const FOLDER = /^(movies|tv)(-\d+)?$/;
/** A library folder on another computer: its id and folder name. */
const MOUNTED = /^\/mnt\/jarvis\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/;
/** The first computer was mounted by hand at /mnt/<id>, before there was /mnt/jarvis. */
const BY_HAND = /^\/mnt\/([a-z0-9-]+)\/([a-z0-9-]+)\/?$/;
const KINDS = [
  { plex: 'movie', jellyfin: 'movies', folder: 'movies', leaf: 1 },
  { plex: 'show', jellyfin: 'tvshows', folder: 'tv', leaf: 4 },
];

/** How soon Plex is asked again whether it is done with a folder that left. */
const TRASH_MS = 2000;
/** So often it is asked that soon, and after that with every check until it is given up. */
const TRASH_QUICK = 15;
const TRASH_TRIES = 100;

/** @typedef {{ online: boolean, misses: number, offSince: number }} Seen */
/** @typedef {{ at: number, added: number, watched: boolean, offset: number, rating: number }} Marks */

/** @param {string} dir @returns {Promise<{ name: string, folder: boolean }[]>} */
const readFolder = async (dir) => (await fs.promises.readdir(dir, { withFileTypes: true })).map((d) => ({ name: d.name, folder: d.isDirectory() }));

/** A file's name that stays the same however its computer is mounted. @param {string} file */
const placeOf = (file) => file.replace(/^\/mnt\/(jarvis\/)?/, '');
/** @param {any} item @returns {string[]} */
const filesOf = (item) => (item.Media || []).flatMap((/** @type {any} */ m) => m.Part || []).map((/** @type {any} */ p) => String(p.file || '')).filter(Boolean);
/** @param {string} file @param {string[]} folders */
const isUnder = (file, folders) => folders.some((f) => file.startsWith(`${f.replace(/\/$/, '')}/`));

/**
 * @param {object} deps
 * @param {{ enabled: boolean, list: () => Promise<{ id: string, name: string, online: boolean }[]> }} deps.computers
 * @param {ReturnType<typeof import('./plex').createPlex>} deps.plex
 * @param {ReturnType<typeof import('./jellyfin').createJellyfin>} deps.jellyfin
 * @param {(folder: string, reason: string) => Promise<unknown>} deps.scanFolder
 * @param {() => void} deps.onChange the libraries, or what may be shown of them, changed
 * @param {string} deps.dataFile
 * @param {{ enabled: boolean, movies: string, tv: string, holds: (dir: string) => boolean, away: () => boolean, look: () => Promise<unknown> }} [deps.drive] an extra drive with library folders
 * @param {typeof readFolder} [deps.read]
 * @param {() => number} [deps.now]
 * @param {import('./logger').Logger} [deps.logger]
 */
function createDeviceMedia({ computers, plex, jellyfin, scanFolder, onChange, dataFile, drive, read = readFolder, now = Date.now, logger }) {
  /** @type {Map<string, Seen>} */
  const seen = new Map();
  /** What each mounted folder held at the last look. @type {Map<string, { at: number, files: string }>} */
  const looks = new Map();
  /** Folders whose read has not come back yet: a stuck mount must not collect waiting reads. @type {Set<string>} */
  const stuck = new Set();
  /** @type {Map<string, string>} */
  const lastProblem = new Map();
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  let checking = false;
  let again = false;
  /** A library still has another computer's folder, so there is work even after the last one was removed. */
  let attached = false;

  /** @type {Record<string, Marks>} */
  let marks = {};
  try {
    marks = JSON.parse(fs.readFileSync(dataFile, 'utf8')) || {};
  } catch (/** @type {any} */ err) {
    setAside(dataFile, err, now(), logger);
  }
  function saveMarks() {
    replaceFile(dataFile, JSON.stringify(marks));
  }

  /** Say what went wrong once, not every half minute. @param {string} what @param {any} err */
  function problem(what, err) {
    const text = String(err?.message || err);
    if (lastProblem.get(what) !== text) logger?.warn(what, { error: text });
    lastProblem.set(what, text);
  }

  /** @param {string} dir */
  async function readSafely(dir) {
    if (stuck.has(dir)) throw new Error('the last read has not finished');
    stuck.add(dir);
    const reading = read(dir).finally(() => stuck.delete(dir));
    /** @type {NodeJS.Timeout | undefined} */
    let late;
    const limit = new Promise((_, reject) => { late = setTimeout(() => reject(new Error('reading took too long')), READ_MS); });
    try {
      return /** @type {{ name: string, folder: boolean }[]} */ (await Promise.race([reading, limit]));
    } finally {
      clearTimeout(late);
    }
  }

  /** Every file below a folder. Throws when any part cannot be read, so half a list is never used. @param {string} dir @returns {Promise<string[]>} */
  async function filesIn(dir, depth = 0) {
    /** @type {string[]} */
    const out = [];
    for (const item of await readSafely(dir)) {
      if (!item.folder) out.push(`${dir}/${item.name}`);
      else if (depth < MAX_DEPTH) out.push(...await filesIn(`${dir}/${item.name}`, depth + 1));
    }
    return out;
  }

  /** The computer a library folder is on: attached by Jarvis, or by hand for a computer that is known. @param {string} folder */
  function deviceOf(folder) {
    if (drive?.holds(folder)) return DRIVE;
    const id = MOUNTED.exec(folder)?.[1];
    if (id) return id;
    const byHand = BY_HAND.exec(folder)?.[1];
    return byHand && seen.has(byHand) ? byHand : null;
  }

  /** @param {string} file */
  function offline(file) {
    if (drive?.holds(file)) return drive.away();
    const id = /^\/mnt\/jarvis\/([a-z0-9-]+)\//.exec(file)?.[1];
    if (id) return !seen.get(id)?.online;
    const byHand = seen.get(/^\/mnt\/([a-z0-9-]+)\//.exec(file)?.[1] || '');
    return byHand ? !byHand.online : false;
  }

  /** Which computers answer. @returns {Promise<void>} */
  async function look() {
    const list = await computers.list();
    const before = JSON.stringify([...seen].map(([id, s]) => [id, s.online]));
    for (const id of [...seen.keys()]) if (!list.some((c) => c.id === id)) seen.delete(id);
    for (const c of list) {
      const s = seen.get(c.id) || { online: true, misses: 0, offSince: 0 };
      if (c.online) Object.assign(s, { online: true, misses: 0, offSince: 0 });
      else {
        s.misses += 1;
        s.offSince = s.offSince || now();
        s.online = s.misses < MISSES;
      }
      seen.set(c.id, s);
    }
    if (JSON.stringify([...seen].map(([id, s]) => [id, s.online])) !== before) onChange();
  }

  /** Folders of computers that answer right now and really hold something. @returns {Promise<string[]>} */
  async function readable() {
    /** @type {string[]} */
    const found = [];
    // Also while empty: the next download goes there.
    if (drive?.enabled && !drive.away()) found.push(drive.movies, drive.tv);
    for (const [id, s] of seen) {
      if (s.misses) continue;
      try {
        for (const item of await readSafely(`${ROOT}/${id}`)) {
          const folder = `${ROOT}/${id}/${item.name}`;
          if (item.folder && FOLDER.test(item.name) && (await readSafely(folder)).length) found.push(folder);
        }
      } catch (err) {
        problem(`the media of ${id} cannot be read`, err);
      }
    }
    return found;
  }

  /**
   * What a library's folders should be: folders of computers that are off or
   * were removed go, readable ones come, and nothing else is touched.
   * @param {string[]} current @param {string[]} ready
   */
  function plan(current, ready) {
    const gone = current.filter((folder) => {
      const id = deviceOf(folder);
      if (!id || ready.includes(folder)) return false;
      if (id === DRIVE) return Boolean(drive?.away());
      const s = seen.get(id);
      // The folder mounted by hand makes way for the same one under /mnt/jarvis.
      if (BY_HAND.test(folder)) return ready.includes(folder.replace('/mnt/', `${ROOT}/`));
      return !s || (s.offSince > 0 && now() - s.offSince >= DETACH_MS);
    });
    return { gone, added: ready.filter((f) => !current.includes(f)) };
  }

  /** Write down what Plex forgets. @param {string} section @param {number} leaf @param {string[]} folders */
  async function remember(section, leaf, folders) {
    const items = (await plex.json(`/library/sections/${section}/all?type=${leaf}`)).Metadata || [];
    for (const item of items) {
      const file = filesOf(item).find((f) => isUnder(f, folders));
      if (!file) continue;
      // It may have gone again before its older marks were put back: those still count.
      const place = placeOf(file);
      const old = Object.hasOwn(marks, place) ? marks[place] : null;
      const added = Number(item.addedAt) || 0;
      marks[place] = {
        at: now(), added: old?.added ? Math.min(old.added, added || old.added) : added,
        watched: Number(item.viewCount) > 0 || !!old?.watched,
        offset: Number(item.viewOffset) || old?.offset || 0, rating: Number(item.userRating) || old?.rating || 0,
      };
    }
    saveMarks();
  }

  /** @param {string} endpoint @param {string} method */
  async function change(endpoint, method) {
    const res = await plex.raw(endpoint, { method, retries: 0 });
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) throw new Error(`Plex answered HTTP ${res.status}`);
  }

  /** Give titles that came back their added date, and their marks when Plex lost them. @param {string} section @param {number} leaf @returns {Promise<number>} how many came back */
  async function restore(section, leaf) {
    const items = (await plex.json(`/library/sections/${section}/all?type=${leaf}`)).Metadata || [];
    let done = 0;
    for (const item of items) {
      const place = filesOf(item).filter((f) => f.startsWith('/mnt/')).map(placeOf).find((p) => Object.hasOwn(marks, p));
      const key = String(item.ratingKey);
      if (item.deletedAt) continue; // still listed, not back
      if (!place || !/^\d+$/.test(key)) continue;
      const old = marks[place];
      const query = `key=${key}&identifier=com.plexapp.plugins.library`;
      if (old.added && Number(item.addedAt) > old.added) await change(`/library/sections/${section}/all?type=${leaf}&id=${key}&addedAt.value=${old.added}`, 'PUT');
      if (!String(item.guid || '').startsWith('plex://') && !item.viewCount && !item.viewOffset) {
        if (old.watched) await change(`/:/scrobble?${query}`, 'GET');
        if (old.offset) await change(`/:/progress?${query}&time=${old.offset}&state=stopped`, 'GET');
        if (old.rating) await change(`/:/rate?${query}&rating=${old.rating}`, 'PUT');
      }
      delete marks[place];
      done += 1;
    }
    if (done) {
      saveMarks();
      onChange();
      logger?.info('put back dates and marks', { titles: done });
    }
    return done;
  }

  /** When each library is next searched for titles that came back. @type {Map<string, { at: number, wait: number }>} */
  const restores = new Map();

  /** Libraries whose folders changed (or may have) without a scan that was accepted. @type {Set<string>} */
  const owed = new Set();

  /** Libraries that may still list titles of a folder that left, and how often that was looked at. @type {Map<string, number>} */
  const leaving = new Map();
  /** What happened before the start is not known, so every library is looked at once. */
  let lookedOnce = false;
  /** @type {NodeJS.Timeout | null} */
  let soon = null;

  /**
   * With "Empty trash automatically" off, Plex goes on listing titles whose folder
   * was taken out. Its trash is emptied only when all of it is outside the
   * library's folders: what is in a folder that just cannot be read may come back.
   * @param {any} section @param {number} leaf @param {string[]} folders
   * @returns {Promise<boolean>} whether nothing is left to do
   */
  async function clearLeft(section, leaf, folders) {
    if (section.refreshing) return false;
    const items = (await plex.json(`/library/sections/${section.key}/all?type=${leaf}`)).Metadata || [];
    const missing = items.flatMap((/** @type {any} */ item) => (item.Media || []).filter((/** @type {any} */ m) => item.deletedAt || m.deletedAt).flatMap((/** @type {any} */ m) => filesOf({ Media: [m] })));
    if (missing.length && missing.every((/** @type {string} */ f) => !isUnder(f, folders))) {
      await change(`/library/sections/${section.key}/emptyTrash`, 'PUT');
      logger?.info('took titles of a folder that left out of Plex', { library: section.title, files: missing.length });
      onChange();
      return true;
    }
    // Still listed as if they were there: the scan has not got to them.
    return !items.some((/** @type {any} */ item) => !item.deletedAt && filesOf(item).some((f) => !isUnder(f, folders)));
  }

  /** @param {string[]} ready */
  async function syncPlex(ready) {
    const sections = (await plex.json('/library/sections')).Directory || [];
    attached = ready.length > 0 || sections.some((/** @type {any} */ s) => (s.Location || []).some((/** @type {any} */ l) => MOUNTED.test(String(l.path)) || drive?.holds(String(l.path))));
    for (const kind of KINDS) {
      // The library with a folder of this computer's own; without one there is nothing to add to.
      const section = sections.find((/** @type {any} */ s) => s.type === kind.plex && /^\d+$/.test(String(s.key))
        && (s.Location || []).some((/** @type {any} */ l) => !deviceOf(String(l.path))));
      if (!section) continue;
      /** @type {string[]} */
      const current = section.Location.map((/** @type {any} */ l) => String(l.path));
      const { gone, added } = plan(current, ready.filter((f) => path.posix.basename(f).startsWith(kind.folder)));
      if (gone.length || added.length || owed.has(section.key)) {
        if (gone.length) await remember(section.key, kind.leaf, gone);
        const query = new URLSearchParams({ name: section.title, agent: section.agent, scanner: section.scanner, language: section.language });
        for (const folder of [...current.filter((f) => !gone.includes(f)), ...added]) query.append('location', folder);
        owed.add(section.key);
        if (gone.length || added.length) {
          await change(`/library/sections/${section.key}?${query}`, 'PUT');
          logger?.info('changed a Plex library\'s folders', { library: section.title, added, removed: gone });
        }
        await change(`/library/sections/${section.key}/refresh`, 'GET');
        owed.delete(section.key);
        restores.delete(section.key);
        if (gone.length) leaving.set(section.key, 0);
        onChange();
      } else if (!lookedOnce || leaving.has(section.key)) {
        const tries = (leaving.get(section.key) ?? 0) + 1;
        if (await clearLeft(section, kind.leaf, current) || tries > TRASH_TRIES) leaving.delete(section.key);
        else leaving.set(section.key, tries);
      } else if (Object.keys(marks).length && current.some((f) => MOUNTED.test(f) || drive?.holds(f))) {
        const next = restores.get(section.key);
        if (next && now() < next.at) continue;
        const wait = await restore(section.key, kind.leaf) ? RESTORE_FIRST_MS : Math.min((next?.wait ?? RESTORE_FIRST_MS / 2) * 2, RESTORE_MAX_MS);
        restores.set(section.key, { at: now() + wait, wait });
      }
    }
    lookedOnce = true;
    if (timer && !soon && [...leaving.values()].some((tries) => tries < TRASH_QUICK)) {
      soon = setTimeout(() => { soon = null; check(); }, TRASH_MS);
      soon.unref();
    }
  }

  /** @param {string[]} ready */
  async function syncJellyfin(ready) {
    if (!jellyfin.configured) return;
    const libraries = await jellyfin.folders();
    for (const kind of KINDS) {
      const library = libraries.find((l) => l.type === kind.jellyfin && l.paths.some((p) => !deviceOf(p)));
      if (!library) continue;
      const { gone, added } = plan(library.paths, ready.filter((f) => path.posix.basename(f).startsWith(kind.folder)));
      if (!gone.length && !added.length && !owed.has(library.name)) continue;
      owed.add(library.name);
      for (const folder of gone) await jellyfin.removeFolder(library.name, folder);
      for (const folder of added) await jellyfin.addFolder(library.name, folder);
      logger?.info('changed a Jellyfin library\'s folders', { library: library.name, added, removed: gone });
      await jellyfin.scanAll();
      owed.delete(library.name);
      onChange();
    }
  }

  /** Scan a folder when files came or went on the other computer. @param {string[]} ready */
  async function lookForChanges(ready) {
    for (const folder of ready) {
      if (drive?.holds(folder)) continue; // Jarvis asks for a scan itself when a download is done
      const last = looks.get(folder);
      if (last && now() - last.at < LOOK_MS) continue;
      try {
        const files = (await filesIn(folder)).sort().join('\n');
        // Nothing at all is a mount that broke, not a computer that was emptied.
        const scanned = !files || !last || last.files === files || await scanFolder(folder, 'files changed on another computer');
        if (files && scanned) looks.set(folder, { at: now(), files });
      } catch (err) {
        problem(`${folder} cannot be read`, err);
      }
    }
  }

  async function check() {
    if (checking) again = true;
    if (checking || (!computers.enabled && !drive?.enabled && !seen.size && !attached)) return;
    checking = true;
    try {
      // First, and not held up by a computer that does not answer.
      if (drive?.enabled) await drive.look();
      if (computers.enabled || seen.size || attached) await look();
      const ready = await readable();
      await syncPlex(ready).catch((err) => problem('could not bring Plex in line with the other computers', err));
      await syncJellyfin(ready).catch((err) => problem('could not bring Jellyfin in line with the other computers', err));
      await lookForChanges(ready);
      const old = Object.keys(marks).filter((k) => now() - marks[k].at > KEEP_MARKS_MS);
      if (old.length) {
        for (const k of old) delete marks[k];
        saveMarks();
      }
    } catch (err) {
      problem('could not check the other computers', err);
    } finally {
      checking = false;
    }
    // The drive came or went meanwhile.
    if (again) {
      again = false;
      await check();
    }
  }

  return {
    check,
    /** Nothing here can be played now: every copy is on a computer that is off. @param {string[]} files */
    hidden: (files) => files.length > 0 && files.every(offline),
    start() {
      if (timer) return;
      check();
      timer = setInterval(check, CHECK_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      if (soon) clearTimeout(soon);
      timer = soon = null;
    },
  };
}

module.exports = { createDeviceMedia };
