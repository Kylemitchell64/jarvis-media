'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * The commercials Live TV shows: whatever videos are in one folder. The joke
 * ads come from scripts/make-ads.js, which also says who speaks in them and
 * what they are about; the owner can add real old ones. Only formats every
 * browser plays are used.
 */

<<<<<<< HEAD
/** @type {Map<string, { voice?: string, kind?: string, style?: string }>} */
=======
/** @type {Map<string, { voice?: string | number, kind?: string }>} */
>>>>>>> origin/main
const MADE = new Map(require('../scripts/ads.json').map((/** @type {any} */ ad) => [ad.id, ad]));
/** The kind of an ad the owner added. */
const OWN_KIND = 'Your own';

const PLAYABLE = /\.(mp4|webm)$/i;
const LIST_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 20 * 1000;
/** Shorter is a glitch, longer would not fit in any break. */
const MIN_SECONDS = 3;
const MAX_SECONDS = 45;

<<<<<<< HEAD
/** @typedef {{ id: string, seconds: number, kind: string, voice: string, look: string }} Ad  voice and look: '' when not known */
=======
/** @typedef {{ id: string, seconds: number, kind: string, voice: string }} Ad  voice: '' when nobody known speaks */
>>>>>>> origin/main

/** @param {string} exe @param {string} file @returns {Promise<number>} seconds, 0 when it cannot be read */
function readLength(exe, file) {
  return new Promise((resolve) => {
    execFile(exe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: PROBE_TIMEOUT_MS, windowsHide: true },
      (_err, out) => resolve(Number.parseFloat(String(out)) || 0));
  });
}

/**
 * @param {object} deps
 * @param {string} deps.dir
 * @param {string | null} deps.ffprobe comes with Jellyfin; without it there are no ads
 * @param {() => number} [deps.now]
 * @param {typeof readLength} [deps.lengthOf]
 */
function createAds({ dir, ffprobe, now = Date.now, lengthOf = readLength }) {
<<<<<<< HEAD
  /** @type {Map<string, { file: string, stamp: string, seconds: number, kind: string, voice: string, look: string }>} */
=======
  /** @type {Map<string, { file: string, stamp: string, seconds: number, kind: string, voice: string }>} */
>>>>>>> origin/main
  let known = new Map();
  let readAt = -Infinity;
  /** @type {Promise<void> | null} */
  let reading = null;

  async function read() {
    const names = ffprobe ? (await fs.readdir(dir).catch(() => /** @type {string[]} */ ([]))).filter((n) => PLAYABLE.test(n)) : [];
    /** @type {typeof known} */
    const next = new Map();
    for (const name of names) {
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile()) continue;
      // Named after the file, so computers with the same files choose the same ads.
      const id = crypto.createHash('sha1').update(name.toLowerCase()).digest('hex').slice(0, 12);
      const made = MADE.get(path.parse(name).name.toLowerCase());
<<<<<<< HEAD
      const about = { kind: made?.kind || OWN_KIND, voice: made?.voice || '', look: made?.style || '' };
=======
      const about = { kind: made?.kind || OWN_KIND, voice: String(made?.voice ?? '') };
>>>>>>> origin/main
      const stamp = `${stat.size}|${stat.mtimeMs}`;
      const old = known.get(id);
      next.set(id, old?.stamp === stamp ? old : { file, stamp, ...about, seconds: await lengthOf(String(ffprobe), file) });
    }
    known = next;
    readAt = now();
  }

  async function refresh() {
    if (now() - readAt <= LIST_MS) return;
    reading ||= read().finally(() => { reading = null; });
    await reading;
  }

  return {
    /** @returns {Promise<Ad[]>} */
    async list() {
      await refresh();
<<<<<<< HEAD
      return [...known].map(([id, a]) => ({ id, seconds: a.seconds, kind: a.kind, voice: a.voice, look: a.look })).filter((a) => a.seconds >= MIN_SECONDS && a.seconds <= MAX_SECONDS);
=======
      return [...known].map(([id, a]) => ({ id, seconds: a.seconds, kind: a.kind, voice: a.voice })).filter((a) => a.seconds >= MIN_SECONDS && a.seconds <= MAX_SECONDS);
>>>>>>> origin/main
    },
    /** @param {string} id @returns {Promise<string | null>} */
    async file(id) {
      // After a restart a page still has the ids, but nobody has asked for the list yet.
      if (!known.has(id)) await refresh();
      return known.get(id)?.file || null;
    },
  };
}

module.exports = { createAds };
