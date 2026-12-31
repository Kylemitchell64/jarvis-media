'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createCaptions, labelOf, readTracks } = require('../src/captions');
const { findFfmpeg } = require('../src/adbreaks');
const { createShare } = require('../src/share');
const { startApp, json } = require('./helpers');

const ffmpeg = findFfmpeg() || (spawnSync('ffmpeg', ['-version']).status === 0 ? 'ffmpeg' : null);
const needsFfmpeg = ffmpeg ? false : 'ffmpeg is not installed';
const HOUR = 60 * 60 * 1000;

const srt = (/** @type {string[]} */ ...texts) => texts.map((t, i) => `${i + 1}\n00:00:0${i},100 --> 00:00:0${i},900\n${t}\n`).join('\n');
const NOISY = srt('[door slams]', 'Come in.', '(sighs) Sit down.');
const CLEAN = '2\n00:00:01,100 --> 00:00:01,900\nCome in.\n\n3\n00:00:02,100 --> 00:00:02,900\nSit down.\n';
const TRACK = { index: 2, codec: 'subrip', english: true, language: 'eng', forced: false, sdh: false };

/** A library with one film in it, and a caption job for it. @param {import('node:test').TestContext} t @param {Partial<Parameters<typeof createCaptions>[0]>} [options] */
function library(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-captions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'Movies');
  const folder = path.join(root, 'Film (2001)');
  fs.mkdirSync(folder, { recursive: true });
  const video = path.join(folder, 'Film.mkv');
  fs.writeFileSync(video, 'video');
  const state = { on: true, idle: true, clock: 1e12, reads: 0, torrents: /** @type {any[]} */ ([]), scans: /** @type {string[]} */ ([]), files: [video], track: NOISY };
  const deps = {
    enabled: () => state.on, idle: async () => state.idle, downloads: async () => state.torrents, roots: async () => [root],
    libraries: async () => [{ roots: [root], items: state.files.map((file) => ({ Media: [{ Part: [{ file }] }] })) }],
    scanFolder: async (/** @type {string} */ f) => { state.scans.push(f); }, ffmpeg: 'ffmpeg', now: () => state.clock, lookMs: 5,
    sleep: (/** @type {number} */ ms) => new Promise((resolve) => { setTimeout(resolve, Math.min(ms, 5)); }),
    dataFile: path.join(dir, 'captions.json'), workDir: path.join(dir, 'work'),
    tracksOf: async () => [TRACK],
    run: async (/** @type {string} */ _exe, /** @type {string[]} */ args) => {
      state.reads += 1;
      fs.writeFileSync(args[args.length - 1], state.track);
      return '';
    },
    ...options,
  };
  const make = () => createCaptions(deps);
  const read = (/** @type {string} */ name) => fs.readFileSync(path.join(folder, name), 'utf8');
  const put = (/** @type {string} */ name, /** @type {string} */ text) => fs.writeFileSync(path.join(folder, name), text);
  const names = () => fs.readdirSync(folder).sort();
  let job = make();
  /** An hour later. */
  const pass = async () => { state.clock += HOUR; await job.check(); };
  return { dir, root, folder, video, state, read, put, names, pass, job: () => job, restart: () => { job = make(); } };
}

test('captions: the language in a file name', () => {
  const of = (/** @type {string} */ name) => labelOf(name, 'Film.2001');
  assert.deepEqual(of('Film.2001.srt'), { language: 'none', forced: false });
  for (const n of ['en', 'eng', 'English', 'en-US', 'en.sdh', 'en.hi']) assert.equal(of(`Film.2001.${n}.srt`).language, 'english', n);
  assert.deepEqual(of('Film.2001.en.forced.srt'), { language: 'english', forced: true });
  assert.equal(of('Film.2001.sdh.srt').language, 'none');
  for (const n of ['es', 'hi', 'Extended.en', 'fr.sdh']) assert.equal(of(`Film.2001.${n}.srt`).language, 'other', n);
});

