'use strict';

// Reads which audio tracks a torrent's video really has, before downloading
// it: add the torrent to a scratch folder, keep only its first video file,
// fetch that file's first and last pieces (where MKV and MP4 keep their track
// list), let ffprobe read them, then remove the torrent and the partial file.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { AppError } = require('./errors');

const PROBE_TAG = 'jarvis-audio-check';
/** Bytes from the start of the file that hold the track list, with room to spare. */
const HEADER_BYTES = 8 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 90 * 1000;
const GONE_CHECKS = 10;
const GONE_MS = 300;
const LEFTOVERS_MS = 5 * 60 * 1000;
const POLL_MS = 1500;
const FFPROBE_TIMEOUT_MS = 20 * 1000;
const MAX_CACHED = 500;
const VIDEO_FILE = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm)$/i;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
/** qBittorrent piece state: 2 = downloaded. */
const PIECE_DONE = 2;

/** ISO 639 codes ffprobe reports, as people say them. */
const LANGUAGE_NAMES = /** @type {Record<string, string>} */ ({
  eng: 'English', en: 'English', jpn: 'Japanese', ja: 'Japanese', jap: 'Japanese',
  spa: 'Spanish', es: 'Spanish', fre: 'French', fra: 'French', fr: 'French',
  ger: 'German', deu: 'German', de: 'German', ita: 'Italian', it: 'Italian',
  por: 'Portuguese', pt: 'Portuguese', rus: 'Russian', ru: 'Russian', kor: 'Korean', ko: 'Korean',
  chi: 'Chinese', zho: 'Chinese', zh: 'Chinese', hin: 'Hindi', hi: 'Hindi', pol: 'Polish', pl: 'Polish',
});

/**
 * @typedef {{ language: string, codec: string, channels: number, title: string }} AudioTrack
 * @typedef {{ tracks: AudioTrack[], summary: string, file: string }} AudioReport
 */

/**
 * Track languages in plain words: "English + Japanese", or "2 tracks, unlabelled".
 * @param {AudioTrack[]} tracks
 */
function summarize(tracks) {
  if (!tracks.length) return 'No audio found';
  const named = [...new Set(tracks.map((t) => t.language).filter((l) => l !== 'Unlabelled'))];
  const unlabelled = tracks.filter((t) => t.language === 'Unlabelled').length;
  if (!named.length) return tracks.length === 1 ? '1 track, unlabelled' : `${tracks.length} tracks, unlabelled`;
  return named.join(' + ') + (unlabelled ? ` (+${unlabelled} unlabelled)` : '');
}

/**
 * The audio tracks in ffprobe's JSON answer.
 * @param {any} json
 * @returns {AudioTrack[]}
 */
function audioTracks(json) {
  const streams = Array.isArray(json?.streams) ? json.streams : [];
  return streams.filter((/** @type {any} */ s) => s?.codec_type === 'audio').map((/** @type {any} */ s) => {
    const code = String(s.tags?.language || '').toLowerCase();
    // A track's title often says it when the language tag does not ("English 5.1").
    const title = String(s.tags?.title || '').slice(0, 80);
    const fromTitle = /english/i.test(title) ? 'English' : /japanese/i.test(title) ? 'Japanese' : '';
    const language = LANGUAGE_NAMES[code] || (code && code !== 'und' ? code.toUpperCase() : fromTitle || 'Unlabelled');
    return { language, codec: String(s.codec_name || ''), channels: Number(s.channels) || 0, title };
  });
}

/** @param {string} file @param {string} exe @returns {Promise<any>} */
function runFfprobe(exe, file) {
  return new Promise((resolve, reject) => {
    execFile(exe, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,channels:stream_tags=language,title', '-of', 'json', file],
      { timeout: FFPROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        // A partial file makes ffprobe complain about the missing middle but
        // still print the streams it found; only no output at all is a failure.
        try { resolve(JSON.parse(stdout)); } catch { reject(err || new Error('ffprobe gave no answer')); }
      });
  });
}

/**
 * @param {object} deps
 * @param {{ call: (endpoint: string, options?: any) => Promise<any> }} deps.qbt
 * @param {string | null} deps.ffprobe path to ffprobe.exe, or null when there is none
 * @param {string} deps.scratchDir where probe downloads go (emptied after each)
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {() => number} [deps.now]
 * @param {(exe: string, file: string) => Promise<any>} [deps.probeFile]
 * @param {any} [deps.logger]
 */
