'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRecycleBin, parseInfoFile } = require('../src/recycleBin');

/** Builds a Windows 10/11 style $I file. */
function infoFile(originalPath, size, deletedAtMs) {
  const name = Buffer.from(`${originalPath}\0`, 'utf16le');
  const buf = Buffer.alloc(28 + name.length);
  buf.writeBigUInt64LE(2n, 0);
  buf.writeBigUInt64LE(BigInt(size), 8);
  buf.writeBigUInt64LE((BigInt(deletedAtMs) + 11644473600000n) * 10000n, 16);
  buf.writeUInt32LE(name.length / 2, 24);
  name.copy(buf, 28);
  return buf;
}

function fakeBin() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-bin-'));
  const userDir = path.join(root, 'S-1-5-21-test');
  fs.mkdirSync(userDir);
  const add = (id, originalPath, deletedAt, { folder = false } = {}) => {
    fs.writeFileSync(path.join(userDir, `$I${id}`), infoFile(originalPath, 1000, deletedAt));
    if (folder) {
      fs.mkdirSync(path.join(userDir, `$R${id}`));
      fs.writeFileSync(path.join(userDir, `$R${id}`, 'movie.mkv'), 'x');
    } else {
      fs.writeFileSync(path.join(userDir, `$R${id}`), 'x');
    }
  };
  const has = (id) => fs.existsSync(path.join(userDir, `$I${id}`)) || fs.existsSync(path.join(userDir, `$R${id}`));
  return { root, add, has };
}

test('parseInfoFile reads the original path, size and time', () => {
  const info = parseInfoFile(infoFile('C:\\Movies\\A (2020)\\A.mkv', 4096, 1_700_000_000_000));
  assert.deepEqual(info, { originalPath: 'C:\\Movies\\A (2020)\\A.mkv', size: 4096, deletedAt: 1_700_000_000_000 });
  assert.equal(parseInfoFile(Buffer.alloc(10)), null);
});

test('purge removes only the recycled copies of what Jarvis just deleted', async () => {
  const now = 1_800_000_000_000;
  const bin = fakeBin();
  bin.add('AAA001', 'C:\\Movies\\Odyssey (2026)\\Odyssey.mkv', now + 500); // the movie just deleted
  bin.add('AAA002', 'C:\\Downloads\\Show.S01', now + 800, { folder: true }); // a deleted download folder
  bin.add('AAA003', 'C:\\Users\\owner\\Documents\\taxes.pdf', now + 600); // the owner's own delete
  bin.add('AAA004', 'C:\\Movies\\Odyssey (2026)\\Odyssey.mkv', now - 3 * 3600_000); // same path, recycled hours ago
  bin.add('AAA005', 'C:\\Movies\\Odyssey (2026)\\Odyssey.mkv.part', now + 500); // similar name, not inside
  const recycle = createRecycleBin({ platform: 'win32', binRootFor: () => bin.root, sleep: async () => {}, now: () => now });

  const result = await recycle.purge(['C:\\Movies\\Odyssey (2026)\\Odyssey.mkv', 'c:\\downloads\\show.s01\\'], { since: now });

  assert.deepEqual(result, { items: 2, bytes: 2000 });
  assert.equal(bin.has('AAA001'), false);
  assert.equal(bin.has('AAA002'), false);
  assert.equal(bin.has('AAA003'), true, "the owner's own deletes stay in the bin");
  assert.equal(bin.has('AAA004'), true, 'older items with the same path stay');
  assert.equal(bin.has('AAA005'), true);
});

test('purge does nothing off Windows or for relative paths', async () => {
  const bin = fakeBin();
  bin.add('BBB001', 'C:\\Movies\\B.mkv', Date.now());
  const off = createRecycleBin({ platform: 'linux', binRootFor: () => bin.root, sleep: async () => {} });
  assert.deepEqual(await off.purge(['C:\\Movies\\B.mkv']), { items: 0, bytes: 0 });
  const on = createRecycleBin({ platform: 'win32', binRootFor: () => bin.root, sleep: async () => {} });
  assert.deepEqual(await on.purge(['Movies\\B.mkv', '']), { items: 0, bytes: 0 });
  assert.equal(bin.has('BBB001'), true);
});
