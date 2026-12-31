'use strict';

/**
 * Captions without descriptions of sounds and actions, for the films and shows
 * in the library (captionText.js says what goes). Off until the owner turns it on.
 *
 * A caption file beside a video is cleaned in place; the file as it was stays next
 * to it under a name no player reads. Captions inside a video are taken out into a
 * file beside it when they hold descriptions. The video itself is never written.
 *
 * Taking captions out reads the whole video, so there is one at a time, slowly,
 * at the lowest priority, and only while nobody watches. When somebody starts, it
 * stops at once and that video begins again later. What was done is remembered in
 * data/captions.json, keyed by file, so nothing is read twice.
 */

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { fileId, runFfmpeg } = require('./adbreaks');
const { cleanCaptions, RULES_VERSION } = require('./captionText');
const { saveFile, setAside } = require('./replaceFile');
const { MOUNTS, KEPT } = require('./share');

const CHECK_INTERVAL_MS = 60 * 1000;
/** How often the whole library is looked over. Files that were done cost one look at their size. */
const PASS_MS = 60 * 60 * 1000;
/** Plex needs a moment to add a new download, longer for a season. */
const AFTER_SCAN_MS = [90 * 1000, 10 * 60 * 1000];
/** Whether somebody watches is asked this often, also while a video is read. */
const LOOK_MS = 2000;
/** No answer by then counts as somebody watching. */
const LOOK_TIMEOUT_MS = 5000;
/** A file that failed (damaged, or its folder is read-only) is tried again after this long. */
const RETRY_MS = 24 * 60 * 60 * 1000;
const SAVE_MS = 10 * 1000;
const PROBE_TIMEOUT_MS = 60 * 1000;
/** A video is read at most this many times faster than it plays, so the drive has time for others. */
const READ_SPEED = 40;
/** Captions are far smaller than this. */
const MAX_BYTES = 5 * 1024 * 1024;
/** After a delete, the video may take a moment to go. */
const GONE_TRIES = 5;
const GONE_WAIT_MS = 1000;

const CAPTIONS = /\.(srt|vtt|ass|ssa)$/i;
const VIDEO = /\.(mkv|mp4|m4v|avi|mov|wmv|mpg|mpeg|ts|m2ts|webm)$/i;
const FLAGS = new Set(['sdh', 'cc', 'hi', 'forced', 'default']);
const ENGLISH = /^(en|eng|english|en[-_][a-z]{2})$/i;
/** How each kind of text captions is written to a file. Copied where that keeps the styling. */
const TEXT_CODECS = /** @type {Record<string, { ext: 'srt' | 'ass', codec: string }>} */ ({
  subrip: { ext: 'srt', codec: 'copy' }, srt: { ext: 'srt', codec: 'copy' },
  ass: { ext: 'ass', codec: 'copy' }, ssa: { ext: 'ass', codec: 'copy' },
  mov_text: { ext: 'srt', codec: 'srt' }, webvtt: { ext: 'srt', codec: 'srt' }, text: { ext: 'srt', codec: 'srt' },
});
const PICTURE_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

/**
 * What came of a file. "cleaned": a caption file. "made": a caption file was made for a video.
 * "nothing": no descriptions. "restored": the owner put the original back. "picture": pictures of text.
 * "unknown": no language is stated, and it is not clear that it is English.
 * @typedef {'cleaned' | 'made' | 'nothing' | 'restored' | 'picture' | 'unknown' | 'no english' | 'failed'} Result
 * @typedef {{
 *   size: number, modified: number, rules: number, at: number, result: Result,
 *   ours?: boolean, original?: string, made?: string
 * }} Entry ours: Jarvis wrote this file as it is. original: checksum before cleaning. made: name of the caption file made for this video
 * @typedef {{ index: number, codec: string, english: boolean, language: string, forced: boolean, sdh: boolean }} Track
 * @typedef {{ roots: string[], items: any[] }} Library
 */

