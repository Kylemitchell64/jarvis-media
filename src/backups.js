'use strict';

/**
 * Where titles are stored, and backing them up to another drive: a title somebody
 * asked for, and, when that is turned on, whatever was finished in Plex or Jellyfin
 * since. A drive is this computer's own disk, its extra drive (firstDrive.js), or
 * another of the owner's computers (incoming.js).
 *
 * A simple USB drive nearly stops when much is written all over it, so files go
 * one after another, while nobody is watching. Every file is copied under another
 * name, read back and compared, and only then given its place, so the libraries
 * never see half a file.
 *
 * Nothing is taken away, unless the owner turned that on: then what was backed up
 * after watching, from this computer's own disk to its extra drive, leaves the disk
 * once Plex lists the copy as another version of the same title.
 */

const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { TtlCache } = require('./cache');
const { AppError } = require('./errors');
const { sizeOf, copyChecked, writeChecked } = require('./fileCopy');
const { replaceFile, setAside } = require('./replaceFile');
const { route } = require('./security');
const { KEPT } = require('./share');

const CHECK_INTERVAL_MS = 60 * 1000;
const LISTING_TTL_MS = 60 * 1000;
/** How long a file that could not be copied is left alone. */
const RETRY_MS = 60 * 60 * 1000;
/** How often another computer is asked how far a file is. */
const ASK_MS = 3000;
const SUBTITLE = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
/** A drive test writes this much, or for this long on a slow drive. */
const TEST_BYTES = 256 * 1024 ** 2;
const TEST_MS = 60 * 1000;
const TEST_SPARE_BYTES = 1024 ** 3;
const TEST_PIECE = 4 * 1024 ** 2;
const OWN = 'this';
const DRIVE = 'drive';

/**
 * A drive that titles can be on. The folders are there for the ones on this computer.
 * @typedef {{ id: string, name: string, how: 'direct' | 'network', online: boolean, receives: boolean, computer?: string, failing?: boolean, busy?: boolean, free: number, total?: number, keep: number, movies?: string, tv?: string, incomplete?: string }} Place
 */
/** @typedef {{ from: string, to: string, rest: string }} Copy */
/** @typedef {{ kind: 'movie' | 'tv', roots: string[], items: any[] }} Library */
/** All of a title, or without "all" only what was watched. @typedef {{ title: string, to: string[], all?: boolean }} Chosen */
/** @typedef {{ at: string, ok: boolean, writeMBs?: number, readMBs?: number, fromMemory?: boolean, error?: string }} TestResult */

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
 * @param {() => Promise<{ title: string, files: string[] }[]>} [deps.jellyfinFiles] the films and episodes Jellyfin lists, by title
 * @param {() => Promise<Set<string> | null>} deps.watchedElsewhere files watched in Jellyfin; null when it does not say
 * @param {(id: string, file: { kind: string, path: string[], size: number, file: string }) => Promise<{ state: string, error?: string }>} deps.send offer a file to another computer, or ask how far it is
 * @param {(key: string) => Promise<Response>} deps.deleteItem
 * @param {(folder: string, reason: string) => Promise<unknown>} deps.scanFolder
 * @param {string} deps.dataFile
 * @param {(files: string[]) => Promise<unknown>} [deps.onDeleted] videos left this computer's own disk
 * @param {(text: string) => void} [deps.notify] tell the owner
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {typeof copyChecked} [deps.copy]
 * @param {number} [deps.testBytes]
 */
