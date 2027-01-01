'use strict';

/**
 * TMDB posters and backdrops, served by Jarvis instead of the browser
 * fetching them from TMDB.
 *
 * - Only named presets exist (PRESETS below), so a request cannot make the
 *   PC resize to arbitrary sizes, and every cached file is reused.
 * - Plex's photo transcoder fetches the TMDB original and resizes it, as WebP
 *   for browsers that take it (about half the size of JPEG), JPEG otherwise.
 *   No image library is needed here.
 * - Results are kept on disk under cache/images. TMDB file names never
 *   change content, so a cached file is never stale; the folder is trimmed,
 *   oldest first, when it grows past its cap.
 * - Plex crashes when it makes a WebP of a picture that is stored in shades of
 *   grey (1.43.6: a segmentation fault in FreeImage_SaveToMemory). So the picture
 *   is looked at first, and WebP is only asked for when it is stored in colour.
 *   JPEG is safe for every kind.
 * - Plex gets a few images at a time. A search asks for 20 posters at once and
 *   typing on asks for 20 more; Plex crashed during a burst of 39.
 * - If Plex cannot help, the TMDB JPEG is fetched directly and passed on
 *   without caching, so a fallback is never kept in place of the WebP. Except
 *   when Plex went away in the middle of it: then the picture may be why, so
 *   TMDB's is kept and Plex is never asked for that one again.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';
/** A TMDB image file name: random letters and digits, then .jpg or .png. */
const TMDB_FILE = /^[A-Za-z0-9]{8,64}\.(?:jpg|png)$/;
/** About 15,000 posters; small next to the media drive's low-space warning. */
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
/** Trim to this share of the cap, so trimming doesn't run on every write. */
const CACHE_TRIM_TO = 0.8;
const FETCH_TIMEOUT_MS = 20 * 1000;
const MAX_PLEX_RESIZES = 4;
/** A resize takes well under a second; past this Plex is stuck, and TMDB's copy is quicker. */
const PLEX_TIMEOUT_MS = 6 * 1000;
/** After Plex fails to answer, go straight to TMDB for this long. */
const PLEX_PAUSE_MS = 30 * 1000;

/**
 * Whether a JPEG or PNG is stored in colour. Anything not recognised is not.
 * @param {Buffer} b
 */
function storedInColour(b) {
  if (b.length > 25 && b.readUInt32BE(0) === 0x89504e47) return b[24] === 8 && (b[25] === 2 || b[25] === 6); // 8 bits, RGB or RGBA
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return false;
  for (let at = 2; at + 9 < b.length;) {
    if (b[at] !== 0xff) return false;
    const marker = b[at + 1];
    if (marker === 0xff) { at += 1; continue; } // padding
    // The frame header says how many components there are: 1 is grey.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return b[at + 9] >= 3;
    at += 2 + b.readUInt16BE(at + 2);
  }
  return false;
}