function createAudioProbe({ qbt, ffprobe, scratchDir, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, probeFile = runFfprobe, logger }) {
  /** Answers by info-hash: a file's tracks never change. @type {Map<string, AudioReport>} */
  const cache = new Map();
  /** One check at a time: each one is a live torrent. @type {Promise<any>} */
  let queue = Promise.resolve();
  /** @typedef {{ hash: string | null, cancelled: boolean, done: Promise<unknown> }} Job */
  /** @type {Job | null} */
  let active = null;
  /** Set while a download is being added. @type {Promise<unknown> | null} */
  let held = null;

  /**
   * Only what a check added: a download somebody asked for has other tags, and
   * its files are not ours to delete.
   * @param {string} hash
   */
  async function remove(hash) {
    const found = await qbt.call(`/api/v2/torrents/info?hashes=${hash}`).catch(() => null);
    const torrent = Array.isArray(found) ? found.find((t) => t?.hash === hash) : null;
    if (String(torrent?.tags || '').trim() !== PROBE_TAG) return;
    await qbt.call('/api/v2/torrents/delete', { method: 'POST', headers: FORM, body: `hashes=${hash}&deleteFiles=true` }).catch(() => undefined);
    // It leaves the list a moment later; a download of the same torrent must not find it there.
    for (let i = 0; i < GONE_CHECKS; i++) {
      const still = await qbt.call(`/api/v2/torrents/info?hashes=${hash}`).catch(() => null);
      if (Array.isArray(still) && !still.some((t) => t?.hash === hash)) return;
      await sleep(GONE_MS);
    }
  }

  /**
   * @param {{ target: string, torrentFile: ArrayBuffer | null, hash: string | null }} link
   * @param {() => Promise<Set<string>>} list hashes already in qBittorrent (left alone)
   * @param {Job} job
   * @returns {Promise<AudioReport>}
   */
  async function check(link, list, job) {
    if (!ffprobe) throw new AppError(503, 'Checking audio needs ffprobe, which comes with Jellyfin. Jellyfin was not found on this PC.');
    if (link.hash && cache.has(link.hash)) return /** @type {AudioReport} */ (cache.get(link.hash));
    const inList = await list();
    if (link.hash && inList.has(link.hash)) throw new AppError(409, 'That one is already in your downloads.');

    fs.mkdirSync(scratchDir, { recursive: true });
    /** @type {Record<string, string>} */
    const fields = { savepath: scratchDir, autoTMM: 'false', tags: PROBE_TAG, sequentialDownload: 'true', firstLastPiecePrio: 'true' };
    let body;
    if (link.torrentFile) {
      body = new FormData();
      body.append('torrents', new Blob([link.torrentFile], { type: 'application/x-bittorrent' }), 'check.torrent');
      for (const [k, v] of Object.entries(fields)) body.append(k, v);
    } else {
      body = new URLSearchParams({ urls: link.target, ...fields }).toString();
    }
    await qbt.call('/api/v2/torrents/add', { method: 'POST', headers: link.torrentFile ? {} : FORM, body });

    const deadline = now() + PROBE_TIMEOUT_MS;
    let hash = link.hash || '';
    const pause = async () => {
      if (!job.cancelled) await sleep(POLL_MS);
      if (job.cancelled) throw new AppError(409, 'The check stopped because a download was added.');
    };
    try {
      // Find it (a .torrent upload has no hash until qBittorrent reads it).
      while (!hash) {
        if (now() > deadline) throw new AppError(504, 'qBittorrent did not take the torrent in time.');
        const tagged = await qbt.call(`/api/v2/torrents/info?tag=${PROBE_TAG}`);
        const fresh = (Array.isArray(tagged) ? tagged : []).find((t) => !inList.has(t.hash));
        if (fresh) hash = fresh.hash;
        else await pause();
      }

      // Wait for the file list, then keep only the first video file.
      /** @type {any[]} */
      let files = [];
      while (!files.length) {
        if (now() > deadline) throw new AppError(504, "Couldn't reach anyone sharing it to read its file list. Try a result with more seeds.");
        const got = await qbt.call(`/api/v2/torrents/files?hash=${hash}`);
        files = Array.isArray(got) ? got : [];
        if (!files.length) await pause();
      }
      // Somebody may have added the same torrent in the same moment: then it is theirs, with every file wanted.
      const added = await qbt.call(`/api/v2/torrents/info?hashes=${hash}`);
      if (String(added?.[0]?.tags || '').trim() !== PROBE_TAG) throw new AppError(409, 'That one is already in your downloads.');
      const videos = files.map((f, i) => ({ ...f, index: f.index ?? i })).filter((f) => VIDEO_FILE.test(String(f.name)));
      if (!videos.length) throw new AppError(422, 'That torrent has no video file to check.');
      const pick = videos.sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }))[0];
      const others = files.map((f, i) => f.index ?? i).filter((i) => i !== pick.index);
      if (others.length) {
        await qbt.call('/api/v2/torrents/filePrio', { method: 'POST', headers: FORM, body: `hash=${hash}&id=${others.join('|')}&priority=0` });
      }

      // Wait for the pieces holding the start and the end of that file.
      const props = await qbt.call(`/api/v2/torrents/properties?hash=${hash}`);
      const pieceSize = Number(props?.piece_size) || 0;
      const [first, last] = Array.isArray(pick.piece_range) ? pick.piece_range.map(Number) : [0, 0];
      const headPieces = pieceSize ? Math.max(1, Math.ceil(HEADER_BYTES / pieceSize)) : 1;
      const needed = new Set([last]);
      for (let p = first; p < first + headPieces && p <= last; p++) needed.add(p);
      for (;;) {
        if (now() > deadline) throw new AppError(504, 'Too few people are sharing it to fetch the start of the file in time. Try a result with more seeds.');
        const states = await qbt.call(`/api/v2/torrents/pieceStates?hash=${hash}`);
        if (Array.isArray(states) && [...needed].every((p) => states[p] === PIECE_DONE)) break;
        await pause();
      }

      // The partial file is in the save folder or qBittorrent's incomplete folder, maybe with .!qB on the end.
      const info = (await qbt.call(`/api/v2/torrents/info?hashes=${hash}`))?.[0] || {};
      const folders = [info.download_path, info.save_path, scratchDir].filter(Boolean);
      const candidates = folders.flatMap((d) => [path.join(d, pick.name), path.join(d, `${pick.name}.!qB`)]);
      const file = candidates.find((f) => fs.existsSync(f));
      if (!file) throw new AppError(500, "The start of the file arrived, but it wasn't where qBittorrent said.");

      const tracks = audioTracks(await probeFile(ffprobe, file));
      const report = { tracks, summary: summarize(tracks), file: path.basename(String(pick.name)) };
      cache.set(hash, report);
      while (cache.size > MAX_CACHED) cache.delete(/** @type {string} */ (cache.keys().next().value));
      logger?.info('checked a torrent\'s audio tracks', { hash, summary: report.summary });
      return report;
    } finally {
      if (hash) await remove(hash);
    }
  }

  /**
   * Check one link (queued: one at a time).
   * @param {{ target: string, torrentFile: ArrayBuffer | null, hash: string | null }} link
   * @param {() => Promise<Set<string>>} list read when its turn comes, not before
   * @returns {Promise<AudioReport>}
   */
  function probe(link, list) {
    const run = queue.then(async () => {
      while (held) await held;
      /** @type {Job} */
      const job = { hash: link.hash, cancelled: false, done: Promise.resolve() };
      active = job;
      const result = check(link, list, job).finally(() => { active = null; });
      job.done = result.catch(() => undefined);
      return result;
    });
    queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Do something with a torrent while no check can touch it: a running check of
   * it is stopped, one that was cut off is cleared away, and the next ones wait.
   * With a hash unknown on either side it may be the same torrent.
   * @template T
   * @param {string | undefined} hash
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  async function aside(hash, task) {
    while (held) await held;
    const result = (async () => {
      if (active && !(hash && active.hash && active.hash !== hash)) {
        active.cancelled = true;
        await active.done;
      }
      if (hash) await remove(hash);
      if (!active) await sweep(); // one left behind may be this torrent, under a hash the link does not say
      return task();
    })();
    held = result.catch(() => undefined).then(() => { held = null; });
    return result;
  }

  /** Checks a restart or a failed answer left behind: nobody sees them, and they would download on. */
  async function removeLeftovers() {
    if (!active && !held) await sweep(() => !active && !held);
  }

  /** @param {() => boolean} [mayGoOn] */
  async function sweep(mayGoOn = () => true) {
    const left = await qbt.call(`/api/v2/torrents/info?tag=${PROBE_TAG}`).catch(() => null);
    for (const t of Array.isArray(left) ? left : []) if (mayGoOn()) await remove(t.hash);
  }

  /** @param {string} hash */
  const cached = (hash) => cache.get(hash) || null;

  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  return {
    probe, cached, aside, removeLeftovers,
    start() {
      void removeLeftovers();
      timer = setInterval(removeLeftovers, LEFTOVERS_MS);
      timer.unref();
    },
    stop() { clearInterval(timer); },
  };
}

/** Jellyfin's bundled ffprobe, if Jellyfin is installed; on Linux the system's own will do too. @param {string} [override] */
function findFfprobe(override) {
  const installed = process.platform === 'win32'
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Jellyfin', 'Server', 'ffprobe.exe')]
    : ['/usr/lib/jellyfin-ffmpeg/ffprobe', '/usr/bin/ffprobe'];
  const candidates = [override, ...installed];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

module.exports = { createAudioProbe, findFfprobe, summarize, audioTracks, PROBE_TAG, VIDEO_FILE };
