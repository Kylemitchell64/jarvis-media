'use strict';

/**
 * Where a title is stored, and "Back up after watching": the films and episodes
 * of a chosen title are copied to a chosen drive once they were watched in Plex
 * or Jellyfin. A drive is this computer's own disk, its extra drive
 * (firstDrive.js), or another of the owner's computers (incoming.js).
 *
 * A simple USB drive nearly stops when much is written all over it, so files go
 * one after another, while nobody is watching. Every file is copied under another
 * name, read back and compared, and only then given its place, so the libraries
 * never see half a file.
 *
 * What went from this computer's own disk to its extra drive leaves the disk, once
 * Plex lists the copy as another version of the same title. Nothing else is
 * ever taken away.
 */

const express = require('express');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');
const { sizeOf, copyChecked } = require('./fileCopy');
const { replaceFile, setAside } = require('./replaceFile');
const { route } = require('./security');

const CHECK_INTERVAL_MS = 60 * 1000;
/** How long a file that could not be copied is left alone. */
const RETRY_MS = 60 * 60 * 1000;
/** How often another computer is asked how far a file is. */
const ASK_MS = 3000;
const SUBTITLE = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
const OWN = 'this';
const DRIVE = 'drive';

/**
 * A drive that titles can be on. The folders are there for the ones on this computer.
 * @typedef {{ id: string, name: string, how: 'direct' | 'network', online: boolean, receives: boolean, busy?: boolean, free: number, keep: number, movies?: string, tv?: string, incomplete?: string }} Place
 */
/** @typedef {{ from: string, to: string, rest: string }} Copy */
/** @typedef {{ kind: 'movie' | 'tv', roots: string[], items: any[] }} Library */
/** @typedef {{ title: string, to: string[] }} Chosen */

/** @param {any} media @returns {string[]} */
const filesOf = (media) => (media?.Part || []).map((/** @type {any} */ p) => String(p.file || '')).filter(Boolean);
/** @param {any} media */
const bytesOf = (media) => (media?.Part || []).reduce((/** @type {number} */ sum, /** @type {any} */ p) => sum + (Number(p.size) || 0), 0);
/** @param {string} file @param {string} folder */
const isIn = (file, folder) => Boolean(folder) && file.startsWith(folder.replace(/[\\/]+$/, '') + path.sep);
/** The film, or the show of an episode: stays the same when Plex lists it anew. @param {any} item */
const titleId = (item) => String(item.grandparentGuid || item.guid || '');
/** @param {any} item */
const titleKey = (item) => String(item.grandparentRatingKey || item.ratingKey || '');
/** Its versions whose files are not known to be gone. @param {any} item @returns {any[]} */
const versions = (item) => (item.deletedAt ? [] : (item.Media || []).filter((/** @type {any} */ m) => !m.deletedAt && filesOf(m).length));

/**
 * @param {object} deps
 * @param {() => Promise<Place[]>} deps.places every drive, the ones of this computer first
 * @param {(file: string) => string} deps.placeOf the id of the drive a file is on
 * @param {() => Promise<any[]>} deps.downloads what qBittorrent has
 * @param {() => Promise<boolean>} deps.idle whether nobody is watching anything
 * @param {() => Promise<Library[]>} deps.libraries the films and episodes Plex lists
 * @param {() => Promise<Set<string>>} deps.watchedElsewhere files watched in Jellyfin
 * @param {(id: string, file: { kind: string, path: string[], size: number, file: string }) => Promise<{ state: string, error?: string }>} deps.send offer a file to another computer, or ask how far it is
 * @param {(key: string) => Promise<Response>} deps.deleteItem
 * @param {(folder: string, reason: string) => Promise<unknown>} deps.scanFolder
 * @param {string} deps.dataFile
 * @param {(text: string) => void} [deps.notify] tell the owner
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {typeof copyChecked} [deps.copy]
 */