test('captions: a file beside the video is cleaned once, its original kept, and stays as the owner puts it back', async (t) => {
  const lib = library(t);
  lib.put('Film.en.srt', NOISY);
  lib.put('Film.es.srt', NOISY);
  lib.put('Other.en.srt', NOISY);
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), CLEAN);
  assert.equal(lib.read('Film.en.srt.jarvis-original'), NOISY);
  assert.equal(lib.read('Film.es.srt'), NOISY, 'another language');
  assert.equal(lib.read('Other.en.srt'), NOISY, 'of another video');
  assert.equal(lib.state.reads, 0, 'the video has English captions already');
  assert.deepEqual(lib.state.scans, [lib.folder]);
  assert.match(await lib.job().status(), /^1 cleaned · up to date/);

  const before = fs.statSync(path.join(lib.folder, 'Film.en.srt')).mtimeMs;
  lib.restart();
  await lib.pass();
  assert.equal(fs.statSync(path.join(lib.folder, 'Film.en.srt')).mtimeMs, before);
  assert.equal(lib.state.scans.length, 1);

  fs.renameSync(path.join(lib.folder, 'Film.en.srt.jarvis-original'), path.join(lib.folder, 'Film.en.srt'));
  await lib.pass();
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), NOISY, 'the owner wants it as it was');

  const other = srt('[phone rings]', 'Another one.');
  lib.put('Film.en.srt.jarvis-original', 'an earlier one');
  lib.put('Film.en.srt', other);
  await lib.pass();
  assert.equal(lib.read('Film.en.srt.jarvis-original'), 'an earlier one');
  assert.equal(lib.read('Film.en.srt.jarvis-original-2'), other);
});

test('captions: nothing happens while it is off, somebody watches, or nobody can tell', async (t) => {
  let answer = async () => true;
  const lib = library(t, { idle: () => answer() });
  lib.put('Film.en.srt', NOISY);
  lib.state.on = false;
  await lib.pass();
  assert.equal(await lib.job().status(), '');
  lib.state.on = true;
  answer = async () => false;
  await lib.pass();
  assert.match(await lib.job().status(), /waiting until nobody is watching/);
  answer = async () => { throw new Error('Plex is down'); };
  await lib.pass();
  assert.deepEqual(lib.names(), ['Film.en.srt', 'Film.mkv']);
  assert.equal(lib.read('Film.en.srt'), NOISY);
  answer = async () => true;
  await lib.job().check();
  assert.equal(lib.read('Film.en.srt'), CLEAN, 'without waiting another hour');
});

test('captions: what qBittorrent still has is not changed, and an unfinished download not read', async (t) => {
  const lib = library(t);
  lib.put('Film.en.srt', NOISY);
  lib.state.torrents = [{ content_path: lib.folder, progress: 1 }];
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), NOISY);
  fs.rmSync(path.join(lib.folder, 'Film.en.srt'));
  lib.state.torrents[0].progress = 0.5;
  await lib.pass();
  assert.equal(lib.state.reads, 0);
  lib.state.torrents[0].progress = 1;
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), CLEAN, 'a new file harms no download');
});

test('captions: a magnet that does not know its files yet holds nothing up', async (t) => {
  const lib = library(t);
  lib.put('Film.en.srt', NOISY);
  lib.state.torrents = [{ content_path: '', save_path: lib.root, progress: 0 }];
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), CLEAN);
});

const TALK = srt('[door slams]', 'What do you want?', 'I want the key.');
const SPANISH = srt('[portazo]', '¿Qué quieres?', 'Quiero la llave.');

