#!/usr/bin/env node
// Prints the ad breaks found in a few episodes, for checking the times against
// the real fades by hand. Media files are only read. Results are saved in
// data/ad-breaks.json, so running it again on the same unchanged file is free.
//
//   node scripts/dev/find-ad-breaks.js [--raw] <file> [...]
//
// At most 5 files per run; the library is not scanned in bulk.

'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const { createAdBreakScanner, findFfmpeg } = require('../../src/adbreaks');

const MAX_FILES = 5;
const STORE_FILE = path.join(__dirname, '..', '..', 'data', 'ad-breaks.json');
const EXIT_USAGE = 2;
const EXIT_FAILED = 1;

/** @param {number} seconds */
function clock(seconds) {
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = (seconds - h * 3600 - m * 60).toFixed(2).padStart(5, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${String(m).padStart(2, '0')}:${s}`;
}

/** @param {{ start: number, end: number }[]} list */
const spans = (list) => (list.length ? list.map((r) => `${clock(r.start)}-${clock(r.end)}`).join('  ') : 'none');

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { raw: { type: 'boolean', default: false } },
  });
  if (positionals.length === 0 || positionals.length > MAX_FILES) {
    console.error(`Give 1 to ${MAX_FILES} episode files. Example: node scripts/dev/find-ad-breaks.js "D:\\TV\\Show\\Show - S01E01.mkv"`);
    process.exitCode = EXIT_USAGE;
    return;
  }

  const ffmpeg = findFfmpeg(process.env.FFMPEG_PATH);
  if (!ffmpeg) {
    console.error('ffmpeg was not found. It comes with Jellyfin; set FFMPEG_PATH to another copy.');
    process.exitCode = EXIT_FAILED;
    return;
  }

  const scanner = createAdBreakScanner({ ffmpeg, storeFile: STORE_FILE });
  // Ctrl+C stops the scan in progress (ffmpeg is killed) and nothing is saved for it.
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());

  (async () => {
    for (const given of positionals) {
      const file = path.resolve(given);
      const started = Date.now();
      console.log(file);
      try {
        const { record, cached } = await scanner.scanEpisode(file, { signal: controller.signal });
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        console.log(`  length ${clock(record.duration)}, ${cached ? 'from the saved scan' : `scanned in ${seconds} s`}`);
        console.log(`  breaks: ${record.status === 'found' ? record.breaks.map(clock).join(', ') : 'none found'}`);
        if (values.raw) {
          console.log(`  black:   ${spans(record.black)}`);
          console.log(`  silence: ${spans(record.silence)}`);
        }
      } catch (/** @type {any} */ err) {
        if (err?.name === 'AbortError') {
          console.log('  cancelled');
          process.exitCode = EXIT_FAILED;
          return;
        }
        console.log(`  failed: ${err?.message || err}`);
        process.exitCode = EXIT_FAILED;
      }
    }
  })();
}

main();