/** @param {unknown} err */
const reason = (err) => String(/** @type {any} */ (err)?.message || err).slice(0, 200);
/** @param {string} file */
const statOf = (file) => fsp.stat(file).then((s) => (s.isFile() ? s : null), () => null);
/** For comparing paths, which Windows writes in several ways. @param {string} p */
const same = (p) => (process.platform === 'win32' ? path.normalize(p).toLowerCase() : p).replace(/[\\/]+$/, '');
/** @param {string} name */
const stemOf = (name) => name.slice(0, name.length - path.extname(name).length);
/** @param {Buffer} bytes */
const checksum = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * The language in a caption file's name, after the video's: "Film.en.sdh.srt".
 * @param {string} name @param {string} stem the video's name without its ending
 * @returns {{ language: 'english' | 'none' | 'other', forced: boolean }}
 */
function labelOf(name, stem) {
  const parts = stemOf(name).slice(stem.length + 1).split('.').filter(Boolean).map((p) => p.toLowerCase());
  const forced = parts.includes('forced');
  while (parts.length && FLAGS.has(parts[parts.length - 1])) {
    // On its own "hi" is Hindi; after a language it means hearing impaired.
    if (parts.length === 1 && parts[0] === 'hi') break;
    parts.pop();
  }
  return { language: !parts.length ? 'none' : parts.length === 1 && ENGLISH.test(parts[0]) ? 'english' : 'other', forced };
}

/** The captions inside a video. @param {string} exe ffmpeg @param {string} file @returns {Promise<Track[]>} */
function readTracks(exe, file) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags=language,title:stream_disposition=forced,hearing_impaired,comment', '-of', 'json', file];
    const child = execFile(exe.replace(/ffmpeg(?=(\.exe)?$)/, 'ffprobe'), args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (err, out) => {
      if (err) return reject(new Error('ffprobe could not read this file'));
      try {
        resolve((JSON.parse(String(out)).streams || []).map((/** @type {any} */ s) => {
          const title = String(s.tags?.title || '');
          const language = String(s.tags?.language || 'und');
          return {
            index: Number(s.index), codec: String(s.codec_name || ''), language,
            english: ENGLISH.test(language) || (language === 'und' && /(?<!non[- ]?)\benglish\b/i.test(title)),
            forced: Boolean(s.disposition?.forced || s.disposition?.comment) || /forced|commentary|signs|songs/i.test(title),
            sdh: Boolean(s.disposition?.hearing_impaired) || /sdh|\bcc\b|hearing/i.test(title),
          };
        }));
      } catch (e) { reject(e); }
    });
    if (child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* it is short */ }
  });
}

/**
 * Take tracks out in one reading. Nothing is decoded but text.
 * @param {string} file @param {{ track: Track, to: string }[]} wanted
 */
const extractArgs = (file, wanted) => [
  '-nostdin', '-hide_banner', '-nostats', '-v', 'error', '-y', '-readrate', String(READ_SPEED), '-i', file,
  ...wanted.flatMap(({ track, to }) => ['-map', `0:${track.index}`, '-c:s', TEXT_CODECS[track.codec].codec, '-f', TEXT_CODECS[track.codec].ext, to]),
];

/**
 * @param {object} deps
 * @param {() => boolean} deps.enabled the owner's switch
 * @param {() => Promise<boolean>} deps.idle whether nobody is watching anything; not known counts as watching
 * @param {() => Promise<Library[]>} deps.libraries the films and episodes Plex lists
 * @param {() => Promise<string[]>} deps.roots the folders of those libraries
 * @param {() => Promise<any[]>} deps.downloads what qBittorrent has
 * @param {(folder: string, reason: string) => Promise<unknown>} deps.scanFolder
 * @param {string | null} deps.ffmpeg
 * @param {string} deps.dataFile
 * @param {string} deps.workDir where captions go while they are read
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {number} [deps.lookMs]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {typeof runFfmpeg} [deps.run]
 * @param {typeof readTracks} [deps.tracksOf]
 */