/** Plex took the question and went away without an answer, which is what a crash looks like. @param {any} err */
const wentAway = (err) => ['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes((err?.cause?.cause ?? err?.cause ?? err)?.code);

/**
 * @typedef {object} Preset
 * @property {number} width
 * @property {number} height
 * @property {string} source TMDB size the original is fetched at
 * @property {string} fallback TMDB size passed on when Plex can't resize
 */

/** @type {Record<string, Preset>} */
const PRESETS = {
  // Shown at up to 342 px wide; fetched larger so the downscale stays sharp.
  poster: { width: 342, height: 513, source: 'w500', fallback: 'w342' },
  // w1280 is plenty for any screen here; /original can be several MB per image.
  backdrop: { width: 1280, height: 720, source: 'w1280', fallback: 'w1280' },
  // Backgrounds behind pages: small, so they look soft when stretched, without blur.
  soft: { width: 160, height: 90, source: 'w300', fallback: 'w300' },
  softposter: { width: 80, height: 120, source: 'w185', fallback: 'w185' },
};

/**
 * @typedef {object} Image
 * @property {Buffer} body
 * @property {string} type Content-Type
 * @property {boolean} cacheable false for a pass-through fallback
 */

/**
 * @param {object} deps
 * @param {string} deps.dir cache folder
 * @param {{ raw: (endpoint: string, options?: any) => Promise<Response> }} deps.plex
 * @param {(url: string, options?: any) => Promise<Response>} deps.request for the direct TMDB fallback
 * @param {import('./logger').Logger} [deps.logger]
 * @param {number} [deps.maxBytes]
 * @param {() => number} [deps.now]
 */
function createImageCache({ dir, plex, request, logger, maxBytes = CACHE_MAX_BYTES, now = Date.now }) {
  let resizing = 0;
  let plexPausedUntil = 0;
  /** @type {(() => void)[]} images waiting for a turn at Plex */
  const waiting = [];

  /**
   * Run one resize when fewer than MAX_PLEX_RESIZES are running.
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  async function inTurn(task) {
    if (resizing < MAX_PLEX_RESIZES) resizing++;
    else await new Promise((resolve) => waiting.push(() => resolve(undefined))); // takes over a finished one's place
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else resizing--;
    }
  }
  /** @type {Map<string, Promise<Image>>} one fetch per image, however many ask at once */
  const inFlight = new Map();
  /** Bytes on disk; null until the folder is first measured. */
  /** @type {number | null} */
  let cachedBytes = null;
  /** Size accounting and trimming, one step at a time. */
  /** @type {Promise<void>} */
  let housekeeping = Promise.resolve();

  /**
   * @param {string} preset
   * @param {string} file
   * @param {boolean} webp
   * @returns {Promise<Image>}
   */
  function get(preset, file, webp) {
    const spec = PRESETS[preset];
    if (!spec || !TMDB_FILE.test(file)) return Promise.reject(new TypeError('unknown image'));
    const ext = webp ? 'webp' : 'jpg';
    const target = path.join(dir, preset, `${path.parse(file).name}.${ext}`);
    let pending = inFlight.get(target);
    if (!pending) {
      pending = load(spec, file, webp, target).finally(() => inFlight.delete(target));
      inFlight.set(target, pending);
    }
    return pending;
  }

  /**
   * @param {Preset} spec
   * @param {string} file
   * @param {boolean} webp
   * @param {string} target
   * @returns {Promise<Image>}
   */
  async function load(spec, file, webp, target) {
    // A JPEG does for a browser that takes WebP too: that is how a grey picture is kept.
    const jpeg = path.join(path.dirname(target), `${path.parse(file).name}.jpg`);
    for (const name of new Set([target, jpeg])) {
      const onDisk = await fsp.readFile(name).catch(() => null);
      if (onDisk) return { body: onDisk, type: name === jpeg ? 'image/jpeg' : 'image/webp', cacheable: true };
    }

    const { body: resized, asWebp, lost } = await inTurn(async () => {
      const colour = webp && now() >= plexPausedUntil && await isColour(spec, file);
      return { asWebp: colour, ...await resize(spec, file, colour) };
    });
    if (resized) {
      await save(asWebp ? target : jpeg, resized);
      return { body: resized, type: asWebp ? 'image/webp' : 'image/jpeg', cacheable: true };
    }

    const direct = await request(`${TMDB_IMAGE_BASE}/${spec.fallback}/${file}`, { timeoutMs: FETCH_TIMEOUT_MS, retries: 1 });
    const directType = String(direct.headers.get('content-type') || '');
    if (!direct.ok || !directType.startsWith('image/')) {
      await direct.arrayBuffer().catch(() => undefined);
      throw Object.assign(new Error('no image'), { status: direct.status === 404 ? 404 : 502 });
    }
    const body = Buffer.from(await direct.arrayBuffer());
    if (lost) await save(jpeg, body); // a browser goes by the content, so a PNG under this name shows too
    return { body, type: directType, cacheable: false };
  }

  /** Look at the picture Plex would be given. @param {Preset} spec @param {string} file */
  async function isColour(spec, file) {
    try {
      const res = await request(`${TMDB_IMAGE_BASE}/${spec.source}/${file}`, { timeoutMs: FETCH_TIMEOUT_MS, retries: 1 });
      const body = Buffer.from(await res.arrayBuffer());
      return res.ok && storedInColour(body);
    } catch {
      return false; // not known, so the safe way
    }
  }

  /**
   * The image resized by Plex; no body when Plex can't or isn't answering, and
   * "lost" when it went away over this one.
   * @param {Preset} spec
   * @param {string} file
   * @param {boolean} webp
   * @returns {Promise<{ body?: Buffer, lost?: boolean }>}
   */
  async function resize(spec, file, webp) {
    if (now() < plexPausedUntil) return {};
    const type = webp ? 'image/webp' : 'image/jpeg';
    const source = `${TMDB_IMAGE_BASE}/${spec.source}/${file}`;
    try {
      const res = await plex.raw(
        `/photo/:/transcode?width=${spec.width}&height=${spec.height}&minSize=1&upscale=0&format=${webp ? 'webp' : 'jpeg'}&url=${encodeURIComponent(source)}`,
        { headers: { Accept: type }, timeoutMs: PLEX_TIMEOUT_MS, retries: 0 }
      );
      const body = Buffer.from(await res.arrayBuffer());
      if (res.ok && body.length > 0 && String(res.headers.get('content-type') || '').startsWith(type)) return { body };
      logger?.warn('Plex could not resize a poster; passing TMDB\'s on', { status: res.status });
    } catch (err) {
      plexPausedUntil = now() + PLEX_PAUSE_MS;
      logger?.warn('Plex is not resizing posters; passing TMDB\'s on for a while', { error: String(/** @type {any} */ (err)?.message || err) });
      if (wentAway(err)) {
        logger?.warn('Plex went away while resizing a poster; it is not asked for that one again', { file });
        return { lost: true };
      }
    }
    return {};
  }

  /**
   * Write atomically (temp file, then rename). Size accounting and trimming
   * run after the answer, in order, so a request never waits on a folder scan.
   * @param {string} target @param {Buffer} body
   */
  async function save(target, body) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(temp, body);
      await fsp.rename(temp, target);
    } catch (err) {
      // A full or locked disk only costs the cache, never the answer.
      logger?.warn('poster cache write failed', { error: String(/** @type {any} */ (err)?.message || err) });
      return;
    }
    housekeeping = housekeeping.then(async () => {
      if (cachedBytes === null) cachedBytes = await measure();
      else cachedBytes += body.length;
      if (cachedBytes > maxBytes) await trim();
    }).catch((err) => logger?.warn('poster cache trim failed', { error: String(err?.message || err) }));
  }

  /** @returns {Promise<{ file: string, size: number, mtimeMs: number }[]>} */
  async function list() {
    /** @type {{ file: string, size: number, mtimeMs: number }[]} */
    const files = [];
    for (const preset of Object.keys(PRESETS)) {
      const folder = path.join(dir, preset);
      const names = await fsp.readdir(folder).catch(() => /** @type {string[]} */ ([]));
      for (const name of names) {
        const file = path.join(folder, name);
        const stat = await fsp.stat(file).catch(() => null);
        if (stat?.isFile()) files.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    return files;
  }

  async function measure() {
    return (await list()).reduce((sum, f) => sum + f.size, 0);
  }

  /** Remove the oldest files until the folder is under CACHE_TRIM_TO of the cap. */
  async function trim() {
    const files = (await list()).sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    const goal = maxBytes * CACHE_TRIM_TO;
    for (const f of files) {
      if (total <= goal) break;
      await fsp.rm(f.file, { force: true }).catch(() => undefined);
      total -= f.size;
    }
    cachedBytes = total;
  }

  /** Resolves once pending accounting and trimming are done (tests, shutdown). */
  const idle = () => housekeeping;

  return { get, idle };
}

module.exports = { createImageCache, storedInColour, PRESETS, TMDB_FILE, TMDB_IMAGE_BASE };
