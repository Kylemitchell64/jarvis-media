'use strict';
/* global document */

/**
 * Makes the joke commercials for Live TV from scripts/ads.json.
 *
 *   node scripts/make-ads.js --python <python with kokoro-onnx> --voices <folder> [--out data/ads] [--only <id>,<id>] [--force]
 *
 * Everything happens on this computer. Kokoro (https://github.com/thewh1teagle/kokoro-onnx)
 * speaks; the folder holds its files kokoro-v1.0.onnx and voices-v1.0.bin. A
 * browser draws the pictures (scripts/ad-styles.js), set by JARVIS_BROWSER_CHANNEL
 * as for the browser tests, and the ffmpeg that Jellyfin brings puts it together.
 *
 * An ad that exists is left alone unless --force is given. The finished files
 * can be copied to data/ads on another computer.
 */

const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { chromium } = require('playwright-core');
const { findFfmpeg } = require('../src/adbreaks');
const { FINISHES, RATE, STYLES, music, page } = require('./ad-styles');

const FPS = 24;
const VOICE_STARTS = 0.7;
/** After the last word. */
const TAIL = 1.3;
const SHORTEST = 10;
const LONGEST = 30;

const SPEAK = `
import sys, soundfile
from kokoro_onnx import Kokoro
folder, voice, pace, text, out = sys.argv[1:]
speaker = Kokoro(folder + '/kokoro-v1.0.onnx', folder + '/voices-v1.0.bin')
sound, rate = speaker.create(open(text, encoding='utf-8').read(), voice=voice, speed=float(pace), lang='en-gb' if voice[0] == 'b' else 'en-us')
soundfile.write(out, sound, rate)
`;

/** @typedef {import('./ad-styles').Ad} Ad */

/** @param {Float32Array} samples @param {string} file */
function writeWav(samples, file) {
  const loudest = samples.reduce((max, v) => Math.max(max, Math.abs(v)), 0.01);
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + samples.length * 2, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(RATE, 24);
  data.writeUInt32LE(RATE * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((v, i) => data.writeInt16LE(Math.round((v / loudest) * 30000), 44 + i * 2));
  fs.writeFileSync(file, data);
}

/**
 * One picture after the other, each with every animation set to its moment.
 * @param {import('playwright-core').Page} tab @param {Ad} ad @param {number} seconds @param {(picture: Buffer) => Promise<unknown>} give
 */
async function draw(tab, ad, seconds, give) {
  const [width, height] = STYLES[ad.style].size || [1280, 720];
  await tab.setViewportSize({ width, height });
  await tab.setContent(page(ad, seconds));
  await tab.evaluate(() => document.fonts.ready);
  for (let i = 0; i < seconds * FPS; i++) {
    await tab.evaluate((ms) => { for (const a of document.getAnimations()) { a.pause(); a.currentTime = ms; } }, (i * 1000) / FPS);
    await give(await tab.screenshot({ type: 'jpeg', quality: 92 }));
  }
}

/** @param {Ad} ad @param {{ ffmpeg: string, python: string, voices: string, tab: import('playwright-core').Page }} tools @param {string} target */
async function make(ad, { ffmpeg, python, voices, tab }, target) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ad-'));
  try {
    const at = (/** @type {string} */ name) => path.join(dir, name);
    fs.writeFileSync(at('say.txt'), ad.say);
    fs.writeFileSync(at('speak.py'), SPEAK);
    execFileSync(python, [at('speak.py'), voices, ad.voice, String(ad.pace || 1), at('say.txt'), at('voice.wav')], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const spoken = Number(execFileSync(ffmpeg.replace(/ffmpeg(?=(\.exe)?$)/, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', at('voice.wav')], { windowsHide: true }));
    // Whole steps of five seconds, so that a break can be filled.
    const seconds = Math.max(SHORTEST, Math.ceil((spoken + VOICE_STARTS + TAIL) / 5) * 5);
    if (seconds > LONGEST) throw new Error(`${ad.id} has too much to say: ${Math.round(spoken)} seconds.`);
    writeWav(music(STYLES[ad.style].music, seconds, [...ad.id].reduce((sum, c) => sum * 31 % 65521 + c.charCodeAt(0), 7)), at('music.wav'));

    const sound = `[1:a]aresample=48000,highpass=f=90,adelay=${VOICE_STARTS * 1000}:all=1,apad,asplit[v][key];[2:a]aresample=48000,volume=0.5[m];`
      + '[m][key]sidechaincompress=threshold=0.03:ratio=8:release=350[bed];[v][bed]amix=inputs=2:duration=shortest:normalize=0,loudnorm=I=-20:TP=-2,'
      + `aresample=48000,aformat=channel_layouts=stereo,afade=t=out:st=${seconds - 0.5}:d=0.5[a]`;
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(FPS), '-i', 'pipe:0', '-i', at('voice.wav'), '-i', at('music.wav'),
      '-filter_complex', `[0:v]${FINISHES[STYLES[ad.style].finish]},fade=t=in:d=0.2,fade=t=out:st=${seconds - 0.3}:d=0.3,scale=in_range=pc:out_range=tv,format=yuv420p[p];${sound}`,
      '-map', '[p]', '-map', '[a]', '-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-maxrate', '2500k', '-bufsize', '5000k', '-g', '48',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', at('ad.mp4'),
    ], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true });
    const done = once(child, 'close');
    await draw(tab, ad, seconds, async (picture) => { if (!child.stdin.write(picture)) await once(child.stdin, 'drain'); });
    child.stdin.end();
    const [code] = await done;
    if (code !== 0) throw new Error(`ffmpeg could not make ${ad.id}.`);
    fs.copyFileSync(at('ad.mp4'), target);
    return seconds;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: 'string', default: path.join(__dirname, '..', 'data', 'ads') }, only: { type: 'string' }, force: { type: 'boolean', default: false }, python: { type: 'string' }, voices: { type: 'string' } } });
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error('ffmpeg was not found. It comes with Jellyfin.');
  if (!values.python || !values.voices) throw new Error('Give --python and --voices; the top of this file says what they are.');
  const out = path.resolve(String(values.out));
  fs.mkdirSync(out, { recursive: true });
  /** @type {Ad[]} */
  const ads = JSON.parse(fs.readFileSync(path.join(__dirname, 'ads.json'), 'utf8'));
  const only = values.only?.split(',');
  const browser = await chromium.launch({ channel: process.env.JARVIS_BROWSER_CHANNEL || 'chrome' });
  try {
    const tab = await browser.newPage();
    for (const ad of ads.filter((a) => !only || only.includes(a.id))) {
      const target = path.join(out, `${ad.id}.mp4`);
      if (fs.existsSync(target) && !values.force) { console.log(`kept  ${ad.id}`); continue; }
      const seconds = await make(ad, { ffmpeg, python: String(values.python), voices: String(values.voices), tab }, target);
      console.log(`made  ${ad.id}  ${seconds} s  ${(fs.statSync(target).size / 1e6).toFixed(2)} MB`);
    }
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; });
}