function createCaptions({
  enabled, idle, libraries, roots, downloads, scanFolder, ffmpeg, dataFile, workDir, now = Date.now, lookMs = LOOK_MS, logger, run = runFfmpeg, tracksOf = readTracks,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }),
}) {
  /** @type {Map<string, Entry>} */
  let entries = new Map();
  /** @type {Promise<void> | undefined} */
  let reading;
  const load = () => (reading ??= (async () => {
    try {
      entries = new Map(Object.entries(JSON.parse(await fsp.readFile(dataFile, 'utf8')).items || {}));
    } catch (err) {
      setAside(dataFile, err, now(), logger);
    }
  })());
  let savedAt = -Infinity;
  let unsaved = false;
  async function save() {
    savedAt = now();
    unsaved = false;
    await saveFile(dataFile, JSON.stringify({ items: Object.fromEntries(entries) }));
  }

  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let running = null;
  let nextPass = 0;
  /** Moments to look again, after something new came in. @type {number[]} */
  let wakes = [];
  let waiting = false;
  let working = false;
  let quietAt = -Infinity;

  /** Whether to go on now. */
  async function quiet() {
    /** @type {NodeJS.Timeout | undefined} */
    let late;
    const answer = enabled() && await Promise.race([
      idle().catch(() => false),
      new Promise((resolve) => { late = setTimeout(() => resolve(false), LOOK_TIMEOUT_MS); }),
    ]);
    clearTimeout(late);
    waiting = !answer && enabled();
    quietAt = answer ? now() : -Infinity;
    return Boolean(answer) && enabled();
  }

  /** @param {string} file @param {import('node:fs').Stats} stat */
  function known(file, stat) {
    const e = entries.get(fileId(file));
    if (!e || e.size !== stat.size || e.modified !== stat.mtimeMs || e.rules !== RULES_VERSION) return null;
    return e.result === 'failed' && now() - e.at > RETRY_MS ? null : e;
  }
  /** Jarvis wrote it, and nobody changed it since. @param {string} file */
  async function isOurs(file) {
    const e = entries.get(fileId(file));
    const stat = e?.ours ? await statOf(file) : null;
    return Boolean(stat && e && e.size === stat.size && e.modified === stat.mtimeMs);
  }
  /** @param {string} file @param {import('node:fs').Stats} stat @param {Result} result @param {Partial<Entry>} [more] */
  async function remember(file, stat, result, more = {}) {
    entries.set(fileId(file), { size: stat.size, modified: stat.mtimeMs, rules: RULES_VERSION, at: now(), result, ...more });
    unsaved = true;
    if (more.ours || more.made || now() - savedAt > SAVE_MS) await save();
  }
  /** @param {string} file @param {Buffer} bytes */
  async function write(file, bytes) {
    await saveFile(file, bytes);
    return fsp.stat(file);
  }

  /** Keep a file as it is under another name, never over an earlier one. @param {string} file @param {Buffer} bytes */
  async function keep(file, bytes) {
    for (let n = 1; ; n++) {
      const to = `${file}.jarvis-original${n > 1 ? `-${n}` : ''}`;
      const there = await fsp.readFile(to).catch((err) => { if (err?.code === 'ENOENT') return null; throw err; });
      if (there?.equals(bytes)) return;
      if (!there) {
        await saveFile(to, bytes);
        return;
      }
    }
  }

  /** @param {string} file a caption file @param {boolean} english its name says so @returns {Promise<boolean>} whether it changed */
  async function cleanFile(file, english) {
    const stat = await statOf(file);
    if (!stat || known(file, stat)) return false;
    const before = entries.get(fileId(file));
    const ours = await isOurs(file); // by older rules: the original is kept already
    /** @type {Partial<Entry>} */
    const mine = ours ? { ours, original: before?.original } : {};
    try {
      const bytes = stat.size <= MAX_BYTES ? await fsp.readFile(file) : null;
      if (bytes && before?.original === checksum(bytes)) {
        await remember(file, stat, 'restored', { original: before.original });
        return false;
      }
      const format = /\.vtt$/i.test(file) ? 'vtt' : /\.(ass|ssa)$/i.test(file) ? 'ass' : 'srt';
      const cleaned = bytes && cleanCaptions(bytes, format);
      if (!bytes || !cleaned) throw new Error('it could not be read as captions');
      if (!english && !cleaned.english) {
        await remember(file, stat, mine.original ? 'cleaned' : 'unknown', mine);
        return false;
      }
      // One with nothing but descriptions stays: an empty file is of no use.
      if (!cleaned.removed || !cleaned.cues) {
        await remember(file, stat, mine.original ? 'cleaned' : 'nothing', mine);
        return false;
      }
      if (!await quiet()) return false;
      if (!ours) await keep(file, bytes);
      const after = await write(file, cleaned.bytes);
      await fsp.chmod(file, stat.mode).catch(() => undefined);
      const original = ours ? before?.original : checksum(bytes);
      await remember(file, after, original ? 'cleaned' : 'nothing', { ours: true, original });
      logger?.info('cleaned a caption file', { file: path.basename(file), removed: cleaned.removed });
      return true;
    } catch (err) {
      logger?.warn('a caption file could not be cleaned', { file: path.basename(file), error: reason(err) });
      await remember(file, stat, 'failed', mine);
      return false;
    }
  }

  /** Read captions out of a video, or stop when somebody starts to watch. @param {string} file @param {Track[]} tracks @returns {Promise<{ track: Track, bytes: Buffer }[] | null>} null when stopped */
  async function extract(file, tracks) {
    const stop = new AbortController();
    let over = false;
    const watch = (async () => {
      while (!over) {
        await sleep(lookMs);
        if (!over && !await quiet()) return stop.abort();
      }
    })();
    try {
      await fsp.rm(workDir, { recursive: true, force: true }); // what a crash left
      await fsp.mkdir(workDir, { recursive: true });
      const wanted = tracks.map((track, i) => ({ track, to: path.join(workDir, `${i}.${TEXT_CODECS[track.codec].ext}`) }));
      await run(String(ffmpeg), extractArgs(file, wanted), { signal: stop.signal });
      return await Promise.all(wanted.map(async ({ track, to }) => ({ track, bytes: await fsp.readFile(to) })));
    } catch (err) {
      if (stop.signal.aborted) return null;
      throw err;
    } finally {
      over = true;
      watch.catch(() => undefined);
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** @param {string} file a video @param {string[]} names what is in its folder @returns {Promise<boolean>} whether a caption file was made or taken away */
  async function takeOut(file, names) {
    const stat = await statOf(file);
    if (!ffmpeg || !stat || known(file, stat)) return false;
    const dir = path.dirname(file);
    const stem = stemOf(path.basename(file));
    const made = entries.get(fileId(file))?.made;
    // Made for this video as it was before it changed.
    const old = made && await isOurs(path.join(dir, made)) ? made : '';
    const has = names.some((n) => n !== old && CAPTIONS.test(n) && n.startsWith(`${stem}.`)
      && ((l) => l.language === 'english' && !l.forced)(labelOf(n, stem)));
    if (has) return false; // looked at each time: that file may go again
    const dropOld = async () => { if (old) await fsp.rm(path.join(dir, old), { force: true }); return Boolean(old); };
    try {
      const all = await tracksOf(ffmpeg, file);
      const texts = all.filter((t) => !t.forced && TEXT_CODECS[t.codec]);
      const english = texts.filter((t) => t.english).sort((a, b) => Number(a.sdh) - Number(b.sdh));
      const untagged = texts.filter((t) => !t.english && t.language === 'und');
      const tracks = english.length ? english : untagged;
      if (tracks === untagged && untagged.length > 1) {
        const dropped = await dropOld();
        await remember(file, stat, 'unknown');
        return dropped;
      }
      if (!tracks.length) {
        const pictures = all.some((t) => PICTURE_CODECS.has(t.codec) && (t.english || t.language === 'und'));
        if (pictures) logger?.info('captions that are pictures cannot be cleaned', { file: path.basename(file) });
        const dropped = await dropOld();
        await remember(file, stat, pictures ? 'picture' : 'no english');
        return dropped;
      }
      if (!await quiet()) return false;
      const found = await extract(file, tracks);
      if (!found) return false;
      const read = found.map(({ track, bytes }) => ({ ext: TEXT_CODECS[track.codec].ext, cleaned: bytes.length <= MAX_BYTES ? cleanCaptions(bytes, TEXT_CODECS[track.codec].ext) : null }));
      // One with far fewer captions is for foreign parts or signs only, without saying so.
      const most = Math.max(...read.map((r) => r.cleaned?.cues || 0));
      const best = read.find((r) => r.cleaned && r.cleaned.cues > 0 && r.cleaned.cues * 2 >= most);
      const after = await statOf(file);
      if (!await quiet() || after?.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return false; // it changed meanwhile
      const unknown = tracks === untagged && !best?.cleaned?.english;
      if (unknown || !best?.cleaned?.removed) {
        const dropped = await dropOld();
        await remember(file, stat, unknown ? 'unknown' : 'nothing');
        return dropped;
      }
      // The name Plex documents, and never over a file that is not Jarvis's own.
      const name = `${stem}.en.${best.ext}`;
      const free = name === old || await fsp.lstat(path.join(dir, name)).then(() => false, (err) => err?.code === 'ENOENT');
      if (!free) throw new Error('another file has the name for its captions');
      if (old !== name) await dropOld();
      const to = path.join(dir, name);
      await remember(to, await write(to, best.cleaned.bytes), 'nothing', { ours: true });
      await remember(file, stat, 'made', { made: name });
      logger?.info('made a caption file without descriptions', { file: name, removed: best.cleaned.removed });
      return true;
    } catch (err) {
      logger?.warn('the captions in a video could not be taken out', { file: path.basename(file), error: reason(err) });
      await remember(file, stat, 'failed', made ? { made } : {});
      return false;
    }
  }

  /** @returns {Promise<void>} */
  async function round() {
    await load();
    const started = now();
    if (!enabled() || (started < nextPass && !wakes.some((t) => t <= started)) || !await quiet()) return;
    const [lists, torrents] = await Promise.all([libraries(), downloads()]);
    const inside = (/** @type {string} */ file, /** @type {any[]} */ list) => list.some((t) => {
      const at = same(String(t?.content_path || ''));
      return at && (same(file) === at || same(file).startsWith(`${at}${path.sep}`));
    });
    const unfinished = torrents.filter((t) => !(Number(t?.progress) >= 1));
    // The newest first: that is what somebody is about to watch.
    const items = lists.flatMap((l) => l.items).sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0));
    const files = new Set(items.flatMap((item) => (item.Media || []).flatMap((/** @type {any} */ m) => (m.Part || []).map((/** @type {any} */ p) => String(p.file || '')))));
    for (const file of files) {
      // What another computer shares is mounted read-only, and that computer's to clean.
      if (!VIDEO.test(file) || !path.isAbsolute(file) || MOUNTS.test(file) || inside(file, unfinished)) continue;
      if (now() - quietAt > lookMs && !await quiet()) return;
      if (!enabled()) return;
      // Something new came in since: list again, with that first. What was done is skipped.
      if (wakes.some((t) => t > started && t <= now())) return round();
      const dir = path.dirname(file);
      const stem = stemOf(path.basename(file));
      const names = await fsp.readdir(dir).catch(() => /** @type {string[]} */ ([]));
      let changed = false;
      for (const name of names) {
        const beside = path.join(dir, name);
        const { language } = labelOf(name, stem);
        // qBittorrent would find a changed file damaged, so it goes first.
        if (!CAPTIONS.test(name) || !name.startsWith(`${stem}.`) || language === 'other' || inside(beside, torrents)) continue;
        if (await cleanFile(beside, language === 'english')) changed = true;
      }
      if (await takeOut(file, names)) changed = true;
      if (changed) await scanFolder(dir, 'captions cleaned').catch(() => undefined);
      if (waiting) return;
    }
    nextPass = started + PASS_MS;
    wakes = wakes.filter((t) => t > started);
  }

  function check() {
    running ??= (async () => {
      working = true;
      try {
        await round();
      } catch (err) {
        logger?.warn('could not look for captions to clean', { error: reason(err) });
      } finally {
        if (unsaved) await save().catch((err) => logger?.warn('could not write down which captions were cleaned', { error: reason(err) }));
        working = false;
        running = null;
      }
    })();
    return running;
  }

  /** Our files in a folder whose video is gone. @param {string} dir @param {boolean} deep */
  async function clearFolder(dir, deep) {
    const list = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const videos = list.filter((d) => d.isFile() && VIDEO.test(d.name)).map((d) => `${stemOf(d.name)}.`);
    for (const d of list) {
      const file = path.join(dir, d.name);
      if (d.isDirectory() && deep) await clearFolder(file, true);
      if (!d.isFile() || videos.some((stem) => d.name.startsWith(stem))) continue;
      const caption = d.name.replace(KEPT, '');
      if ((KEPT.test(d.name) && CAPTIONS.test(caption)) || (CAPTIONS.test(d.name) && await isOurs(file))) {
        await fsp.rm(file, { force: true });
        entries.delete(fileId(file));
        unsaved = true;
      }
    }
    if (deep) await fsp.rmdir(dir).catch(() => undefined); // only when empty
  }

  return {
    check,
    /** Something new is in the library, or the switch was turned on. @param {boolean} [atOnce] */
    wake(atOnce = false) {
      if (!enabled()) return;
      if (atOnce) nextPass = 0;
      else wakes.push(...AFTER_SCAN_MS.map((ms) => now() + ms));
    },

    /**
     * Titles were deleted: the originals and the files Jarvis made for them go too,
     * and the folders that only those kept.
     * @param {string[]} paths the videos, or the folder of a download
     */
    async deleted(paths) {
      await load();
      const tops = (await roots().catch(() => [])).map((r) => path.resolve(r));
      for (const p of paths.filter((f) => f && path.isAbsolute(f) && !MOUNTS.test(f)).map((f) => path.resolve(f))) {
        const root = tops.find((r) => p.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
        if (!root) continue;
        if (VIDEO.test(p) && !(await fsp.stat(p).then((s) => s.isDirectory(), () => false))) {
          for (let n = 1; n < GONE_TRIES && await statOf(p); n++) await sleep(GONE_WAIT_MS);
          if (await statOf(p)) continue;
          if (entries.delete(fileId(p))) unsaved = true;
          await clearFolder(path.dirname(p), false);
        } else if (!CAPTIONS.test(p)) await clearFolder(p, true);
        for (let dir = path.dirname(p); dir !== root && dir.startsWith(root); dir = path.dirname(dir)) if (!await fsp.rmdir(dir).then(() => true, (err) => err?.code === 'ENOENT')) break;
      }
      if (unsaved) await save();
    },

    /** One line for the Settings. */
    async status() {
      await load();
      if (!enabled()) return '';
      const count = (/** @type {Result} */ r) => [...entries.values()].filter((e) => e.result === r).length;
      const parts = [`${count('cleaned') + count('made')} cleaned`];
      if (count('picture')) parts.push(`${count('picture')} skipped: their captions are pictures`);
      if (count('unknown')) parts.push(`${count('unknown')} skipped: no language is stated, and they may not be English`);
      if (count('failed')) parts.push(`${count('failed')} could not be read`);
      if (!ffmpeg) parts.push('captions inside videos need ffmpeg, which comes with Jellyfin');
      parts.push(waiting ? 'waiting until nobody is watching' : working ? 'working' : 'up to date');
      return `${parts.join(' · ')}.`;
    },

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

module.exports = { createCaptions, extractArgs, labelOf, readTracks };
