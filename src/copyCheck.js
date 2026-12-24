'use strict';

/**
 * Could a kept copy (keptCopies.js) be restored? Reading a whole database takes
 * seconds and cannot be interrupted, so it runs in a thread of its own: this
 * file, started again as a worker.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { sha256 } = require('./snapshot');

const MAX_FILES = 500;
const MAX_BYTES = 2 * 1024 ** 3;
const MANIFEST = 'manifest.json';
/** data/... or plex/..., plain names only: this comes from another computer and becomes a path here. */
const SAFE_PATH = /^(data|plex)(\/[A-Za-z0-9@_][A-Za-z0-9@._+-]{0,120}){1,4}$/;

/** @param {any} raw @returns {import('./snapshot').Manifest} */
function checkManifest(raw) {
  const files = raw?.files;
  const good = /^[0-9a-f]{16}$/.test(raw?.id) && Number.isFinite(Date.parse(raw?.at)) && Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES
    && files.every((/** @type {any} */ f) => SAFE_PATH.test(f?.path) && !f.path.split('/').some((/** @type {string} */ p) => p.endsWith('.')) && Number.isSafeInteger(f.size) && f.size >= 0 && /^[0-9a-f]{64}$/.test(f.sha256))
    && files.reduce((/** @type {number} */ sum, /** @type {any} */ f) => sum + f.size, 0) <= MAX_BYTES
    && new Set(files.map((/** @type {any} */ f) => f.path.toLowerCase())).size === files.length;
  if (!good) throw new Error('the other computer sent a list that makes no sense');
  const missing = Array.isArray(raw.missing) ? raw.missing.filter((/** @type {unknown} */ m) => typeof m === 'string').map((/** @type {string} */ m) => m.slice(0, 40)).slice(0, 10) : [];
  return { id: raw.id, at: new Date(raw.at).toISOString(), files: files.map((/** @type {any} */ f) => ({ path: f.path, size: f.size, sha256: f.sha256 })), missing };
}

/** Read every row of the ordinary tables. Plex's search indexes need its own SQLite. @param {string} file */
function readDatabase(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'").all();
    if (!tables.length) throw new Error(`${path.basename(file)} has no tables`);
    for (const { name } of tables) {
      const rows = db.prepare(`SELECT * FROM "${String(name).replace(/"/g, '""')}"`).iterate();
      while (!rows.next().done) { /* reading it is the check */ }
    }
  } finally {
    db.close();
  }
}

/**
 * Could this copy be restored? Throws when not.
 * @param {string} dir
 */
async function verifyCopy(dir) {
  const manifest = checkManifest(JSON.parse(await fsp.readFile(path.join(dir, MANIFEST), 'utf8')));
  for (const f of manifest.files) {
    const file = path.join(dir, f.path);
    if (await sha256(file) !== f.sha256) throw new Error(`${f.path} is not what was sent`);
    if (f.path.endsWith('.json')) JSON.parse(await fsp.readFile(file, 'utf8'));
    if (f.path.endsWith('.db')) readDatabase(file);
  }
  return manifest;
}

/**
 * verifyCopy without holding up the server.
 * @param {string} dir
 * @returns {Promise<void>}
 */
function verifyApart(dir) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { verifyCopy: dir } });
    worker.once('message', (/** @type {string | null} */ problem) => (problem === null ? resolve() : reject(new Error(problem))));
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('the check stopped halfway')));
  });
}

if (!isMainThread && workerData?.verifyCopy) {
  verifyCopy(workerData.verifyCopy).then(() => null, (err) => String(err?.message || err)).then((answer) => parentPort?.postMessage(answer));
}

module.exports = { MANIFEST, checkManifest, verifyCopy, verifyApart };
