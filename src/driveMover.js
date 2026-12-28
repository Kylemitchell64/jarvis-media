'use strict';

/**
 * "Back up after watching": films and episodes of the titles somebody chose go to
 * the extra drive (firstDrive.js) once they were watched in Plex or Jellyfin.
 *
 * A simple USB drive nearly stops when a download writes its pieces all over it,
 * and after a lot of writing at once. So downloads are made on this computer's
 * own disk, and what was watched is copied one file after another while nobody
 * is watching. Every file is copied under another name, read back and compared,
 * and only then given its place, so the libraries never see half a file.
 *
 * What was on this computer's own disk leaves it, once Plex lists the copy as
 * another version of the same title. What another computer has stays there too.
 */

const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const express = require('express');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { AppError } = require('./errors');
const { replaceFile, setAside } = require('./replaceFile');
const { route } = require('./security');

const CHECK_INTERVAL_MS = 60 * 1000;
const GB = 1024 ** 3;
const PIECE = 4 * 1024 ** 2;
/** So much is written before waiting for the drive, so that it is never far behind. */
const SYNC_EVERY = 8;
/** How long a file that could not be copied is left alone. */
const RETRY_MS = 60 * 60 * 1000;
const PART = 'moving-';
const SUBTITLE = /\.(srt|ass|ssa|sub|idx|vtt)$/i;

/** @typedef {{ from: string, to: string }} Copy */
/** @typedef {{ kind: 'movie' | 'tv', roots: string[], items: any[] }} Library */

/** @param {string} file @returns {Promise<number | null>} its size, null when it is not there */
const sizeOf = (file) => fsp.stat(file).then((s) => s.size, (err) => {
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
  throw err;
});

/** Let go of what memory holds of a file, so reading it asks the drive. @param {string} file @returns {Promise<void>} */
const forgetCached = (file) => new Promise((resolve) => {
  if (process.platform !== 'linux') return resolve();
  execFile('dd', [`if=${file}`, 'iflag=nocache', 'count=0', 'status=none'], { timeout: 30000 }, () => resolve());
});

/** Read a file in order. @param {string} file @param {(piece: Buffer) => Promise<unknown> | void} [each] @returns {Promise<string>} its checksum */
async function readThrough(file, each) {
  const hash = crypto.createHash('sha256');
  const input = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(PIECE);
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, PIECE, null);
      if (!bytesRead) return hash.digest('hex');
      const piece = buffer.subarray(0, bytesRead);
      hash.update(piece);
      await each?.(piece);
    }
  } finally {
    await input.close();
  }
}

/** @param {string} from @param {string} to @returns {Promise<string>} the checksum of what was read */
async function copyInOrder(from, to) {
  const output = await fsp.open(to, 'w');
  try {
    let pieces = 0;
    const sum = await readThrough(from, async (piece) => {
      for (let at = 0; at < piece.length;) at += (await output.write(piece, at, piece.length - at)).bytesWritten;
      if (++pieces % SYNC_EVERY === 0) await output.datasync();
    });
    await output.sync();
    return sum;
  } finally {
    await output.close();
  }
}

/** @param {any} media @returns {string[]} */
const filesOf = (media) => (media?.Part || []).map((/** @type {any} */ p) => String(p.file || '')).filter(Boolean);
/** @param {string} file @param {string} folder */
const isIn = (file, folder) => Boolean(folder) && file.startsWith(folder.replace(/[\\/]+$/, '') + path.sep);
/** The film, or the show of an episode: stays the same when Plex lists it anew. @param {any} item */
const titleId = (item) => String(item.grandparentGuid || item.guid || '');
/** @param {any} item */
const titleKey = (item) => String(item.grandparentRatingKey || item.ratingKey || '');

/**
 * @param {object} deps
 * @param {Pick<ReturnType<typeof import('./firstDrive').createFirstDrive>, 'enabled' | 'look' | 'holds' | 'movies' | 'tv' | 'incomplete' | 'keepFreeGB'>} deps.drive
 * @param {() => Promise<any[]>} deps.downloads what qBittorrent has
 * @param {() => Promise<boolean>} deps.idle whether nobody is watching anything
 * @param {() => Promise<Library[]>} deps.libraries the films and episodes Plex lists
 * @param {() => Promise<Set<string>>} deps.watchedElsewhere files watched in Jellyfin
 * @param {(file: string) => boolean} deps.isElsewhere whether a file is on another computer
 * @param {(key: string) => Promise<Response>} deps.deleteItem
 * @param {(folder: string, reason: string) => Promise<unknown>} deps.scanFolder
 * @param {string} deps.dataFile
 * @param {() => number} [deps.now]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {typeof copyInOrder} [deps.copy]
 */
