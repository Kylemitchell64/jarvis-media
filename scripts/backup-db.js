'use strict';

// Used by backup.ps1. Copies one SQLite database that may be in use, through
// SQLite's online backup, then checks the copy. A plain file copy of a live
// database can miss what is still in its write-ahead log.
//
//   node scripts/backup-db.js <source.db> <target.db> [<media-list.txt>]
//
// With a third argument the database is Plex's library, and the list of media
// folders and files in it is written there.

const fs = require('node:fs');
const { DatabaseSync, backup } = require('node:sqlite');

/** @param {DatabaseSync} db @param {string} target */
function writeMediaList(db, target) {
  const folders = db.prepare('SELECT s.name, l.root_path FROM section_locations l JOIN library_sections s ON s.id = l.library_section_id ORDER BY s.name').all();
  const files = db.prepare("SELECT file, size FROM media_parts WHERE file <> '' ORDER BY file").all();
  const lines = [
    'Plex library folders:',
    ...folders.map((f) => `  ${f.name}: ${f.root_path}`),
    '',
    `Media files (${files.length}), with size in GB:`,
    ...files.map((f) => `  ${(Number(f.size || 0) / 1024 ** 3).toFixed(2).padStart(6)}  ${f.file}`),
  ];
  fs.writeFileSync(target, `${lines.join('\r\n')}\r\n`);
  return files.length;
}

async function main() {
  const [source, target, mediaList] = process.argv.slice(2);
  if (!source || !target) throw new Error('usage: backup-db.js <source.db> <target.db> [<media-list.txt>]');
  const live = new DatabaseSync(source, { readOnly: true });
  await backup(live, target);
  live.close();

  const copy = new DatabaseSync(target);
  // One self-contained file: no -wal or -shm to carry along.
  copy.exec('PRAGMA journal_mode = DELETE');
  // Plex's search indexes need its own SQLite extension, so read the b-trees
  // of the ordinary tables instead of a full integrity_check.
  const tables = copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'").all();
  let rows = 0;
  for (const { name } of tables) {
    const all = copy.prepare(`SELECT * FROM "${String(name).replace(/"/g, '""')}"`).iterate();
    while (!all.next().done) rows++;
  }
  if (!rows) throw new Error('the copy has no rows');
  const media = mediaList ? writeMediaList(copy, mediaList) : null;
  copy.close();
  console.log(`${tables.length} tables, ${rows} rows${media === null ? '' : `, ${media} media files`}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