function createBackups({
  places, placeOf, downloads, idle, libraries, watchedElsewhere, send, deleteItem, scanFolder, dataFile, notify, now = Date.now, logger, copy = copyChecked,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }),
}) {
  /** By Plex's lasting id. @type {Record<string, Chosen>} */
  let chosen = {};
  /** Copies made and compared: where each is, and what it was made from. @type {Record<string, { from: string, size: number }>} */
  let made = {};
  /** The drive somebody chose for backups; empty until then. */
  let backupDrive = '';
  /** Drives the owner was told are full. @type {Set<string>} */
  let saidFull = new Set();
  try {
    const kept = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    // The first version knew one drive only, and kept just the name.
    chosen = Object.fromEntries(Object.entries(kept.chosen || {}).map(([id, c]) => [id, typeof c === 'string' ? { title: c, to: [DRIVE] } : /** @type {Chosen} */ (c)]));
    made = kept.made || {};
    backupDrive = String(kept.backupDrive || '');
    saidFull = new Set(kept.saidFull || []);
  } catch (/** @type {any} */ err) {
    setAside(dataFile, err, now(), logger);
  }
  const save = () => replaceFile(dataFile, JSON.stringify({ chosen, made, backupDrive, saidFull: [...saidFull] }));
  /** When something that failed is tried again. @type {Map<string, number>} */
  const later = new Map();
  /** What is being copied now. @type {{ to: string, key: string, title: string } | null} */
  let current = null;
  /** Why the last try failed, by drive and title. @type {Map<string, string>} */
  const failed = new Map();
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let running = null;

  /** @param {any} media @param {string} id */
  const isOn = (media, id) => filesOf(media).every((f) => placeOf(f) === id);
  /** What a copy on another computer is remembered as. @param {string} id @param {string} kind @param {string} rest */
  const farKey = (id, kind, rest) => `${id}|${kind}/${rest.split(path.sep).join('/')}`;

  /** Whether it is on that drive, or was sent there and Plex has yet to see it. @param {any} item @param {Place} place @param {Library} library */
  function isThere(item, place, library) {
    const have = versions(item);
    if (have.some((m) => isOn(m, place.id))) return true;
    return place.how === 'network' && have.some((m) => filesOf(m).every((f) => {
      const root = library.roots.find((r) => isIn(f, r));
      return root && made[farKey(place.id, library.kind, path.relative(root, f))];
    }));
  }

  /** @param {any} item @param {Set<string>} seen */
  const isWatched = (item, seen) => Number(item.viewCount) > 0 || versions(item).some((m) => filesOf(m).some((f) => seen.has(f)));

  /** One version of a film or episode, with its subtitles, and where each file goes. @param {any} media @param {Library} library @param {Place} place @returns {Promise<Copy[] | null>} null when it cannot be copied now */
  async function plan(media, library, place) {
    /** @type {Copy[]} */
    const out = [];
    const base = (library.kind === 'tv' ? place.tv : place.movies) || '';
    for (const file of filesOf(media)) {
      const root = library.roots.find((r) => isIn(file, r));
      if (!root || await sizeOf(file).catch(() => null) === null) return null;
      const rest = path.relative(root, file);
      const to = place.how === 'network' ? farKey(place.id, library.kind, rest) : path.join(base, rest);
      // One that Jarvis made and is gone again was deleted by somebody.
      if (made[to] || (place.how === 'direct' && (!isIn(to, base) || await sizeOf(to) !== null))) return null;
      out.push({ from: file, to, rest });
      const stem = `${path.basename(file, path.extname(file))}.`;
      for (const name of await fsp.readdir(path.dirname(file)).catch(() => /** @type {string[]} */ ([]))) {
        if (!name.startsWith(stem) || !SUBTITLE.test(name)) continue;
        const beside = path.join(path.dirname(rest), name);
        const goes = place.how === 'network' ? farKey(place.id, library.kind, beside) : path.join(base, beside);
        if (!made[goes] && (place.how === 'network' || await sizeOf(goes) === null)) out.push({ from: path.join(path.dirname(file), name), to: goes, rest: beside });
      }
    }
    return out;
  }

  /** To a drive of this computer: all under other names first. @param {Copy[]} files @param {Place} place @returns {Promise<boolean>} */
  async function copyHere(files, place) {
    const folder = String(place.incomplete);
    const parts = files.map((_, i) => path.join(folder, `moving-${i}.part`));
    try {
      await fsp.mkdir(folder, { recursive: true });
      /** @type {number[]} */
      const sizes = [];
      for (const [i, f] of files.entries()) {
        if (!await idle()) return false;
        sizes.push(await copy(f.from, parts[i]));
      }
      for (const [i, f] of files.entries()) {
        await fsp.mkdir(path.dirname(f.to), { recursive: true });
        await fsp.rename(parts[i], f.to);
        made[f.to] = { from: f.from, size: sizes[i] };
        save();
      }
      return true;
    } finally {
      for (const part of parts) await fsp.rm(part, { force: true }).catch(() => undefined);
    }
  }

  /** To another computer, which fetches them itself. Left halfway, the next round goes on. @param {Copy[]} files @param {Place} place @param {string} kind @returns {Promise<boolean>} */
  async function copyFar(files, place, kind) {
    for (const f of files) {
      const size = Number(await sizeOf(f.from));
      for (;;) {
        if (!await idle()) return false;
        const { state, error } = await send(place.id, { kind, path: f.rest.split(path.sep), size, file: f.from });
        if (state === 'done') break;
        if (state !== 'copying' && state !== 'waiting') throw new Error(error || `${place.name} could not take it`);
        await sleep(ASK_MS);
      }
      made[f.to] = { from: f.from, size };
      save();
    }
    return true;
  }

  /** Folders that are empty now, up to the library's own. @param {string} file @param {string} root */
  async function clearFolders(file, root) {
    for (let dir = path.dirname(file); isIn(dir, root); dir = path.dirname(dir)) {
      if (!await fsp.rmdir(dir).then(() => true, () => false)) return;
    }
  }

  /** Take the version on this computer's own disk away, when Jarvis's copy of it is on the extra drive. @param {any} item @param {Library} library @param {string[]} busy */
  async function clearOwn(item, library, busy) {
    const all = versions(item);
    const copies = all.filter((m) => isOn(m, DRIVE)).flatMap(filesOf);
    for (const media of all) {
      const files = filesOf(media);
      if (!isOn(media, OWN) || files.some((f) => busy.some((b) => f === b || isIn(f, b)))) continue;
      const pairs = files.map((from) => ({ from, to: copies.find((c) => made[c]?.from === from) || '' }));
      let same = true;
      for (const { from, to } of pairs) same &&= Boolean(to) && await sizeOf(to) === made[to].size && await sizeOf(from) === made[to].size;
      if (!same || !/^\d+$/.test(String(item.ratingKey)) || !/^\d+$/.test(String(media.id)) || !await idle()) continue;
      const res = await deleteItem(`${item.ratingKey}/media/${media.id}`);
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`Plex answered HTTP ${res.status}`);
      const beside = Object.values(made).map((m) => m.from).filter((f) => SUBTITLE.test(f) && files.some((v) => f.startsWith(`${v.slice(0, -path.extname(v).length)}.`)));
      for (const f of beside) await fsp.rm(f, { force: true });
      for (const f of files) {
        const root = library.roots.find((r) => isIn(f, r));
        if (root) await clearFolders(f, root);
      }
      logger?.info('a watched title is on the extra drive now, and off this computer\'s own disk', { files });
    }
  }

  /** @param {any} item @param {Library} library @param {Place} place @param {string[]} busy @returns {Promise<boolean>} false: stop for now */
  async function backUp(item, library, place, busy) {
    const rank = (/** @type {any} */ m) => (isOn(m, OWN) ? 0 : isOn(m, DRIVE) ? 1 : 2);
    // One that is here first: it need not come over the network. Another computer can only fetch those.
    const sources = versions(item).filter((m) => !filesOf(m).some((f) => busy.some((b) => f === b || isIn(f, b))) && (place.how === 'direct' || rank(m) < 2))
      .sort((a, b) => rank(a) - rank(b));
    for (const media of sources) {
      const files = await plan(media, library, place);
      if (!files) continue;
      let need = 0;
      for (const f of files) need += Number(await sizeOf(f.from)) || 0;
      const fresh = (await places()).find((p) => p.id === place.id);
      if (!fresh?.online || fresh.busy) return true;
      if (fresh.free - need < fresh.keep) {
        if (!saidFull.has(place.id)) {
          saidFull.add(place.id);
          save();
          logger?.warn('a drive has no room for more watched titles', { drive: place.name });
          notify?.(`${place.name} is full, so backing up "${item.grandparentTitle || item.title}" is on hold. It goes on when there is room, or choose another drive under Storage.`);
        }
        return true;
      }
      if (saidFull.delete(place.id)) save();
      current = { to: place.id, key: titleKey(item), title: String(item.title || '') };
      if (!await (place.how === 'network' ? copyFar(files, place, library.kind) : copyHere(files, place))) return false;
      failed.delete(`${place.id}|${titleId(item)}`);
      logger?.info('backed up a watched title', { title: item.grandparentTitle || item.title, file: path.basename(files[0].from), drive: place.name });
      if (place.how === 'direct') await scanFolder(path.dirname(files[0].to), `backed up to ${place.name}`);
      return true;
    }
    return true;
  }

  async function round() {
    if (!Object.keys(chosen).length || !await idle()) return;
    const [all, seen, list, drives] = await Promise.all([libraries(), watchedElsewhere(), downloads(), places()]);
    // Finished ones too: qBittorrent still wants their files.
    const busy = list.map((t) => String(t?.content_path || t?.save_path || '')).filter(Boolean);
    for (const library of all) {
      for (const item of library.items) {
        const wanted = Object.hasOwn(chosen, titleId(item)) ? chosen[titleId(item)].to : [];
        for (const id of [...wanted]) {
          const place = drives.find((p) => p.id === id);
          const mark = `${id}|${item.ratingKey}`;
          if (!place?.online || place.busy || now() < (later.get(mark) ?? 0)) continue;
          try {
            if (isThere(item, place, library)) {
              if (id === DRIVE && !wanted.includes(OWN)) await clearOwn(item, library, busy);
            } else if ((place.how === 'direct' || place.receives) && isWatched(item, seen) && !await backUp(item, library, place, busy)) return;
          } catch (/** @type {any} */ err) {
            // Pulled out or switched off: it goes on when it is back.
            const after = (await places()).find((p) => p.id === id);
            if (!after?.online || after.busy) return;
            later.set(mark, now() + RETRY_MS);
            failed.set(`${id}|${titleId(item)}`, String(err?.message || err).slice(0, 200));
            logger?.warn('could not back up a watched title; trying again later', { title: item.title, drive: place.name, error: String(err?.message || err) });
          } finally {
            current = null;
          }
        }
      }
    }
  }

  function check() {
    running ??= round()
      .catch((err) => logger?.warn('could not look for watched titles to back up', { error: String(err?.message || err) }))
      .finally(() => { running = null; });
    return running;
  }

  /** @param {string} key Plex's key of a film or show */
  async function look(key) {
    const [all, seen, drives, quiet, list] = await Promise.all([libraries(), watchedElsewhere(), places(), idle(), downloads().catch(() => [])]);
    const library = all.find((l) => l.items.some((item) => titleKey(item) === key));
    if (!library) throw new AppError(404, 'That title is not in the Plex library');
    const items = library.items.filter((item) => titleKey(item) === key);
    const id = titleId(items[0]);
    const to = Object.hasOwn(chosen, id) ? chosen[id].to : [];
    const watched = items.filter((item) => isWatched(item, seen));
    const sizeOfItem = (/** @type {any} */ item) => Math.max(0, ...versions(item).map(bytesOf));
    /** Room that other backups and downloads under way will still take there. @param {Place} p */
    const promised = (p) => {
      let sum = 0;
      for (const l of all) for (const item of l.items) if (titleId(item) !== id && Object.hasOwn(chosen, titleId(item)) && chosen[titleId(item)].to.includes(p.id) && !isThere(item, p, l)) sum += sizeOfItem(item);
      if (p.how === 'direct') for (const t of list) if (Number(t?.progress) < 1 && placeOf(String(t.save_path || '')) === p.id) sum += Math.max(0, Number(t.amount_left) || 0);
      return sum;
    };
    return {
      id,
      page: {
        title: String(items[0].grandparentTitle || items[0].title || ''),
        kind: library.kind,
        where: drives.filter((p) => items.some((item) => isThere(item, p, library))).map((p) => p.name).join(', '),
        // One that was removed from the devices is not a choice any more.
        backupDrive: drives.some((p) => p.id === backupDrive) ? backupDrive : '',
        total: items.length,
        watched: watched.length,
        drives: drives.map((p) => {
          const there = items.filter((item) => isThere(item, p, library));
          const missing = items.filter((item) => !there.includes(item));
          const need = missing.reduce((sum, item) => sum + sizeOfItem(item), 0);
          const others = promised(p);
          const problem = !p.online ? 'off' : !missing.length ? 'here' : p.how === 'network' && !p.receives ? 'old' : p.free - others - need < p.keep ? 'room' : '';
          // What is next is on a computer that is off.
          const next = watched.filter((item) => !there.includes(item));
          const away = next.length && next.every((item) => versions(item).every((m) => filesOf(m).some((f) => !drives.find((d) => d.id === placeOf(f))?.online)))
            ? drives.find((d) => d.id === placeOf(filesOf(versions(next[0])[0])[0] || ''))?.name || '' : '';
          return {
            id: p.id, name: p.name, how: p.how, problem, on: to.includes(p.id),
            here: there.length,
            hereBytes: there.reduce((sum, item) => sum + Math.max(0, ...versions(item).filter((m) => isOn(m, p.id)).map(bytesOf)), 0),
            freeBytes: p.online ? p.free : null, needBytes: need, keepBytes: p.keep, promisedBytes: others,
            full: p.online && p.free <= p.keep, busy: Boolean(p.busy), failed: failed.get(`${p.id}|${id}`) || '', sourceOff: away,
            // Every other drive lacks some of it.
            onlyCopy: there.length > 0 && there.some((item) => !drives.some((d) => d.id !== p.id && isThere(item, d, library))),
            copying: current?.to === p.id && current.key === key ? current.title : '',
            waiting: !quiet && watched.some((item) => !there.includes(item)),
            left: watched.filter((item) => !there.includes(item)).length,
          };
        }),
      },
    };
  }

  /** @param {string} key @param {string} to @param {boolean} on */
  async function choose(key, to, on) {
    const { id, page } = await look(key);
    const drive = page.drives.find((d) => d.id === to);
    if (!id || !drive) throw new AppError(404, 'There is no such drive');
    if (on && drive.problem && !drive.on) {
      throw new AppError(409, { off: `${drive.name} is not connected.`, here: `It is all on ${drive.name} already.`, old: `${drive.name} needs the newest Jarvis first.`, room: `${drive.name} does not have enough free space.` }[drive.problem] || 'That drive cannot take it');
    }
    const rest = (chosen[id]?.to || []).filter((x) => x !== to);
    if (on) {
      // Asked for again, so what was deleted there may come back.
      if (!drive.on && drive.how === 'direct') for (const file of Object.keys(made)) if (path.isAbsolute(file) && placeOf(file) === to && await sizeOf(file) === null) delete made[file];
      chosen[id] = { title: page.title, to: [...rest, to] };
    } else if (rest.length) chosen[id] = { title: page.title, to: rest };
    else delete chosen[id];
    save();
    for (const mark of later.keys()) if (mark.startsWith(`${to}|`)) later.delete(mark); // try again now
    failed.delete(`${to}|${id}`);
    if (on) check();
    return (await look(key)).page;
  }

  /** The drive that titles are backed up to unless another is picked. @param {unknown} id */
  async function useDrive(id) {
    if (!(await places()).some((p) => p.id === id)) throw new AppError(404, 'There is no such drive');
    backupDrive = String(id);
    save();
  }

  const router = express.Router();
  /** @param {unknown} key */
  const keyOf = (key) => {
    if (!/^\d{1,12}$/.test(String(key))) throw new AppError(400, 'Missing item key');
    return String(key);
  };
  router.post('/storage/backup-drive', route(async (req, res) => {
    await useDrive(req.body?.to);
    res.json({ success: true });
  }));
  router.get('/storage/:key', route(async (req, res) => { res.json((await look(keyOf(req.params.key))).page); }));
  router.post('/storage/:key', route(async (req, res) => {
    if (typeof req.body?.on !== 'boolean' || typeof req.body?.to !== 'string') throw new AppError(400, 'Say which drive, and whether it should be on');
    res.json(await choose(keyOf(req.params.key), req.body.to, req.body.on));
  }));

  return {
    router, check, choose, useDrive,
    look: async (/** @type {string} */ key) => (await look(key)).page,
    start() {
      if (timer) return;
      timer = setInterval(check, CHECK_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createBackups, OWN, DRIVE };
