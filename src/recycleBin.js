'use strict';

/**
 * Empties Jarvis's own deletes out of the Windows Recycle Bin.
 *
 * On Windows, Plex (and qBittorrent, when set to) "delete" files by moving them
 * to the Recycle Bin, so deleting a movie from Jarvis freed no space until the
 * bin was emptied. After a delete, purge() permanently removes exactly the
 * recycled items whose original path is one of the deleted files (or inside a
 * deleted folder) and that were recycled since the delete began. Anything else
 * in the bin, including the owner's own deletes, is left alone.
 *
 * How the bin is laid out (Windows 10/11): each drive has X:\$Recycle.Bin\<SID>\
 * with a pair per item: $Ixxxxxx (metadata: original path, size, time) and
 * $Rxxxxxx (the file or folder itself).
 */

const fsp = require('node:fs/promises');
const path = require('node:path');

const ATTEMPTS = 6;
const ATTEMPT_GAP_MS = 1000;
/** Allowance for clock differences between the delete and the bin's timestamp. */
const CLOCK_SLACK_MS = 60 * 1000;
/** Windows FILETIME (100 ns since 1601) to Unix ms. */
const FILETIME_EPOCH_DIFF_MS = 11644473600000;

/**
 * Reads a $I metadata file.
 * @param {Buffer} buf
 * @returns {{ originalPath: string, size: number, deletedAt: number } | null}
 */
function parseInfoFile(buf) {
  if (buf.length < 24) return null;
  const version = Number(buf.readBigUInt64LE(0));
  const size = Number(buf.readBigUInt64LE(8));
  const deletedAt = Number(buf.readBigUInt64LE(16) / 10000n) - FILETIME_EPOCH_DIFF_MS;
  let raw;
  if (version === 2) {
    if (buf.length < 28) return null;
    const chars = buf.readUInt32LE(24);
    raw = buf.subarray(28, 28 + chars * 2);
  } else if (version === 1) {
    raw = buf.subarray(24, 24 + 520);
  } else {
    return null;
  }
  const originalPath = raw.toString('utf16le').replace(/\0.*$/s, '');
  return originalPath ? { originalPath, size, deletedAt } : null;
}

/** @param {string} p */
const norm = (p) => path.win32.normalize(p).replace(/\\+$/, '').toLowerCase();

/**
 * @param {object} [deps]
 * @param {import('./logger').Logger} [deps.logger]
 * @param {string} [deps.platform]
 * @param {(driveRoot: string) => string} [deps.binRootFor] where a drive's bin lives
 * @param {(ms: number) => Promise<unknown>} [deps.sleep]
 * @param {() => number} [deps.now]
 */
function createRecycleBin({
  logger,
  platform = process.platform,
  binRootFor = (root) => path.win32.join(root, '$Recycle.Bin'),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  /**
   * One pass over the bins of the drives the targets are on.
   * @param {string[]} targets normalized paths
   * @param {number} since
   * @param {Set<string>} matched targets found so far (updated)
   */
  async function sweep(targets, since, matched) {
    let items = 0;
    let bytes = 0;
    const roots = [...new Set(targets.map((t) => path.win32.parse(t).root).filter(Boolean))];
    for (const root of roots) {
      const binRoot = binRootFor(root);
      let userDirs;
      try { userDirs = await fsp.readdir(binRoot); } catch { continue; }
      for (const userDir of userDirs) {
        const dir = path.join(binRoot, userDir);
        let names;
        try { names = await fsp.readdir(dir); } catch { continue; } // other users' bins are off limits
        for (const name of names) {
          if (!name.startsWith('$I')) continue;
          let info;
          try { info = parseInfoFile(await fsp.readFile(path.join(dir, name))); } catch { continue; }
          if (!info || info.deletedAt < since - CLOCK_SLACK_MS) continue;
          const original = norm(info.originalPath);
          const target = targets.find((t) => original === t || original.startsWith(`${t}\\`));
          if (!target) continue;
          try {
            await fsp.rm(path.join(dir, `$R${name.slice(2)}`), { recursive: true, force: true });
            await fsp.rm(path.join(dir, name), { force: true });
            matched.add(target);
            items += 1;
            bytes += info.size;
          } catch (err) {
            logger?.warn('could not empty a deleted file from the Recycle Bin', { file: info.originalPath, error: String(err) });
          }
        }
      }
    }
    return { items, bytes };
  }

  /**
   * Permanently removes the recycled copies of these deleted paths.
   * @param {string[]} paths files or folders that were just deleted
   * @param {{ since?: number }} [options] when the delete started (ms)
   * @returns {Promise<{ items: number, bytes: number }>}
   */
  async function purge(paths, { since = now() } = {}) {
    const total = { items: 0, bytes: 0 };
    if (platform !== 'win32') return total;
    const targets = [...new Set(paths.filter((p) => typeof p === 'string' && path.win32.isAbsolute(p)).map(norm))];
    if (!targets.length) return total;
    const matched = new Set();
    // The move into the bin can land a moment after the delete is reported.
    for (let attempt = 0; attempt < ATTEMPTS && matched.size < targets.length; attempt++) {
      if (attempt) await sleep(ATTEMPT_GAP_MS);
      const found = await sweep(targets, since, matched);
      total.items += found.items;
      total.bytes += found.bytes;
    }
    if (total.items) logger?.info('emptied deleted files from the Recycle Bin', total);
    return total;
  }

  return { purge };
}

module.exports = { createRecycleBin, parseInfoFile };
