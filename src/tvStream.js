'use strict';

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { UpstreamError } = require('./errors');

/**
 * Live TV's own converter, for a computer whose graphics chip can do the work.
 *
 * Plex converts on the processor unless its owner pays for Plex Pass, and a
 * small processor cannot keep up with one episode. The chip in the same
 * computer does it several times faster than it plays. This drives the ffmpeg
 * that Jellyfin brings, on Linux (VAAPI). Anywhere else, and for whatever does
 * not start here, livetv.js goes on asking Plex.
 *
 * The page gets the list of all pieces at once, although most are not made yet:
 * a browser takes a list that grows for a broadcast it has to join at the end.
 * A piece that is asked for early is waited for. Converting rests while enough
 * is ready, and what was made stays until the screen closes, for going back.
 */

/** Short, so the first one is there soon. */
const PIECE_SECONDS = 2;
/** Converting rests with this many pieces ready, and goes on below the other number. */
const REST_AT = 60;
const GO_ON_AT = 30;
const WATCH_MS = 1000;
const POLL_MS = 100;
/** Pieces kept behind the furthest one asked for, for going back: 20 minutes. */
const KEEP_BEHIND = 600;
const PIECE_WAIT_MS = 30 * 1000;
const PROBE_TIMEOUT_MS = 20 * 1000;
const TEST_TIMEOUT_MS = 20 * 1000;
const RENDER_DEVICES = '/dev/dri';
/** Read by the chip itself. Others are read by the processor and handed over. */
const CHIP_READS = new Set(['hevc|yuv420p', 'hevc|yuv420p10le', 'h264|yuv420p', 'h264|yuvj420p', 'vp9|yuv420p', 'mpeg2video|yuv420p']);
const HDR = new Set(['smpte2084', 'arib-std-b67']);

/** @typedef {{ video: number, audio: number | null, codec: string, format: string, hdr: boolean, seconds: number }} Source */
/** @typedef {{ list: string, piece: (file: string) => Promise<string>, close: () => Promise<void> }} Stream */