function createBackups({
  places, placeOf, downloads, idle, libraries, jellyfinFiles, watchedElsewhere, send, deleteItem, scanFolder, dataFile, onDeleted, notify, now = Date.now, logger, copy = copyChecked, testBytes = TEST_BYTES,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }),
}) {
  /** The listings behind `spread`: reading them is slow, and a title's page asks each time. @type {TtlCache<any[]>} */
  const listings = new TtlCache({ maxEntries: 2, now });
  /** By Plex's lasting id. @type {Record<string, Chosen>} */
  let chosen = {};
  /** Copies made and compared: where each is, and what it was made from. @type {Record<string, { from: string, size: number }>} */
  let made = {};
  /** The drive somebody chose for backups; empty until then. */
  let backupDrive = '';
  /** Back up what is finished from this moment on; "seen" is what Jellyfin had as watched by then. @type {{ since: number, seen: string[] | null } | null} */
  let auto = null;
  /** Whether what was backed up that way leaves this computer's own disk after that. */
  let freeUp = false;
  /** The last test of each drive. @type {Record<string, TestResult>} */
  let tests = {};
  /** @type {{ id: string, step: 'waiting' | 'writing' | 'reading' } | null} */
  let testing = null;
  /** Drives the owner was told are full. @type {Set<string>} */
  let saidFull = new Set();
  try {
    const kept = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    // The first version knew one drive only, and kept just the name.
    chosen = Object.fromEntries(Object.entries(kept.chosen || {}).map(([id, c]) => [id, typeof c === 'string' ? { title: c, to: [DRIVE] } : /** @type {Chosen} */ (c)]));
    made = kept.made || {};
    backupDrive = String(kept.backupDrive || '');
    saidFull = new Set(kept.saidFull || []);
    auto = kept.auto || null;
    freeUp = kept.freeUp === true;
    tests = kept.tests || {};
  } catch (/** @type {any} */ err) {
    setAside(dataFile, err, now(), logger);
  }
  const save = () => replaceFile(dataFile, JSON.stringify({ chosen, made, backupDrive, saidFull: [...saidFull], auto, freeUp, tests }));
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

  /** Finished since that was turned on. @param {any} item @param {Set<string>} seen */
  function isFinished(item, seen) {
    if (!auto) return false;
    if (Number(item.viewCount) > 0 && !Number(item.viewOffset) && Number(item.lastViewedAt) * 1000 >= auto.since) return true;
    const before = auto.seen;
    return Boolean(before) && versions(item).some((m) => filesOf(m).some((f) => seen.has(f) && !before?.includes(f)));
  }
  /** @param {any} item */
  const chosenFor = (item) => (Object.hasOwn(chosen, titleId(item)) ? chosen[titleId(item)] : null);
  /** Whether it should be on that drive. @param {any} item @param {string} id @param {Set<string>} seen */
  function isWanted(item, id, seen) {
    const c = chosenFor(item);
    return Boolean(c?.to.includes(id) && (c.all || isWatched(item, seen))) || (id === backupDrive && isFinished(item, seen));
  }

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
        if (!name.startsWith(stem) || !SUBTITLE.test(place.how === 'network' ? name : name.replace(KEPT, ''))) continue; // other computers take only what they share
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
      const beside = Object.values(made).map((m) => m.from).filter((f) => SUBTITLE.test(f.replace(KEPT, '')) && files.some((v) => f.startsWith(`${v.slice(0, -path.extname(v).length)}.`)));
      for (const f of beside) await fsp.rm(f, { force: true });
      await onDeleted?.(files);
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
          logger?.warn('a drive has no room for more backups', { drive: place.name });
          notify?.(`${place.name} is full, so backing up "${item.grandparentTitle || item.title}" is on hold. It goes on when there is room, or choose another drive under Storage.`);
        }
        return true;
      }
      if (saidFull.delete(place.id)) save();
      current = { to: place.id, key: titleKey(item), title: String(item.title || '') };
      if (!await (place.how === 'network' ? copyFar(files, place, library.kind) : copyHere(files, place))) return false;
      failed.delete(`${place.id}|${titleId(item)}`);
      logger?.info('backed up a title', { title: item.grandparentTitle || item.title, file: path.basename(files[0].from), drive: place.name });
      if (place.how === 'direct') await scanFolder(path.dirname(files[0].to), `backed up to ${place.name}`);
      return true;
    }
    return true;
  }

  async function round() {
    if (!Object.keys(chosen).length && !auto) return;
    const said = await watchedElsewhere();
    if (auto && !auto.seen && said) {
      auto.seen = [...said];
      save();
    }
    if (!await idle()) return;
    const seen = said || new Set();
    const [all, list, drives] = await Promise.all([libraries(), downloads(), places()]);
    // Finished ones too: qBittorrent still wants their files.
    const busy = list.map((t) => String(t?.content_path || t?.save_path || '')).filter(Boolean);
    for (const library of all) {
      for (const item of library.items) {
        const wanted = drives.map((p) => p.id).filter((id) => isWanted(item, id, seen));
        for (const id of wanted) {
          if (testing) return;
          const place = drives.find((p) => p.id === id);
          const mark = `${id}|${item.ratingKey}`;
          if (!place?.online || place.busy || now() < (later.get(mark) ?? 0)) continue;
          try {
            if (isThere(item, place, library)) {
              if (freeUp && id === DRIVE && backupDrive === DRIVE && !wanted.includes(OWN) && isFinished(item, seen)) await clearOwn(item, library, busy);
            } else if ((place.how === 'direct' || place.receives) && !await backUp(item, library, place, busy)) return;
          } catch (/** @type {any} */ err) {
            // Pulled out or switched off: it goes on when it is back.
            const after = (await places()).find((p) => p.id === id);
            if (!after?.online || after.busy) return;
            later.set(mark, now() + RETRY_MS);
            failed.set(`${id}|${titleId(item)}`, String(err?.message || err).slice(0, 200));
            logger?.warn('could not back up a title; trying again later', { title: item.title, drive: place.name, error: String(err?.message || err) });
          } finally {
            current = null;
          }
        }
      }
    }
  }

  function check() {
    if (testing) return running || Promise.resolve();
    running ??= round()
      .catch((err) => logger?.warn('could not look for titles to back up', { error: String(err?.message || err) }))
      .finally(() => { running = null; });
    return running;
  }

  const sizeOfItem = (/** @type {any} */ item) => Math.max(0, ...versions(item).map(bytesOf));
  /** Everything the page asks about. */
  async function readAll() {
    const [all, seen, drives, quiet, list] = await Promise.all([libraries(), watchedElsewhere().catch(() => null), places(), idle(), downloads().catch(() => [])]);
    return { all, seen: seen || /** @type {Set<string>} */ (new Set()), drives, quiet, list };
  }
  /** What is still to be copied to a drive. @param {Place} p @param {Awaited<ReturnType<typeof readAll>>} got @param {string} [except] a title */
  const leftFor = (p, got, except) => got.all.flatMap((l) => l.items.filter((item) => titleId(item) !== except && isWanted(item, p.id, got.seen) && !isThere(item, p, l)));
  /** Room that other backups and downloads under way will still take there. @param {Place} p @param {Awaited<ReturnType<typeof readAll>>} got @param {string} [except] a title */
  function promisedOn(p, got, except) {
    let sum = leftFor(p, got, except).reduce((n, item) => n + sizeOfItem(item), 0);
    if (p.how === 'direct') for (const t of got.list) if (Number(t?.progress) < 1 && placeOf(String(t.save_path || '')) === p.id) sum += Math.max(0, Number(t.amount_left) || 0);
    return sum;
  }

  /** @param {string} key Plex's key of a film or show */
  async function look(key) {
    const got = await readAll();
    const { all, seen, drives, quiet } = got;
    const library = all.find((l) => l.items.some((item) => titleKey(item) === key));
    if (!library) throw new AppError(404, 'That title is not in the Plex library');
    const items = library.items.filter((item) => titleKey(item) === key);
    const id = titleId(items[0]);
    const to = Object.hasOwn(chosen, id) ? chosen[id].to : [];
    const watched = items.filter((item) => isWatched(item, seen));
    const promised = (/** @type {Place} */ p) => promisedOn(p, got, id);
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
        auto: Boolean(auto),
        all: Boolean(chosenFor(items[0])?.all),
        drives: drives.map((p) => {
          const there = items.filter((item) => isThere(item, p, library));
          const missing = items.filter((item) => !there.includes(item));
          const need = missing.reduce((sum, item) => sum + sizeOfItem(item), 0);
          const others = promised(p);
          const problem = !p.online ? 'off' : !missing.length ? 'here' : p.how === 'network' && !p.receives ? 'old' : p.free - others - need < p.keep ? 'room' : '';
          // What is next is on a computer that is off.
          const next = missing.filter((item) => isWanted(item, p.id, seen));
          const away = next.length && next.every((item) => versions(item).every((m) => filesOf(m).some((f) => !drives.find((d) => d.id === placeOf(f))?.online)))
            ? drives.find((d) => d.id === placeOf(filesOf(versions(next[0])[0])[0] || ''))?.name || '' : '';
          return {
            id: p.id, name: p.name, how: p.how, failing: Boolean(p.failing), problem, on: to.includes(p.id),
            here: there.length,
            hereBytes: there.reduce((sum, item) => sum + Math.max(0, ...versions(item).filter((m) => isOn(m, p.id)).map(bytesOf)), 0),
            freeBytes: p.online ? p.free : null, totalBytes: p.total || null, needBytes: need, keepBytes: p.keep, promisedBytes: others,
            full: p.online && p.free <= p.keep, busy: Boolean(p.busy), failed: failed.get(`${p.id}|${id}`) || '', sourceOff: away,
            // Every other drive lacks some of it.
            onlyCopy: there.length > 0 && there.some((item) => !drives.some((d) => d.id !== p.id && isThere(item, d, library))),
            copying: current?.to === p.id && current.key === key ? current.title : '',
            waiting: !quiet && next.length > 0,
            left: next.length,
          };
        }),
      },
    };
  }

  /**
   * Where the library's titles are, for the page: each computer and then each of
   * its drives, and for every title how many of its films or episodes are on
   * each. Counted as on the Storage page. No path is in the answer.
   * @param {'plex' | 'jellyfin'} source whose library keys the titles are
   * @param {{ fresh?: boolean }} [options] fresh: read the listing again
   */
  async function spread(source, { fresh = false } = {}) {
    const listed = (/** @type {() => Promise<any[]>} */ read) => listings.wrap(source, { ttlMs: LISTING_TTL_MS, refresh: fresh }, read);
    const drives = await places();
    /** @type {Map<string, Place[]>} */
    const computers = new Map();
    for (const p of drives) computers.set(p.computer || p.name, [...(computers.get(p.computer || p.name) || []), p]);
    // "part": one drive of a computer listed just before it.
    const choices = [...computers].flatMap(([label, its]) => [
      { value: its.map((p) => p.id).join('+'), label, part: false, off: its.every((p) => !p.online), ids: its.map((p) => p.id) },
      ...(its.length > 1 ? its.map((p) => ({ value: p.id, label: p.name, part: true, off: !p.online, ids: [p.id] })) : []),
    ]);
    const leaves = !choices.length ? [] : source === 'jellyfin'
      ? (await listed(async () => (await jellyfinFiles?.()) || [])).map(({ title, files }) => ({ title, on: files.map(placeOf) }))
      : (await listed(libraries)).flatMap((/** @type {Library} */ library) => library.items.map((item) => ({ title: titleKey(item), on: drives.filter((p) => isThere(item, p, library)).map((p) => p.id) })));
    /** @type {Record<string, Record<string, number>>} */
    const titles = {};
    for (const { title, on } of leaves) {
      for (const choice of choices) {
        if (!choice.ids.some((id) => on.includes(id))) continue;
        const counts = (titles[title] ??= {});
        counts[choice.value] = (counts[choice.value] || 0) + 1;
      }
    }
    return { choices: choices.map(({ ids: _ids, ...choice }) => choice), titles };
  }

  /** @param {string} key @param {string} to @param {boolean} on */
  async function choose(key, to, on) {
    const { id, page } = await look(key);
    const drive = page.drives.find((d) => d.id === to);
    if (!id || !drive) throw new AppError(404, 'There is no such drive');
    if (on && drive.problem && !(drive.on && page.all)) {
      throw new AppError(409, { off: `${drive.name} is not connected.`, here: `It is all on ${drive.name} already.`, old: `${drive.name} needs the newest Jarvis first.`, room: `${drive.name} does not have enough free space.` }[drive.problem] || 'That drive cannot take it');
    }
    const rest = (chosen[id]?.to || []).filter((x) => x !== to);
    if (on) {
      // Asked for again, so what was deleted there may come back.
      if (!drive.on && drive.how === 'direct') for (const file of Object.keys(made)) if (path.isAbsolute(file) && placeOf(file) === to && await sizeOf(file) === null) delete made[file];
      chosen[id] = { title: page.title, to: [...rest, to], all: true };
    } else if (rest.length) chosen[id] = { ...chosen[id], to: rest };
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
    check();
  }

  /** For the Settings: every drive, and what backing up does. */
  async function overview() {
    // Without Plex the drives can still be looked at.
    const got = await readAll().catch(async () => ({ all: [], seen: new Set(), drives: await places(), quiet: false, list: [] }));
    const main = got.drives.find((p) => p.id === backupDrive);
    /** @type {any[]} */
    const left = got.drives.flatMap((p) => leftFor(p, got));
    return {
      backupDrive: main ? backupDrive : '',
      auto: Boolean(auto && main),
      freeUp,
      canFreeUp: got.drives.some((p) => p.id === DRIVE),
      left: left.length,
      leftBytes: left.reduce((sum, item) => sum + sizeOfItem(item), 0),
      waiting: !got.quiet,
      copying: current?.title || '',
      drives: got.drives.map((p) => {
        const others = promisedOn(p, got);
        return {
          id: p.id, name: p.name, how: p.how, failing: Boolean(p.failing), busy: Boolean(p.busy),
          problem: !p.online ? 'off' : p.how === 'network' && !p.receives ? 'old' : p.free - others <= p.keep ? 'room' : '',
          freeBytes: p.online ? p.free : null, totalBytes: p.total || null, keepBytes: p.keep, promisedBytes: others, full: p.online && p.free <= p.keep,
          test: tests[p.id] || null, testing: testing?.id === p.id ? testing.step : '',
        };
      }),
    };
  }

  /** @param {{ auto?: unknown, freeUp?: unknown }} options */
  async function setOptions(options) {
    for (const v of [options.auto, options.freeUp]) if (v !== undefined && typeof v !== 'boolean') throw new AppError(400, 'Say whether it should be on');
    if (options.auto && !(await places()).some((p) => p.id === backupDrive)) throw new AppError(409, 'Choose a backup drive first.');
    if (options.auto === false) auto = null;
    else if (options.auto) auto ??= { since: now(), seen: null };
    if (typeof options.freeUp === 'boolean') freeUp = options.freeUp;
    if (!auto) freeUp = false; // so that it does not come back by itself later
    save();
    check();
  }

  /** Write to a drive, read it back and compare. Answers at once; the result comes with overview(). @param {unknown} id */
  async function testDrive(id) {
    const place = (await places()).find((p) => p.id === id);
    if (!place) throw new AppError(404, 'There is no such drive');
    if (place.how !== 'direct') throw new AppError(400, 'Test that drive in Jarvis on its own computer.');
    if (!place.online) throw new AppError(409, `${place.name} is not connected.`);
    if (place.free < testBytes + TEST_SPARE_BYTES) throw new AppError(409, `${place.name} has no room for a test.`);
    if (!await idle()) throw new AppError(409, 'Somebody is watching. A test would slow that down, so try again later.');
    if (testing) throw new AppError(409, 'A drive is being tested already.');
    testing = { id: place.id, step: 'waiting' };
    return { done: runTest(place) };
  }

  /** @param {Place} place */
  async function runTest(place) {
    const file = path.join(String(place.incomplete), 'drive-test.part');
    /** @type {TestResult} */
    let result;
    try {
      await running; // the file being copied, then no more until this is done
      testing = { id: place.id, step: 'writing' };
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const piece = crypto.randomBytes(TEST_PIECE);
      const began = performance.now();
      let written = began;
      let fromMemory = false;
      const size = await writeChecked(file, async (write) => {
        for (let n = 0; n * TEST_PIECE < testBytes && performance.now() - began < TEST_MS; n++) {
          piece.writeUInt32LE(n); // no two pieces are the same
          await write(piece);
        }
      }, (fromDrive) => {
        fromMemory = !fromDrive;
        written = performance.now();
        testing = { id: place.id, step: 'reading' };
      });
      const speed = (/** @type {number} */ ms) => Math.round(size / 1e5 / Math.max(ms / 1000, 0.001)) / 10;
      result = { at: new Date(now()).toISOString(), ok: true, writeMBs: speed(written - began), ...(fromMemory ? { fromMemory } : { readMBs: speed(performance.now() - written) }) };
    } catch (/** @type {any} */ err) {
      result = { at: new Date(now()).toISOString(), ok: false, error: String(err?.message || err).slice(0, 200) };
    }
    await fsp.rm(file, { force: true }).catch(() => undefined);
    await fsp.rmdir(path.dirname(file)).catch(() => undefined); // only when empty
    tests[place.id] = result;
    testing = null;
    logger?.[result.ok ? 'info' : 'warn']('tested a drive', { drive: place.name, ...result });
    save();
    check();
  }

  const router = express.Router();
  /** @param {unknown} key */
  const keyOf = (key) => {
    if (!/^\d{1,12}$/.test(String(key))) throw new AppError(400, 'Missing item key');
    return String(key);
  };
  router.get('/storage', route(async (_req, res) => { res.json(await overview()); }));
  router.post('/storage/options', route(async (req, res) => {
    await setOptions(req.body || {});
    res.json(await overview());
  }));
  router.post('/storage/test', route(async (req, res) => {
    await testDrive(req.body?.id);
    res.json(await overview());
  }));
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
    router, check, choose, useDrive, overview, setOptions, testDrive, spread, forgetListings: () => listings.clear(),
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
