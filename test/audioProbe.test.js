'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAudioProbe, summarize, audioTracks, PROBE_TAG } = require('../src/audioProbe');

const HASH = 'ab'.repeat(20);

test('audio tracks: language tags in plain words, titles as a fallback, und as unlabelled', () => {
  const tracks = audioTracks({
    streams: [
      { codec_type: 'video', codec_name: 'hevc' },
      { codec_type: 'audio', codec_name: 'aac', channels: 6, tags: { language: 'jpn' } },
      { codec_type: 'audio', codec_name: 'aac', channels: 6, tags: { language: 'und', title: 'English 5.1' } },
      { codec_type: 'audio', codec_name: 'opus', channels: 2 },
    ],
  });
  assert.deepEqual(tracks.map((t) => t.language), ['Japanese', 'English', 'Unlabelled']);
  assert.equal(summarize(tracks), 'Japanese + English (+1 unlabelled)');
  assert.equal(summarize(audioTracks({ streams: [{ codec_type: 'audio' }, { codec_type: 'audio' }] })), '2 tracks, unlabelled');
  assert.equal(summarize([]), 'No audio found');
});

/** A qBittorrent that has the torrent's metadata and pieces after a couple of polls. */
function fakeQbt(dir) {
  const calls = [];
  let polls = 0;
  const files = [
    { index: 0, name: 'Show S01/Show - 02.mkv', piece_range: [40, 79] },
    { index: 1, name: 'Show S01/Show - 01.mkv', piece_range: [0, 39] },
    { index: 2, name: 'Show S01/readme.txt', piece_range: [80, 80] },
  ];
  return {
    calls,
    async call(endpoint, options = {}) {
      calls.push({ endpoint, body: typeof options.body === 'string' ? options.body : '' });
      if (endpoint.startsWith('/api/v2/torrents/files')) return ++polls < 2 ? [] : files;
      if (endpoint.startsWith('/api/v2/torrents/properties')) return { piece_size: 4 * 1024 * 1024 };
      if (endpoint.startsWith('/api/v2/torrents/pieceStates')) {
        const states = new Array(81).fill(0);
        if (polls >= 3) { states[0] = 2; states[1] = 2; states[39] = 2; }
        polls++;
        return states;
      }
      if (endpoint.startsWith('/api/v2/torrents/info')) return [{ hash: HASH, save_path: dir, tags: PROBE_TAG }];
      return 'Ok.';
    },
  };
}

test('audio check: keeps only the first episode, waits for its first and last pieces, reads it, then removes the torrent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
  fs.mkdirSync(path.join(dir, 'Show S01'));
  fs.writeFileSync(path.join(dir, 'Show S01', 'Show - 01.mkv.!qB'), 'partial');
  const qbt = fakeQbt(dir);
  /** @type {string[]} */
  const probed = [];
  const probe = createAudioProbe({
    qbt, ffprobe: 'ffprobe', scratchDir: dir, sleep: async () => undefined,
    probeFile: async (_exe, file) => {
      probed.push(path.basename(file));
      return { streams: [{ codec_type: 'audio', codec_name: 'aac', channels: 6, tags: { language: 'eng' } }, { codec_type: 'audio', codec_name: 'aac', channels: 6, tags: { language: 'jpn' } }] };
    },
  });
  const report = await probe.probe({ target: `magnet:?xt=urn:btih:${HASH}`, torrentFile: null, hash: HASH }, async () => new Set());
  assert.equal(report.summary, 'English + Japanese');
  assert.equal(report.file, 'Show - 01.mkv');
  assert.deepEqual(probed, ['Show - 01.mkv.!qB'], 'reads the partial file, episode 1');
  const prio = qbt.calls.find((c) => c.endpoint === '/api/v2/torrents/filePrio');
  assert.equal(prio?.body, `hash=${HASH}&id=0|2&priority=0`, 'every other file is skipped');
  assert.ok(qbt.calls.some((c) => c.endpoint === '/api/v2/torrents/delete' && c.body.includes('deleteFiles=true')), 'removed with its files');
  // The second ask is answered from memory, with no new torrent.
  const before = qbt.calls.length;
  assert.equal(probe.cached(HASH)?.summary, 'English + Japanese');
  await probe.probe({ target: `magnet:?xt=urn:btih:${HASH}`, torrentFile: null, hash: HASH }, async () => new Set());
  assert.equal(qbt.calls.length, before);
});

test('audio check: a torrent already downloading is left alone, and no ffprobe is a clear error', async () => {
  const qbt = fakeQbt(os.tmpdir());
  const probe = createAudioProbe({ qbt, ffprobe: 'ffprobe', scratchDir: os.tmpdir(), sleep: async () => undefined });
  await assert.rejects(probe.probe({ target: 'magnet:?', torrentFile: null, hash: HASH }, async () => new Set([HASH])), /already in your downloads/);
  assert.equal(qbt.calls.length, 0);
  const none = createAudioProbe({ qbt, ffprobe: null, scratchDir: os.tmpdir() });
  await assert.rejects(none.probe({ target: 'magnet:?', torrentFile: null, hash: HASH }, async () => new Set()), /ffprobe/);
});

