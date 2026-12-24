'use strict';

/**
 * Makes the joke commercials for Live TV from scripts/ads.json.
 *
 *   node scripts/make-ads.js [--out data/ads] [--only <id>] [--force]
 *
 * Everything happens on this PC: the voice is the one built into Windows, and
 * the picture and music come from the ffmpeg that Jellyfin brings. An ad that
 * exists is left alone unless --force is given. Copy the finished files to
 * data/ads on a Linux computer, which has no such voice.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { findFfmpeg } = require('../src/adbreaks');

/** Live TV fills its breaks in steps of this length (src/ads.js). */
const SECONDS = 15;
const VOICE_STARTS = 0.6;
const FONTS = { big: 'impact.ttf', text: 'arialbd.ttf' };

const SPEAK = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'en*' })
if (-not $voices.Count) { throw 'Windows has no English voice installed' }
$s.SelectVoice($voices[[int]$env:AD_VOICE % $voices.Count].VoiceInfo.Name)
$s.Rate = 2
$s.SetOutputToWaveFile($env:AD_OUT)
$s.Speak([IO.File]::ReadAllText($env:AD_TEXT))
$s.Dispose()
`;

/** @typedef {{ id: string, voice: number, colors: string[], title: string, line: string, price: string, small: string, say: string }} Ad */

/**
 * The picture: a moving two-colour background, the name sliding in, then the
 * line and a blinking price, all worn down to an old tape: 4:3, soft, colours
 * out of place, noise and dark lines.
 * @param {Ad} ad
 */
function picture(ad) {
  /** @param {string} file @param {string} font @param {number} size @param {string} rest */
  const text = (file, font, size, rest) => `drawtext=expansion=none:fontfile=${font}:textfile=${file}:fontsize=${size}:borderw=${Math.ceil(size / 14)}:bordercolor=black:${rest}`;
  // Long names get smaller letters, so they stay inside the picture.
  const nameSize = Math.min(92, Math.floor(1150 / ad.title.length));
  return [
    text('title.txt', FONTS.big, nameSize, "fontcolor=white:y=110:x='if(lt(t,0.5),-tw+(tw+(W-tw)/2)*t/0.5,(W-tw)/2)'"),
    text('line.txt', FONTS.text, 32, "fontcolor=yellow:x=(W-tw)/2:y=245:enable='gte(t,2.5)'"),
    text('price.txt', FONTS.big, 50, `fontcolor=white:x=(W-tw)/2:y=325+4*sin(6*t):enable='gte(t,7)*lt(mod(t,0.8),0.6)'`),
    text('small.txt', FONTS.text, 16, "fontcolor=white:x=(W-tw)/2:y=445:enable='gte(t,9)'"),
    'chromashift=cbh=4:crh=-4', 'gblur=sigma=0.9:sigmaV=0.3', 'eq=saturation=1.35:contrast=1.08',
    'noise=alls=14:allf=t', 'drawgrid=w=0:h=4:t=1:c=black@0.18',
    `fade=t=in:d=0.25,fade=t=out:st=${SECONDS - 0.3}:d=0.3`, 'format=yuv420p',
  ].join(',');
}

/** A cheerful four-chord tune, two notes at a time. */
function music() {
  const notes = [[262, 330, 392], [220, 262, 330], [175, 220, 262], [196, 247, 294]];
  const chord = `floor(mod(t,8)/2)`;
  const step = 'mod(floor(t*4),3)';
  const pick = notes.map((n, c) => n.map((hz, s) => `eq(${chord},${c})*eq(${step},${s})*sin(2*PI*${hz * 2}*t)`).join('+')).join('+');
  const bass = notes.map((n, c) => `eq(${chord},${c})*sin(PI*${n[0]}*t)`).join('+');
  return `aevalsrc='0.10*exp(-6*mod(t,0.25))*(${pick})+0.12*(${bass})':s=44100:d=${SECONDS}`;
}

/** @param {Ad} ad @param {string} ffmpeg @param {string} target */
function make(ad, ffmpeg, target) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ad-'));
  try {
    for (const key of /** @type {const} */ (['title', 'line', 'price', 'small', 'say'])) fs.writeFileSync(path.join(dir, `${key}.txt`), ad[key]);
    // Beside the texts, so that no Windows path has to be escaped for ffmpeg.
    for (const font of Object.values(FONTS)) fs.copyFileSync(path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', font), path.join(dir, font));
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SPEAK], {
      env: { ...process.env, AD_VOICE: String(ad.voice), AD_OUT: path.join(dir, 'voice.wav'), AD_TEXT: path.join(dir, 'say.txt') }, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
    });
    const sound = `[1:a]aresample=44100,highpass=f=180,lowpass=f=5200,adelay=${VOICE_STARTS * 1000}:all=1,apad,asplit[v][key];`
      + `[2:a]aformat=channel_layouts=mono[m];[m][key]sidechaincompress=threshold=0.03:ratio=6:release=400[bed];`
      + `[v][bed]amix=inputs=2:duration=shortest:normalize=0,loudnorm=I=-20:TP=-2,aformat=sample_rates=48000:channel_layouts=stereo,afade=t=out:st=${SECONDS - 0.4}:d=0.4[a]`;
    execFileSync(ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `gradients=s=640x480:c0=${ad.colors[0]}:c1=${ad.colors[1]}:speed=0.03:r=30:d=${SECONDS}`,
      '-i', 'voice.wav', '-f', 'lavfi', '-i', music(),
      '-filter_complex', `[0:v]${picture(ad)}[p];${sound}`, '-map', '[p]', '-map', '[a]', '-t', String(SECONDS),
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '27', '-c:a', 'aac', '-b:a', '112k', '-movflags', '+faststart', 'ad.mp4',
    ], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    fs.copyFileSync(path.join(dir, 'ad.mp4'), target);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const { values } = parseArgs({ options: { out: { type: 'string', default: path.join(__dirname, '..', 'data', 'ads') }, only: { type: 'string' }, force: { type: 'boolean', default: false } } });
  if (process.platform !== 'win32') throw new Error('This uses the voice built into Windows. Make the ads there and copy the files.');
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error('ffmpeg was not found. It comes with Jellyfin.');
  const out = path.resolve(String(values.out));
  fs.mkdirSync(out, { recursive: true });
  /** @type {Ad[]} */
  const ads = JSON.parse(fs.readFileSync(path.join(__dirname, 'ads.json'), 'utf8'));
  for (const ad of ads.filter((a) => !values.only || a.id === values.only)) {
    const target = path.join(out, `${ad.id}.mp4`);
    if (fs.existsSync(target) && !values.force) { console.log(`kept  ${ad.id}`); continue; }
    make(ad, ffmpeg, target);
    console.log(`made  ${ad.id}  ${(fs.statSync(target).size / 1e6).toFixed(2)} MB`);
  }
}

if (require.main === module) {
  try { main(); } catch (err) { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; }
}
