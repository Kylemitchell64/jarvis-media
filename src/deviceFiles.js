'use strict';

const { AppError } = require('./errors');

/**
 * Deleting titles that are stored on a contributor (docs/DEVICES.md). Its folders
 * are mounted read-only, so Plex here cannot do it: the contributor's own Jarvis
 * is asked, and it takes that only from its main server.
 */

/** A file on another computer: the computer's id, then the path its share uses. */
const MOUNTED = /^\/mnt\/jarvis\/([a-z0-9-]+)\/(.+)$/;
const BATCH = 100;
/** The mount reads its list again every two minutes. Until then a deleted file still seems to be there. */
const GONE_MS = 15 * 60 * 1000;

/**
 * @param {object} deps
 * @param {Pick<ReturnType<typeof import('./computers').createComputers>, 'enabled' | 'assertOn' | 'deleteFiles'>} deps.computers
 * @param {() => number} [deps.now]
 */
function createDeviceFiles({ computers, now = Date.now }) {
  /** When each file was deleted. @type {Map<string, number>} */
  const gone = new Map();

  return {
    get enabled() { return computers.enabled; },
    /** @param {string} file */
    isOnDevice: (file) => MOUNTED.test(file),
    /** @param {string} file */
    isGone: (file) => now() - (gone.get(file) ?? -Infinity) < GONE_MS,

    /** Every computer has to be on before the first file goes. @param {string[]} files @param {string} title */
    async remove(files, title) {
      /** @type {Map<string, string[]>} */
      const byDevice = new Map();
      for (const file of new Set(files)) {
        const [, id, rest] = MOUNTED.exec(file) || [];
        if (!id) throw new AppError(400, 'That file is not on another computer');
        byDevice.set(id, [...(byDevice.get(id) || []), rest]);
      }
      for (const id of byDevice.keys()) await computers.assertOn(id);
      for (const [file, at] of gone) if (now() - at >= GONE_MS) gone.delete(file);
      for (const [id, list] of byDevice) {
        for (let i = 0; i < list.length; i += BATCH) {
          const batch = list.slice(i, i + BATCH);
          await computers.deleteFiles(id, { title, files: batch });
          for (const rest of batch) gone.set(`/mnt/jarvis/${id}/${rest}`, now());
        }
      }
    },
  };
}

module.exports = { createDeviceFiles };