test('captions: a file with no language in its name is cleaned only when it is English', async (t) => {
  const lib = library(t, { tracksOf: async () => [] });
  lib.put('Film.srt', SPANISH);
  await lib.pass();
  assert.equal(lib.read('Film.srt'), SPANISH);
  assert.match(await lib.job().status(), /1 skipped: no language is stated/);
  lib.put('Film.srt', TALK);
  await lib.pass();
  assert.doesNotMatch(lib.read('Film.srt'), /slams/);
  assert.match(await lib.job().status(), /^1 cleaned · up to date/);
});

test('captions: a track with no language is used when it is the only one and English, and read once', async (t) => {
  const untagged = { ...TRACK, english: false, language: 'und' };
  let tracks = [untagged];
  let probes = 0;
  const lib = library(t, { tracksOf: async () => { probes += 1; return tracks; } });
  lib.state.track = SPANISH;
  await lib.pass();
  lib.restart();
  await lib.pass();
  assert.deepEqual([probes, lib.state.reads], [1, 1]);
  assert.deepEqual(lib.names(), ['Film.mkv']);
  assert.match(await lib.job().status(), /1 skipped: no language is stated/);
  lib.state.track = TALK;
  lib.put('Film.mkv', 'another video');
  await lib.pass();
  assert.match(lib.read('Film.en.srt'), /What do you want/);
  assert.doesNotMatch(lib.read('Film.en.srt'), /slams/);
  tracks = [untagged, { ...untagged, index: 3 }];
  lib.put('Film.mkv', 'a third video');
  await lib.pass();
  await lib.pass();
  assert.deepEqual([probes, lib.state.reads], [3, 2], 'which of several it is cannot be told');
  assert.deepEqual(lib.names(), ['Film.mkv']);
  assert.match(await lib.job().status(), /1 skipped: no language is stated/);
});

test('captions: a track in the video becomes a file beside it, read once, and follows the video', async (t) => {
  const lib = library(t);
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), CLEAN);
  assert.equal(lib.read('Film.mkv'), 'video');
  assert.deepEqual(lib.names(), ['Film.en.srt', 'Film.mkv']);
  lib.restart();
  await lib.pass();
  assert.equal(lib.state.reads, 1);
  // The owner does not want it.
  fs.rmSync(path.join(lib.folder, 'Film.en.srt'));
  await lib.pass();
  assert.deepEqual(lib.names(), ['Film.mkv']);
  // A better version of the film takes its place.
  lib.put('Film.mkv', 'another video');
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), CLEAN);
  lib.state.track = srt('Only talk.', 'All of it.');
  lib.put('Film.mkv', 'a third video');
  await lib.pass();
  assert.deepEqual(lib.names(), ['Film.mkv'], 'its captions were of the version before');
  assert.equal(lib.state.reads, 3);
});

test('captions: never over a file that Jarvis did not make', async (t) => {
  const lib = library(t, {
    run: async (_exe, args) => {
      fs.writeFileSync(args[args.length - 1], NOISY);
      lib.put('Film.en.srt', 'put there meanwhile');
      return '';
    },
  });
  lib.put('Film.en.forced.srt', srt('Sign.'));
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), 'put there meanwhile');
  assert.equal(lib.read('Film.en.forced.srt'), srt('Sign.'));
});

test('captions: the full plain track is taken; pictures and other languages are left', async (t) => {
  let tracks = [{ ...TRACK, index: 3, sdh: true }, { ...TRACK, index: 4 }, { ...TRACK, index: 5, forced: true }, { ...TRACK, index: 6, english: false, language: 'spa' }];
  /** @type {string[]} */
  let asked = [];
  let texts = [srt('Come in.', 'Sit.', 'Go.'), NOISY];
  const lib = library(t, {
    tracksOf: async () => tracks,
    run: async (_exe, args) => {
      asked = args.filter((_a, i) => args[i - 1] === '-map');
      // Each output ends with "-f", its kind, and the file.
      args.forEach((a, i) => { if (args[i - 2] === '-f') fs.writeFileSync(a, texts[Number(path.parse(a).name)]); });
      return '';
    },
  });
  const run = async (/** @type {string} */ video) => { lib.put('Film.mkv', video); await lib.pass(); };
  await run('1');
  assert.deepEqual(asked, ['0:4', '0:3']);
  assert.deepEqual(lib.names(), ['Film.mkv'], 'there is a plain track to choose');
  texts = [srt('Sign.'), NOISY];
  await run('22');
  assert.equal(lib.read('Film.en.srt'), CLEAN, 'the plain one is only for signs');
  tracks = [{ ...TRACK, codec: 'hdmv_pgs_subtitle' }];
  await run('333');
  assert.deepEqual(lib.names(), ['Film.mkv']);
  assert.match(await lib.job().status(), /1 skipped: their captions are pictures/);
});