/** @param {string} exe @param {string[]} args @param {number} timeout @returns {Promise<string>} */
const run = (exe, args, timeout) => new Promise((resolve, reject) => {
  execFile(exe, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
});

/**
 * The picture and the sound to use: English when there is some, never a commentary.
 * @param {any} info what ffprobe says @returns {Source | null}
 */
function chooseStreams(info) {
  const streams = info?.streams || [];
  const video = streams.find((/** @type {any} */ s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) return null;
  const sounds = streams.filter((/** @type {any} */ s) => s.codec_type === 'audio');
  const points = (/** @type {any} */ s) => (/comment/i.test(s.tags?.title || '') || s.disposition?.comment ? -4 : 0) + (/^en/i.test(s.tags?.language || '') ? 2 : 0) + (s.disposition?.default ? 1 : 0);
  const audio = [...sounds].sort((a, b) => points(b) - points(a) || a.index - b.index)[0];
  return {
    video: video.index, audio: audio ? audio.index : null, codec: String(video.codec_name), format: String(video.pix_fmt),
    hdr: HDR.has(video.color_transfer), seconds: Number(info.format?.duration) || 0,
  };
}

/** @param {{ file: string, source: Source, offset: number, device: string, height: number, kbits: number, dir: string }} job @returns {string[]} */
function convertArgs({ file, source, offset, device, height, kbits, dir }) {
  const chip = CHIP_READS.has(`${source.codec}|${source.format}`);
  const size = `w=-2:h='min(${height},ih)'`;
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2',
    // Fast at first, then no faster than leaves room for other work.
    '-readrate', '3', '-readrate_initial_burst', '60',
    '-init_hw_device', `vaapi=chip:${device}`, '-filter_hw_device', 'chip',
    ...(chip ? ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-hwaccel_device', 'chip'] : []),
    '-ss', String(offset), '-i', file,
    '-map', `0:${source.video}`, ...(source.audio === null ? [] : ['-map', `0:${source.audio}`]), '-sn', '-dn', '-map_chapters', '-1',
    '-vf', chip ? `scale_vaapi=${size}:format=nv12` : `scale=${size},format=nv12,hwupload`,
    '-c:v', 'h264_vaapi', '-b:v', `${kbits}k`, '-maxrate', `${Math.round(kbits * 1.25)}k`, '-bufsize', `${kbits * 2}k`,
    '-force_key_frames', `expr:gte(t,n_forced*${PIECE_SECONDS})`,
    // Two channels: every TV and phone plays them, and voices do not get lost.
    '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '160k',
    '-f', 'hls', '-hls_time', String(PIECE_SECONDS), '-hls_list_size', '0', '-hls_segment_type', 'mpegts', '-hls_flags', 'temp_file+independent_segments',
    '-hls_segment_filename', path.join(dir, '%05d.ts'), path.join(dir, 'made.m3u8'),
  ];
}

/** @param {number} seconds what is left to play */
function listOf(seconds) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${PIECE_SECONDS + 1}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  // A last piece of a blink may never be made, and a player would wait for it.
  const count = Math.max(1, Math.ceil((seconds - 0.5) / PIECE_SECONDS));
  for (let i = 0; i < count; i++) {
    lines.push(`#EXTINF:${Math.min(PIECE_SECONDS, seconds - i * PIECE_SECONDS).toFixed(3)},`, `${String(i).padStart(5, '0')}.ts`);
  }
  return [...lines, '#EXT-X-ENDLIST', ''].join('\n');
}

/**
 * @param {object} deps
 * @param {string | null} deps.ffmpeg
 * @param {string} deps.dir pieces are kept here while a screen is on; emptied at the start
 * @param {import('./logger').Logger} [deps.logger]
 * @param {string} [deps.devices]
 * @param {typeof run} [deps.runTool]
 * @param {typeof spawn} [deps.launch]
 */
function createTvStream({ ffmpeg, dir, logger, devices = RENDER_DEVICES, runTool = run, launch = spawn }) {
  /** @type {Promise<string> | null} */
  let testing = null;
  const ffprobe = String(ffmpeg).replace(/ffmpeg(?=(\.exe)?$)/, 'ffprobe');

  /** The chip that can convert, tried once with a moment of test picture. '' when there is none. */
  function device() {
    testing ||= (async () => {
      const names = ffmpeg ? (await fsp.readdir(devices).catch(() => /** @type {string[]} */ ([]))).filter((n) => /^renderD\d+$/.test(n)).sort() : [];
      for (const name of names) {
        const at = path.join(devices, name);
        const works = await runTool(String(ffmpeg), ['-nostdin', '-loglevel', 'error', '-init_hw_device', `vaapi=chip:${at}`, '-filter_hw_device', 'chip',
          '-f', 'lavfi', '-i', 'testsrc=s=640x360:d=0.2', '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-'], TEST_TIMEOUT_MS).then(() => true, () => false);
        if (works) {
          logger?.info('Live TV converts on the graphics chip', { device: name });
          return at;
        }
      }
      if (names.length) logger?.warn('Live TV cannot use the graphics chip, so Plex converts. On Linux Jarvis has to be in the group "render".');
      return '';
    })();
    return testing;
  }

  /** @param {string} file @returns {Promise<Source | null>} */
  async function look(file) {
    return chooseStreams(JSON.parse(await runTool(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], PROBE_TIMEOUT_MS)));
  }

  /**
   * Start converting. Answers once the first piece is there; null when this is something for Plex.
   * @param {{ id: string, file: string, offset: number, height: number, kbits: number }} job
   * @returns {Promise<Stream | null>}
   */
  async function open({ id, file, offset, height, kbits }) {
    const chip = file && await device();
    if (!chip) return null;
    const source = await look(file).catch(() => null);
    // Colours made for an HDR screen need more than this chip is asked for.
    if (!source || source.hdr || !(source.seconds > offset)) return null;
    const folder = path.join(dir, id);
    await fsp.mkdir(folder, { recursive: true });
    const child = launch(String(ffmpeg), convertArgs({ file, source, offset, device: chip, height, kbits, dir: folder }), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let ended = false;
    let closed = false;
    let resting = false;
    let asked = 0;
    let most = 0;
    let gone = 0;
    let made = -1;
    let words = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (/** @type {string} */ s) => { words = (words + s).slice(-500); });
    const over = new Promise((resolve) => {
      child.on('error', (err) => { words = String(err.message); ended = true; resolve(undefined); });
      child.on('close', (code) => {
        ended = true;
        if (code && !closed) logger?.warn('Live TV: converting stopped', { code, said: words.trim().slice(0, 300) });
        resolve(undefined);
      });
    });
    const there = (/** @type {number} */ n) => fs.existsSync(path.join(folder, `${String(n).padStart(5, '0')}.ts`));
    const timer = setInterval(() => {
      for (; gone < most - KEEP_BEHIND; gone++) fs.rm(path.join(folder, `${String(gone).padStart(5, '0')}.ts`), { force: true }, () => undefined);
      while (there(made + 1)) made += 1;
      const rest = resting ? made - asked > GO_ON_AT : made - asked >= REST_AT;
      if (rest !== resting && !ended) { resting = rest; child.kill(rest ? 'SIGSTOP' : 'SIGCONT'); }
    }, WATCH_MS);
    timer.unref();

    async function close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (!ended) child.kill('SIGKILL'); // also ends one that rests
      await over;
      await fsp.rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
    /** The path of a piece, once it is whole. @param {string} name @returns {Promise<string>} */
    async function piece(name) {
      const n = Number.parseInt(name, 10);
      asked = n;
      most = Math.max(most, n);
      if (resting && made - asked <= GO_ON_AT) { resting = false; child.kill('SIGCONT'); }
      const at = path.join(folder, `${String(n).padStart(5, '0')}.ts`);
      for (let waited = 0; waited <= PIECE_WAIT_MS && !closed; waited += POLL_MS) {
        if (fs.existsSync(at)) return at;
        if (ended) break;
        await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
      }
      if (fs.existsSync(at)) return at;
      throw new UpstreamError('Live TV', 'That part of the stream is not ready');
    }
    try {
      await piece('00000.ts');
    } catch {
      logger?.warn('Live TV: this one does not convert on the graphics chip, so Plex is asked', { codec: source.codec, said: words.trim().slice(0, 300) });
      await close();
      return null;
    }
    return { list: listOf(source.seconds - offset), piece, close };
  }

  return {
    device,
    open,
    /** What a crash left behind. */
    clean: () => fsp.rm(dir, { recursive: true, force: true }),
  };
}

module.exports = { chooseStreams, convertArgs, createTvStream, listOf };