test('audio check: gives up after the time limit and still removes the torrent', async () => {
  let t = 0;
  const calls = [];
  const qbt = { async call(endpoint) { calls.push(endpoint); if (endpoint.includes('/info')) return [{ hash: HASH, tags: PROBE_TAG }]; return endpoint.startsWith('/api/v2/torrents/files') ? [] : 'Ok.'; } };
  const probe = createAudioProbe({ qbt, ffprobe: 'ffprobe', scratchDir: os.tmpdir(), now: () => t, sleep: async () => { t += 30000; } });
  await assert.rejects(probe.probe({ target: 'magnet:?', torrentFile: null, hash: HASH }, async () => new Set()), /more seeds/);
  assert.ok(calls.includes('/api/v2/torrents/delete'));
});

test('audio check: makes way for a download of the same torrent, and never removes one somebody asked for', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
  const OTHER = 'cd'.repeat(20);
  /** @type {{ hash: string, tags: string }[]} */
  let list = [];
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      if (endpoint.endsWith('/add')) list.push({ hash: String(options.body).includes(OTHER) ? OTHER : HASH, tags: PROBE_TAG });
      if (endpoint.endsWith('/delete')) list = list.filter((t) => !options.body.includes(t.hash));
      if (endpoint.includes('/files')) return []; // never finds its file list
      return endpoint.includes('/info') ? list : 'Ok.';
    },
  };
  const probe = createAudioProbe({ qbt, ffprobe: 'ffprobe', scratchDir: dir, sleep: () => new Promise((r) => setTimeout(r, 1)) });
  const link = (/** @type {string} */ hash) => ({ target: `magnet:?xt=urn:btih:${hash}`, torrentFile: null, hash });
  const inList = async () => new Set(list.map((t) => t.hash));
  const wait = () => new Promise((r) => setTimeout(r, 20));
  const first = probe.probe(link(HASH), inList).catch((err) => err);
  const second = probe.probe(link(OTHER), inList).catch((err) => err);
  await wait();
  assert.deepEqual(list.map((t) => t.hash), [HASH]);

  await probe.aside(OTHER, async () => undefined);
  assert.deepEqual(list.map((t) => t.hash), [HASH], 'another torrent: the check goes on');

  // The second is a .torrent whose hash nobody knows yet: the first check stops, and the next one waits for the add.
  await probe.aside(undefined, async () => {
    assert.deepEqual(list, [], 'gone before the download is added');
    await wait();
    list.push({ hash: OTHER, tags: 'jarvis' });
  });
  assert.equal((await first).status, 409);
  assert.match((await second).message, /already in your downloads/);
  assert.deepEqual(list, [{ hash: OTHER, tags: 'jarvis' }]);

  list.push({ hash: HASH, tags: PROBE_TAG });
  await probe.removeLeftovers();
  assert.deepEqual(list.map((t) => t.tags), ['jarvis']);
  await assert.rejects(probe.probe(link(HASH), async () => { throw new Error('unreadable'); }), /unreadable/);
  assert.equal(list.length, 1, 'with no list to go by, nothing is added or removed');
});

test('audio check: a leftover makes way even when the link does not say its hash, and a torrent somebody added meanwhile keeps all its files', async () => {
  /** @type {{ hash: string, tags: string }[]} */
  let list = [{ hash: HASH, tags: PROBE_TAG }, { hash: 'ef'.repeat(20), tags: 'jarvis' }];
  /** @type {string[]} */
  const calls = [];
  const qbt = {
    call: async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
      calls.push(endpoint);
      if (endpoint.endsWith('/delete')) list = list.filter((t) => !options.body.includes(t.hash));
      if (endpoint.includes('/files')) return [{ name: 'a.mkv' }, { name: 'b.mkv' }];
      const hash = /hashes=(\w+)/.exec(endpoint)?.[1];
      return endpoint.includes('/info') ? list.filter((t) => (hash ? t.hash === hash : t.tags === PROBE_TAG)) : 'Ok.';
    },
  };
  const probe = createAudioProbe({ qbt, ffprobe: 'ffprobe', scratchDir: fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')), sleep: async () => undefined });
  await probe.aside(undefined, async () => assert.deepEqual(list.map((t) => t.tags), ['jarvis']));

  list = [{ hash: HASH, tags: 'jarvis' }]; // it came in just after the check looked
  await assert.rejects(probe.probe({ target: 'magnet:?', torrentFile: null, hash: HASH }, async () => new Set()), /already in your downloads/);
  assert.ok(!calls.some((c) => c.endsWith('/filePrio')));
  assert.equal(list.length, 1);
});