test('captions: somebody starts to watch while a video is read: it stops, leaves nothing, and begins again later', async (t) => {
  let stopped = 0;
  const lib = library(t, {
    run: (_exe, args, { signal } = {}) => new Promise((_resolve, reject) => {
      fs.writeFileSync(args[args.length - 1], 'half');
      lib.state.idle = false;
      signal?.addEventListener('abort', () => { stopped += 1; reject(new Error('cancelled')); });
    }),
  });
  await lib.pass();
  assert.equal(stopped, 1);
  assert.deepEqual(lib.names(), ['Film.mkv']);
  assert.equal(fs.existsSync(path.join(lib.dir, 'work')), false);
  assert.match(await lib.job().status(), /^0 cleaned · waiting/);
  lib.state.idle = true;
  await lib.job().check();
  assert.equal(stopped, 2, 'not written down as done');
});

test('captions: a new download comes before the older titles still to be done, and those follow', async (t) => {
  /** @type {string[]} */
  const order = [];
  /** @type {any[]} */
  const items = [];
  const lib = library(t, {
    libraries: async () => [{ roots: [lib.root], items: [...items] }],
    run: async (_exe, args) => {
      const name = path.basename(args[args.indexOf('-i') + 1]);
      order.push(name);
      fs.writeFileSync(args[args.length - 1], NOISY);
      if (name === 'Old3.mkv') {
        add('New.mkv', 9);
        lib.job().wake();
        lib.state.clock += 60 * 1000;
        lib.job().wake();
      }
      lib.state.clock += 60 * 1000;
      return '';
    },
  });
  const add = (/** @type {string} */ name, /** @type {number} */ addedAt) => {
    lib.put(name, name);
    items.push({ addedAt, Media: [{ Part: [{ file: path.join(lib.folder, name) }] }] });
  };
  for (const n of [1, 2, 3]) add(`Old${n}.mkv`, n);
  await lib.pass();
  assert.deepEqual(order, ['Old3.mkv', 'New.mkv', 'Old2.mkv', 'Old1.mkv']);
  assert.match(await lib.job().status(), /^4 cleaned · up to date/);
});

test('captions: new rules that find nothing more leave a file Jarvis wrote its own', async (t) => {
  const lib = library(t);
  const second = path.join(lib.folder, 'Second.mkv');
  lib.put('Second.mkv', 'x');
  lib.state.files.push(second);
  lib.put('Film.en.srt', NOISY);
  await lib.pass();
  const dataFile = path.join(lib.dir, 'captions.json');
  const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  for (const e of Object.values(data.items)) if (e.ours) e.rules = 0;
  fs.writeFileSync(dataFile, JSON.stringify(data));
  lib.restart();
  await lib.pass();
  assert.match(await lib.job().status(), /^2 cleaned · up to date/);
  fs.renameSync(path.join(lib.folder, 'Film.en.srt.jarvis-original'), path.join(lib.folder, 'Film.en.srt'));
  await lib.pass();
  assert.equal(lib.read('Film.en.srt'), NOISY, 'the owner put it back');
  fs.rmSync(second);
  await lib.job().deleted([second]);
  assert.deepEqual(lib.names(), ['Film.en.srt', 'Film.mkv']);
});

