'use strict';

/** Copying big files so that what arrives is known to be what was sent. */

const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');

const PIECE = 4 * 1024 ** 2;
/** So much is written before waiting for the drive, so that it is never far behind. */
const SYNC_BYTES = 32 * 1024 ** 2;

/** @param {string} file @returns {Promise<number | null>} its size, null when it is not there */
const sizeOf = (file) => fsp.stat(file).then((s) => s.size, (err) => {
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
  throw err;
});

/** @param {string} file a file or a device @returns {Promise<boolean>} */
const dropCached = (file) => new Promise((resolve) => {
  execFile('dd', [`if=${file}`, 'iflag=nocache', 'count=0', 'status=none'], { timeout: 30000 }, (err) => resolve(!err));
});

/**
 * The file system a file is on. @param {string} mounts /proc/self/mountinfo @param {string} file
 * @returns {{ type: string, device: string } | null}
 */
function mountOf(mounts, file) {
  /** @type {{ at: string, type: string, device: string } | null} */
  let best = null;
  for (const line of mounts.split('\n')) {
    const [left, right] = line.split(' - ');
    if (!right) continue;
    const plain = (/** @type {string} */ s) => String(s || '').replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    const at = plain(left.split(' ')[4]);
    const [type, device] = right.split(' ');
    // A later one covers an earlier one at the same place.
    if ((file === at || file.startsWith(at.endsWith('/') ? at : `${at}/`)) && (!best || at.length >= best.at.length)) best = { at, type, device: plain(device) };
  }
  return best;
}

/**
 * Let go of what memory holds of a file, so reading it asks the drive.
 * A file system that is a program (FUSE, as ntfs-3g for NTFS drives) reads the
 * device through memory too, so that is let go of as well. It takes the right to read
 * the device; without it nobody can say whether the drive or memory answers.
 * @param {string} file @returns {Promise<boolean>} whether the drive itself will answer
 */
async function forgetCached(file) {
  if (process.platform !== 'linux') return false;
  const mount = mountOf(await fsp.readFile('/proc/self/mountinfo', 'utf8').catch(() => ''), file);
  if (!await dropCached(file)) return false;
  if (!mount?.type.startsWith('fuse')) return Boolean(mount);
  return mount.device.startsWith('/dev/') && dropCached(mount.device);
}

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

/**
 * Write pieces to a new file, one after another, and read it back to compare.
 * @param {string} to @param {(write: (piece: Buffer | Uint8Array) => Promise<void>) => Promise<unknown>} feed
 * @param {(fromDrive: boolean) => void} [onWritten] all is on the drive, and reading back begins: from the drive itself, or maybe from memory
 * @returns {Promise<number>} its size
 */
async function writeChecked(to, feed, onWritten) {
  const hash = crypto.createHash('sha256');
  const output = await fsp.open(to, 'w');
  let size = 0;
  try {
    let waiting = 0;
    await feed(async (piece) => {
      hash.update(piece);
      for (let at = 0; at < piece.length;) at += (await output.write(piece, at, piece.length - at)).bytesWritten;
      size += piece.length;
      waiting += piece.length;
      if (waiting < SYNC_BYTES) return;
      waiting = 0;
      await output.datasync();
    });
    await output.sync();
  } finally {
    await output.close();
  }
  const fromDrive = await forgetCached(to);
  onWritten?.(fromDrive);
  if (await readThrough(to) !== hash.digest('hex')) throw new Error('the drive gave back something else than was written');
  return size;
}

/** @param {string} from @param {string} to @returns {Promise<number>} its size */
const copyChecked = (from, to) => writeChecked(to, (write) => readThrough(from, write));

module.exports = { sizeOf, mountOf, writeChecked, copyChecked };
