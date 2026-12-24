'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createImportFolder } = require('../src/importFolder');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const movies = path.join(root, 'Movies');
  const inbox = path.join(root, 'Import');
  fs.mkdirSync(movies);
  /** @type {string[]} */
  const scanned = [];
  const importer = createImportFolder({ moviesFolder: async () => movies, scan: async (folder) => { scanned.push(folder); return true; } });
  return { root, movies, inbox, scanned, importer };
}

test('import: lists videos next to the library, then moves one in under its title and scans it', async (t) => {
  const { movies, inbox, scanned, importer } = setup(t);
  assert.deepEqual((await importer.list()).files, [], 'no import folder yet is just empty');
  fs.mkdirSync(path.join(inbox, 'disc1'), { recursive: true });
  fs.writeFileSync(path.join(inbox, 'MY_RIP.MKV'), 'video');
  fs.writeFileSync(path.join(inbox, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(inbox, 'disc1', 'title00.mp4'), 'v2');

  const { folder, files } = await importer.list();
  assert.equal(folder, inbox);
  assert.deepEqual(files.map((f) => f.name).sort(), ['MY_RIP.MKV', 'disc1/title00.mp4']);

  assert.deepEqual(await importer.importMovie({ name: 'MY_RIP.MKV', title: 'Heat: Director\'s Cut?', year: 1995 }), { title: 'Heat Director\'s Cut (1995)' });
  const target = path.join(movies, 'Heat Director\'s Cut (1995)', 'Heat Director\'s Cut (1995).mkv');
  assert.equal(fs.readFileSync(target, 'utf8'), 'video');
  assert.equal(fs.existsSync(path.join(inbox, 'MY_RIP.MKV')), false);
  assert.deepEqual(scanned, [path.dirname(target)]);

  await importer.importMovie({ name: 'disc1/title00.mp4', title: 'Up', year: 2009 });
  assert.ok(fs.existsSync(path.join(movies, 'Up (2009)', 'Up (2009).mp4')));
});

test('import: only listed files, never overwrites, no paths out of the folder', async (t) => {
  const { movies, inbox, importer } = setup(t);
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, 'a.mkv'), 'new');
  fs.writeFileSync(path.join(movies, 'outside.mkv'), 'keep');
  fs.mkdirSync(path.join(movies, 'Up (2009)'));
  fs.writeFileSync(path.join(movies, 'Up (2009)', 'Up (2009).mkv'), 'old');

  await assert.rejects(importer.importMovie({ name: 'a.mkv', title: 'Up', year: 2009 }), /already in the library/);
  assert.equal(fs.readFileSync(path.join(movies, 'Up (2009)', 'Up (2009).mkv'), 'utf8'), 'old');
  assert.ok(fs.existsSync(path.join(inbox, 'a.mkv')), 'the file stays where it was');
  await assert.rejects(importer.importMovie({ name: '../Movies/outside.mkv', title: 'X', year: 2000 }), /not in the import folder/);
  await assert.rejects(importer.importMovie({ name: 'missing.mkv', title: 'X', year: 2000 }), /not in the import folder/);
  assert.ok(fs.existsSync(path.join(movies, 'outside.mkv')));
  assert.equal(fs.existsSync(path.join(movies, 'X (2000)')), false, 'no empty folder left behind');
});

test('import: a move to another drive that fails leaves the file, and no empty folder', async (t) => {
  const { movies, inbox, importer } = setup(t);
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, 'a.mkv'), 'video');
  t.mock.method(fs.promises, 'rename', async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); });
  await assert.rejects(importer.importMovie({ name: 'a.mkv', title: 'Up', year: 2009 }), { status: 409 });
  assert.ok(fs.existsSync(path.join(inbox, 'a.mkv')));
  assert.deepEqual(fs.readdirSync(movies), []);
});

test('import: no Movies library is a clear error', async () => {
  const importer = createImportFolder({ moviesFolder: async () => null });
  await assert.rejects(importer.list(), /No Movies library/);
});

test('import: two at once for the same title: the second is told so, and nothing is overwritten', async (t) => {
  const { movies, inbox, importer } = setup(t);
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, 'a.mkv'), 'first');
  fs.writeFileSync(path.join(inbox, 'b.mkv'), 'second');
  const moved = await Promise.allSettled(['a.mkv', 'b.mkv'].map((name) => importer.importMovie({ name, title: 'Up', year: 2009 })));
  assert.deepEqual(moved.map((m) => m.status), ['fulfilled', 'rejected']);
  assert.equal(fs.readFileSync(path.join(movies, 'Up (2009)', 'Up (2009).mkv'), 'utf8'), 'first');
  assert.ok(fs.existsSync(path.join(inbox, 'b.mkv')));
});