test('captions: a deleted title is no longer counted', async (t) => {
  const lib = library(t, { tracksOf: async () => [{ ...TRACK, codec: 'hdmv_pgs_subtitle' }] });
  await lib.pass();
  assert.match(await lib.job().status(), /1 skipped/);
  fs.rmSync(lib.video);
  await lib.job().deleted([lib.video]);
  assert.match(await lib.job().status(), /^0 cleaned · up to date/);
  lib.restart();
  assert.match(await lib.job().status(), /^0 cleaned · up to date/);
});

test('captions: a file that fails is left alone for a day', async (t) => {
  let tries = 0;
  const lib = library(t, { tracksOf: async () => { tries += 1; throw new Error('damaged'); } });
  await lib.pass();
  await lib.pass();
  assert.equal(tries, 1);
  assert.match(await lib.job().status(), /1 could not be read/);
  lib.state.clock += 24 * HOUR;
  await lib.pass();
  assert.equal(tries, 2);
});

test('captions: another computer\'s files are not touched', async (t) => {
  const lib = library(t);
  lib.state.files = ['/mnt/jarvis/laptop/tv/Show/a.mkv'];
  await lib.pass();
  assert.equal(lib.state.reads, 0);
});

test('captions: after a delete the originals and made files go, with the folder; others\' files stay', async (t) => {
  const lib = library(t);
  lib.put('Film.en.srt', NOISY);
  const second = path.join(lib.folder, 'Second.mkv');
  fs.writeFileSync(second, 'x');
  lib.state.files.push(second);
  await lib.pass();
  assert.deepEqual(lib.names(), ['Film.en.srt', 'Film.en.srt.jarvis-original', 'Film.mkv', 'Second.en.srt', 'Second.mkv']);
  fs.rmSync(lib.video);
  await lib.job().deleted([lib.video]);
  assert.deepEqual(lib.names(), ['Second.en.srt', 'Second.mkv']);
  lib.put('Second.es.srt', NOISY);
  fs.rmSync(second);
  await lib.job().deleted([lib.folder]);
  assert.deepEqual(lib.names(), ['Second.es.srt'], 'not made by Jarvis');
  fs.rmSync(path.join(lib.folder, 'Second.es.srt'));
  await lib.job().deleted([lib.folder]);
  assert.equal(fs.existsSync(lib.folder), false);
  assert.ok(fs.existsSync(lib.root));
  await lib.job().deleted([lib.root, path.join(lib.root, 'gone.mkv'), '/', '']);
  assert.ok(fs.existsSync(lib.root), 'never the library itself');
});

test('captions: a kept original is not shared, and goes with its video', async (t) => {
  const lib = library(t);
  lib.put('Film.en.srt', NOISY);
  await lib.pass();
  let clock = 0;
  const share = createShare({ sections: async () => [{ type: 'movie', paths: [lib.root] }], now: () => clock });
  assert.deepEqual((await share.list(['movies', 'Film (2001)'])).map((e) => e.name).sort(), ['Film.en.srt', 'Film.mkv']);
  assert.equal(share.inUse(), false);
  const done = share.read();
  assert.equal(share.inUse(), true);
  done();
  assert.equal(share.inUse(), true, 'the next piece is asked for in a moment');
  clock += HOUR;
  assert.equal(share.inUse(), false);
  await share.remove([['movies', 'Film (2001)', 'Film.mkv']]);
  assert.equal(fs.existsSync(lib.folder), false);
});

