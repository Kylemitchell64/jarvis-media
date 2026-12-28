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

/**
 * Write pieces to a new file, one after another, and read it back to compare.
 * @param {string} to @param {(write: (piece: Buffer | Uint8Array) => Promise<void>) => Promise<unknown>} feed
 * @param {() => void} [onWritten] all is on the drive, and reading back begins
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
  onWritten?.();
  await forgetCached(to);
  if (await readThrough(to) !== hash.digest('hex')) throw new Error('the drive gave back something else than was written');
  return size;
}

/** @param {string} from @param {string} to @returns {Promise<number>} its size */
const copyChecked = (from, to) => writeChecked(to, (write) => readThrough(from, write));

module.exports = { sizeOf, writeChecked, copyChecked };