function createDriveMover({ drive, downloads, idle, libraries, watchedElsewhere, isElsewhere, deleteItem, scanFolder, dataFile, now = Date.now, logger, copy = copyInOrder }) {
  /** Chosen titles: Plex's lasting id, and the name. @type {Record<string, string>} */
  let chosen = {};
  /** Copies made and compared: the file on the drive, and what it was made from. @type {Record<string, { from: string, size: number }>} */
  let made = {};
  try {
    const kept = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    chosen = kept.chosen || {};
    made = kept.made || {};
  } catch (/** @type {any} */ err) {
    setAside(dataFile, err, now(), logger);
  }
  const save = () => replaceFile(dataFile, JSON.stringify({ chosen, made }));
  /** When a file that failed is tried again. @type {Map<string, number>} */
  const later = new Map();
  /** What is being copied now. */
  let current = '';
  let saidFull = false;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let running = null;

  /** @param {any} media */
  const onDrive = (media) => filesOf(media).length > 0 && filesOf(media).every((f) => drive.holds(f));
  /** @param {any} item @returns {any[]} its versions whose files are not known to be gone */
  const versions = (item) => (item.deletedAt ? [] : (item.Media || []).filter((/** @type {any} */ m) => !m.deletedAt && filesOf(m).length));

  /** Copy them all under other names, compare, and only then give them their places. @param {Copy[]} files @returns {Promise<boolean>} */
  async function copyAll(files) {
    const parts = files.map((_, i) => path.join(drive.incomplete, `${PART}${i}`));
    try {
      await fsp.mkdir(drive.incomplete, { recursive: true });
      /** @type {string[]} */
      const sums = [];
      for (const [i, f] of files.entries()) {
        if (!await idle()) return false;
        sums.push(await copy(f.from, parts[i]));
      }
      for (const [i, part] of parts.entries()) {
        await forgetCached(part);
        if (await readThrough(part) !== sums[i]) throw new Error('the drive gave back something else than was written');
      }
      for (const [i, f] of files.entries()) {
        const size = Number(await sizeOf(parts[i]));
        await fsp.mkdir(path.dirname(f.to), { recursive: true });
        await fsp.rename(parts[i], f.to);
        made[f.to] = { from: f.from, size };
        save();
      }
      return true;
    } finally {
      for (const part of parts) await fsp.rm(part, { force: true }).catch(() => undefined);
    }
  }

  /** One version of a film or episode, with its subtitles, and where each file goes. @param {any} media @param {Library} library @returns {Promise<Copy[] | null>} null when it cannot be copied now */
  async function plan(media, library) {
    /** @type {Copy[]} */
    const out = [];
    for (const file of filesOf(media)) {
      const root = library.roots.find((r) => isIn(file, r));
      if (!root) return null;
      const base = library.kind === 'tv' ? drive.tv : drive.movies;
      const to = path.join(base, path.relative(root, file));
      // One that Jarvis made and is gone again was deleted by somebody.
      if (!isIn(to, base) || made[to] || await sizeOf(to) !== null || await sizeOf(file).catch(() => null) === null) return null;
      out.push({ from: file, to });
      const stem = `${path.basename(file, path.extname(file))}.`;
      for (const name of await fsp.readdir(path.dirname(file)).catch(() => /** @type {string[]} */ ([]))) {
        const beside = path.join(path.dirname(to), name);
        if (name.startsWith(stem) && SUBTITLE.test(name) && await sizeOf(beside) === null) out.push({ from: path.join(path.dirname(file), name), to: beside });
      }
    }
    return out;
  }

  /** Folders that are empty now, up to the library's own. @param {string} file @param {string} root */
  async function clearFolders(file, root) {
    for (let dir = path.dirname(file); isIn(dir, root); dir = path.dirname(dir)) {
      if (!await fsp.rmdir(dir).then(() => true, () => false)) return;
    }
  }

  /** Take the version on this computer's own disk away, when Jarvis's copy of it is on the drive. @param {any} item @param {Library} library @param {string[]} busy */
  async function clearOwn(item, library, busy) {
    const all = versions(item);
    const copies = all.filter(onDrive).flatMap(filesOf);
    for (const media of all) {
      const files = filesOf(media);
      if (onDrive(media) || files.some((f) => isElsewhere(f) || busy.some((b) => f === b || isIn(f, b)))) continue;
      const pairs = files.map((from) => ({ from, to: copies.find((c) => made[c]?.from === from) || '' }));
      let same = true;
      for (const { from, to } of pairs) same &&= Boolean(to) && await sizeOf(to) === made[to].size && await sizeOf(from) === made[to].size;
      if (!same || !/^\d+$/.test(String(item.ratingKey)) || !/^\d+$/.test(String(media.id)) || !await idle()) continue;
      const res = await deleteItem(`${item.ratingKey}/media/${media.id}`);
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`Plex answered HTTP ${res.status}`);
      const beside = Object.values(made).map((m) => m.from).filter((f) => SUBTITLE.test(f) && files.some((v) => f.startsWith(v.slice(0, -path.extname(v).length) + '.')));
      for (const f of beside) await fsp.rm(f, { force: true });
      for (const f of files) {
        const root = library.roots.find((r) => isIn(f, r));
        if (root) await clearFolders(f, root);
      }
      logger?.info('a watched title is on the extra drive now, and off this computer\'s own disk', { files });
    }
  }

  async function round() {
    if (!drive.enabled || !Object.keys(chosen).length) return;
    if (!await drive.look() || !await idle()) return;
    const [all, watched, list] = await Promise.all([libraries(), watchedElsewhere(), downloads()]);
    // Finished ones too: qBittorrent still wants their files.
    const busy = list.map((t) => String(t?.content_path || t?.save_path || '')).filter(Boolean);
    for (const library of all) {
      for (const item of library.items) {
        if (!Object.hasOwn(chosen, titleId(item)) || now() < (later.get(String(item.ratingKey)) ?? 0)) continue;
        const have = versions(item);
        try {
          if (have.some(onDrive)) {
            await clearOwn(item, library, busy);
            continue;
          }
          if (!Number(item.viewCount) && !have.some((m) => filesOf(m).some((f) => watched.has(f)))) continue;
          // The one here first: it need not come over the network.
          const sources = have.filter((m) => !filesOf(m).some((f) => busy.some((b) => f === b || isIn(f, b))))
            .sort((a, b) => Number(filesOf(a).some(isElsewhere)) - Number(filesOf(b).some(isElsewhere)));
          for (const media of sources) {
            const files = await plan(media, library);
            if (!files) continue;
            let need = 0;
            for (const f of files) need += Number(await sizeOf(f.from)) || 0;
            const space = await drive.look();
            if (!space) return;
            if (space.free - need < drive.keepFreeGB * GB) {
              if (!saidFull) logger?.warn('the extra drive has no room for more watched titles');
              saidFull = true;
              break;
            }
            saidFull = false;
            current = String(item.title || '');
            if (!await copyAll(files)) return;
            logger?.info('backed up a watched title to the extra drive', { title: item.grandparentTitle || item.title, file: path.basename(files[0].to) });
            await scanFolder(path.dirname(files[0].to), 'backed up to the extra drive');
            break;
          }
        } catch (/** @type {any} */ err) {
          // Pulled out: it goes on when the drive is back.
          if (!await drive.look()) return;
          later.set(String(item.ratingKey), now() + RETRY_MS);
          logger?.warn('could not back up a watched title; trying again later', { title: item.title, error: String(err?.message || err) });
        } finally {
          current = '';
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

  /** What the page says below the button. @param {{ on: boolean, total: number, copied: number, watched: number, copying: string, connected: boolean }} b */
  function noteOf(b) {
    const has = b.total > 1 ? `${b.copied} of ${b.total} on the external drive` : b.copied ? 'On the external drive' : '';
    if (!b.on) return b.copied ? has : '';
    let next = '';
    if (!b.connected) next = 'waiting for the drive';
    else if (b.copying) next = `copying "${b.copying}"`;
    else if (b.watched > b.copied) next = 'copied while nobody is watching';
    else if (b.copied < b.total) next = b.total > 1 ? 'the rest follows once watched' : 'copied once watched';
    return [has, next].filter(Boolean).join(' \u00b7 ');
  }

  /** @param {string} key Plex's key of a film or show */
  async function status(key) {
    if (!drive.enabled) return { enabled: false };
    const items = (await libraries()).flatMap((l) => l.items).filter((item) => titleKey(item) === key);
    if (!items.length) throw new AppError(404, 'That title is not in the Plex library');
    const id = titleId(items[0]);
    const seen = await watchedElsewhere();
    const found = {
      enabled: true,
      id,
      title: String(items[0].grandparentTitle || items[0].title || ''),
      on: Object.hasOwn(chosen, id),
      total: items.length,
      copied: items.filter((item) => versions(item).some(onDrive)).length,
      watched: items.filter((item) => Number(item.viewCount) > 0 || versions(item).some((m) => filesOf(m).some((f) => seen.has(f)))).length,
      copying: items.some((item) => current && item.title === current) ? current : '',
      connected: Boolean(await drive.look()),
    };
    return { ...found, note: noteOf(found) };
  }

  /** @param {string} key @param {boolean} on */
  async function choose(key, on) {
    const was = await status(key);
    if (!('id' in was) || !was.id) throw new AppError(409, 'This computer has no extra drive');
    if (on) {
      chosen[was.id] = was.title;
      // Asked for again, so what was deleted there may come back.
      if (!was.on && await drive.look()) for (const to of Object.keys(made)) if (await sizeOf(to) === null) delete made[to];
    } else delete chosen[was.id];
    save();
    if (on) check();
    return { ...was, id: undefined, on, note: noteOf({ ...was, on }) };
  }

  const router = express.Router();
  /** @param {unknown} key */
  const keyOf = (key) => {
    if (!/^\d{1,12}$/.test(String(key))) throw new AppError(400, 'Missing item key');
    return String(key);
  };
  router.get('/drive/backup/:key', route(async (req, res) => { res.json({ ...await status(keyOf(req.params.key)), id: undefined }); }));
  router.post('/drive/backup/:key', route(async (req, res) => {
    if (typeof req.body?.on !== 'boolean') throw new AppError(400, 'Say whether it should be on');
    res.json(await choose(keyOf(req.params.key), req.body.on));
  }));

  return {
    router, check, status, choose,
    start() {
      if (!drive.enabled || timer) return;
      timer = setInterval(check, CHECK_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createDriveMover, copyInOrder };