test('captions: real videos, each kind of text track', { skip: needsFfmpeg }, async (t) => {
  const lib = library(t, { ffmpeg: String(ffmpeg), run: undefined, tracksOf: undefined });
  const source = path.join(lib.dir, 'in.srt');
  fs.writeFileSync(source, NOISY);
  const make = (/** @type {string} */ name, /** @type {string[]} */ ...codec) => {
    const file = path.join(lib.folder, name);
    const made = spawnSync(String(ffmpeg), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=size=64x64:rate=5:duration=4', '-i', source, '-map', '0:v', '-map', '1:s', '-c:v', 'mpeg4', ...codec, file]);
    assert.equal(made.status, 0, String(made.stderr));
    return file;
  };
  lib.state.files = [
    make('Film.mkv', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng'), make('Styled.mkv', '-c:s', 'ass', '-metadata:s:s:0', 'language=eng'),
    make('Phone.mp4', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng'), make('Foreign.mkv', '-c:s', 'srt', '-metadata:s:s:0', 'language=spa'),
    make('Titled.mkv', '-c:s', 'srt', '-metadata:s:s:0', 'title=English'),
  ];
  const before = lib.state.files.map((f) => fs.readFileSync(f));
  await lib.pass();
  assert.deepEqual(lib.names(), ['Film.en.srt', 'Film.mkv', 'Foreign.mkv', 'Phone.en.srt', 'Phone.mp4', 'Styled.en.ass', 'Styled.mkv', 'Titled.en.srt', 'Titled.mkv']);
  for (const name of ['Film.en.srt', 'Phone.en.srt', 'Styled.en.ass', 'Titled.en.srt']) {
    assert.match(lib.read(name), /Come in\.[^]*Sit down\./, name);
    assert.doesNotMatch(lib.read(name), /slams|sighs/, name);
  }
  assert.equal(lib.read('Film.en.srt').trim(), CLEAN.trim());
  assert.deepEqual(lib.state.files.map((f) => fs.readFileSync(f)), before, 'the videos are as they were');
  assert.equal((await readTracks(String(ffmpeg), lib.state.files[3]))[0].language, 'spa');
});

test('captions: a video with long gaps between its captions is read far faster than it plays', { skip: needsFfmpeg }, async (t) => {
  const lib = library(t, { ffmpeg: String(ffmpeg), run: undefined, tracksOf: undefined });
  const source = path.join(lib.dir, 'in.srt');
  const at = (/** @type {number} */ s) => `00:00:${String(s).padStart(2, '0')},000`;
  fs.writeFileSync(source, Array.from({ length: 12 }, (_, i) => `${i + 1}\n${at(i * 5)} --> ${at(i * 5 + 1)}\n${i ? 'Come in.' : '[door slams]'}\n`).join('\n'));
  const made = spawnSync(String(ffmpeg), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=size=64x64:rate=5:duration=60', '-i', source, '-map', '0:v', '-map', '1:s', '-c:v', 'mpeg4', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', lib.video]);
  assert.equal(made.status, 0, String(made.stderr));
  const started = performance.now();
  await lib.pass();
  const seconds = (performance.now() - started) / 1000;
  assert.equal(lib.read('Film.en.srt').match(/Come in\./g)?.length, 11);
  // ffmpeg 8 needs half a minute when it is told to keep a pace. A slow machine needs a second or two.
  assert.ok(seconds < 10, `a minute of video took ${seconds.toFixed(1)}s`);
});

test('captions: the switch is off by default, checked, and kept in the settings', async (t) => {
  const app = await startApp({ upstream: () => json({}) });
  t.after(app.close);
  const before = await app.api('/api/settings');
  assert.deepEqual([before.data.cleanCaptions, before.data.captionStatus], [false, '']);
  assert.equal((await app.api('/api/settings', { method: 'PUT', body: { cleanCaptions: 1 } })).status, 400);
  assert.equal((await app.api('/api/settings', { method: 'PUT', body: { cleanCaptions: true } })).data.cleanCaptions, true);
  assert.match((await app.api('/api/settings')).data.captionStatus, /^0 cleaned/);
  const on = await startApp({ env: { CLEAN_CAPTIONS: 'true' } });
  t.after(on.close);
  assert.equal((await on.api('/api/settings')).data.cleanCaptions, true);
});
