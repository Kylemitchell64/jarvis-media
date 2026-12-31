'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

/** On Windows a file that another program has open (a backup, a virus scan) cannot be replaced for a moment. */
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 40;

/** Write it and wait until it is on the drive: a rename can outlive a power cut that the text did not. @param {string} temp @param {string} text */
function writeThrough(temp, text) {
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write a small state file so that a crash or power cut leaves the old one or
 * the new one, never half of it.
 * @param {string} file
 * @param {string} text
 */
function replaceFile(file, text) {
  const temp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeThrough(temp, text);
    for (let left = RENAME_TRIES; ; left--) {
      try {
        return fs.renameSync(temp, file);
      } catch (/** @type {any} */ err) {
        if (left <= 1 || !BUSY.has(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
      }
    }
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * Read a state file, waiting a moment for a program that has it open: taken for
 * unreadable, it would be set aside.
 * @param {string} file
 * @returns {Promise<string>}
 */
async function readPatiently(file) {
  for (let left = RENAME_TRIES; ; left--) {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (/** @type {any} */ err) {
      if (left <= 1 || !BUSY.has(err?.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, RENAME_WAIT_MS));
    }
  }
}

/**
 * A state file that could not be read is moved out of the way, so the next save
 * does not replace what may still be saved by hand. One that is not there is a
 * first start and needs nothing.
 * @param {string} file @param {any} err why it could not be read @param {number} at
 * @param {import('./logger').Logger} [logger]
 */
function setAside(file, err, at, logger) {
  if (err?.code === 'ENOENT') return;
  logger?.warn(`${path.basename(file)} unreadable, starting empty`, { error: String(err?.message || err) });
  try {
    fs.renameSync(file, `${file}.corrupt-${at}`);
  } catch { /* it stays where it is */ }
}

/** Saves in progress, by file: two at once would share the temporary file. @type {Map<string, Promise<void>>} */
const saving = new Map();

/**
 * replaceFile without holding up the server. Saves of one file go in order.
 * @param {string} file
 * @param {string | Buffer} text
 * @returns {Promise<void>}
 */
function saveFile(file, text) {
  const temp = `${file}.tmp`;
  const write = async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    try {
      const handle = await fsp.open(temp, 'w');
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let left = RENAME_TRIES; ; left--) {
        try {
          return await fsp.rename(temp, file);
        } catch (/** @type {any} */ err) {
          if (left <= 1 || !BUSY.has(err?.code)) throw err;
          await new Promise((resolve) => setTimeout(resolve, RENAME_WAIT_MS));
        }
      }
    } catch (err) {
      await fsp.rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
  };
  const result = (saving.get(file) ?? Promise.resolve()).then(write, write);
  saving.set(file, result);
  const done = () => { if (saving.get(file) === result) saving.delete(file); };
  result.then(done, done);
  return result;
}

/**
 * The same file, new text: its permissions stay, which a rename would lose.
 * Nothing is cut off until the new text is on the drive, so a crash never
 * leaves it empty, and a write that fails (a full drive) puts the old text back.
 * @param {string} file
 * @param {string} text
 */
function overwriteFile(file, text) {
  const old = fs.readFileSync(file);
  const fd = fs.openSync(file, 'r+');
  /** @param {Buffer} bytes */
  const put = (bytes) => {
    for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done, bytes.length - done, done);
    fs.fsyncSync(fd);
    fs.ftruncateSync(fd, bytes.length);
  };
  try {
    put(Buffer.from(text));
  } catch (err) {
    put(old); // its place on the drive is still there
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readPatiently, replaceFile, saveFile, overwriteFile, setAside };
