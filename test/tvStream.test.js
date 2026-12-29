'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chooseStreams, convertArgs, createTvStream, listOf } = require('../src/tvStream');

const VIDEO = { index: 0, codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p10le' };
const INFO = { streams: [VIDEO, { index: 1, codec_type: 'audio' }], format: { duration: '100' } };

test('the English sound is chosen, not the commentary, and never a cover picture', () => {
  const chosen = chooseStreams({
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }, { ...VIDEO, index: 1 },
      { index: 2, codec_type: 'audio', tags: { language: 'fre' }, disposition: { default: 1 } },
      { index: 3, codec_type: 'audio', tags: { language: 'eng', title: 'Commentary by the cast' } },
      { index: 4, codec_type: 'audio', tags: { language: 'eng' } },
    ],
    format: { duration: '1300.5' },
  });
  assert.deepEqual(chosen, { video: 1, audio: 4, codec: 'hevc', format: 'yuv420p10le', hdr: false, seconds: 1300.5 });
  assert.equal(chooseStreams({ streams: [] }), null);
});

test('what the chip cannot read is read by the processor and handed over', () => {
  const job = { file: '/a b.mkv', offset: 30, device: '/dev/x', height: 720, kbits: 4000, dir: '/out' };
  const source = { video: 0, audio: null, codec: 'hevc', format: 'yuv420p', hdr: false, seconds: 10 };
  const chip = convertArgs({ ...job, source });
  assert.ok(chip.includes('-hwaccel') && chip.includes('/a b.mkv') && !chip.includes('0:null'));
  const both = convertArgs({ ...job, source: { ...source, codec: 'av1' } });
  assert.ok(!both.includes('-hwaccel') && both.some((a) => a.includes('hwupload')));
});

test('the list holds the whole rest of the program at once', () => {
  const list = listOf(5);
  assert.deepEqual(list.match(/^\d+\.ts$/gm), ['00000.ts', '00001.ts', '00002.ts']);
  assert.match(list, /PLAYLIST-TYPE:VOD/);
  assert.match(list, /#EXTINF:1\.000,\n00002\.ts\n#EXT-X-ENDLIST/);
  assert.equal(listOf(4.2).match(/\.ts/g)?.length, 2, 'no piece for a blink');
});

/** A converter that makes pieces when the test says so. @param {{ info?: object, works?: boolean }} [options] */
function setUp({ info = INFO, works = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tvstream-'));
  const devices = path.join(root, 'dri');
  fs.mkdirSync(devices);
  fs.writeFileSync(path.join(devices, 'renderD128'), '');
  const child = Object.assign(new EventEmitter(), { signals: /** @type {string[]} */ ([]), stderr: null, kill: (/** @type {string} */ s) => { child.signals.push(s); if (s === 'SIGKILL') setImmediate(() => child.emit('close', null)); } });
  const dir = path.join(root, 'out');
  const make = (/** @type {number} */ n) => fs.writeFileSync(path.join(dir, 'one', `${String(n).padStart(5, '0')}.ts`), String(n));
  const stream = createTvStream({
    ffmpeg: '/x/ffmpeg', dir, devices,
    runTool: async (exe) => { if (exe.endsWith('ffprobe')) return JSON.stringify(info); if (!works) throw new Error('no chip'); return ''; },
    launch: /** @type {any} */ (() => { setImmediate(() => make(0)); return child; }),
  });
  return { root, dir, child, make, stream, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const JOB = { id: 'one', file: '/show.mkv', offset: 20, height: 720, kbits: 4000 };

test('a piece is waited for, and closing takes everything away', async () => {
  const { dir, child, make, stream, done } = setUp();
  try {
    const open = await stream.open(JOB);
    assert.ok(open);
    assert.equal(open.list, listOf(80));
    setTimeout(() => make(3), 150);
    assert.equal(fs.readFileSync(await open.piece('00003.ts'), 'utf8'), '3');
    await open.close();
    assert.deepEqual(child.signals, ['SIGKILL']);
    assert.ok(!fs.existsSync(path.join(dir, 'one')));
  } finally { done(); }
});

test('converting rests when enough is ready and goes on when it is needed', async () => {
  const { child, make, stream, done } = setUp();
  try {
    const open = await stream.open(JOB);
    for (let i = 1; i <= 60; i++) make(i);
    await new Promise((resolve) => { setTimeout(resolve, 1200); });
    assert.deepEqual(child.signals, ['SIGSTOP']);
    await open?.piece('00031.ts');
    assert.deepEqual(child.signals, ['SIGSTOP', 'SIGCONT']);
    await open?.close();
  } finally { done(); }
});

test('Plex is asked when there is no chip, when the colours are HDR, and when converting fails', async () => {
  for (const options of [{ works: false }, { info: { ...INFO, streams: [{ ...VIDEO, color_transfer: 'smpte2084' }] } }, { info: {} }]) {
    const { stream, done } = setUp(options);
    try { assert.equal(await stream.open(JOB), null); } finally { done(); }
  }
  const { root, done } = setUp();
  const failing = Object.assign(new EventEmitter(), { stderr: null, kill() {} });
  const stream = createTvStream({
    ffmpeg: '/x/ffmpeg', dir: path.join(root, 'out'), devices: path.join(root, 'dri'), runTool: async (exe) => (exe.endsWith('ffprobe') ? JSON.stringify(INFO) : ''),
    launch: /** @type {any} */ (() => { setImmediate(() => failing.emit('close', 1)); return failing; }),
  });
  try { assert.equal(await stream.open(JOB), null); } finally { done(); }
});
