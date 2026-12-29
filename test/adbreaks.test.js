'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  DEFAULT_RULES, chapterBreaks, createAdBreakScanner, listenArgs, scanFile, fileId, findBreaks, findFfmpeg, parseReport, runFfmpeg,
} = require('../src/adbreaks');
const { AppError } = require('../src/errors');

const HOUR = 3600;
/** A half-hour show, where one break is enough. */
const HALF_HOUR = 1800;

/** A black stretch and a silence centred on `at`, `length` seconds long: one cut. */
function cut(at, length) {
  const span = { start: at - length / 2, end: at + length / 2 };
  return { black: [span], silence: [{ ...span }] };
}

/** Joins cuts into one list of black and silent stretches. */
function cuts(...list) {
  return { black: list.flatMap((c) => c.black), silence: list.flatMap((c) => c.silence) };
}

/** The breaks for a set of cuts (from cut() or cuts()). */
function breaksFor(set, duration, rules) {
  return findBreaks(set.black, set.silence, duration, rules);
}

// --- Parsing ---------------------------------------------------------------

/** Recorded from ffmpeg 8.1 on a 40 second synthetic clip: black and silence together at 15-17 s, black alone at 25-27 s, silence alone at 35-37 s. */
const RECORDED_STDERR = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'synthetic-40s.mp4':
  Duration: 00:00:40.00, start: 0.000000, bitrate: 82 kb/s
  Stream #0:0[0x1](und): Video: mpeg4 (Simple Profile) (mp4v / 0x7634706D), yuv420p, 160x120 [SAR 1:1 DAR 4:3], 14 kb/s, 25 fps, 25 tbr, 12800 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 63 kb/s (default)
[Parsed_silencedetect_0 @ 000001a3a98dacc0] silence_start: 15
[Parsed_silencedetect_0 @ 000001a3a98dacc0] silence_end: 17.000023 | silence_duration: 2.000023
[Parsed_blackdetect_2 @ 000001a3a98da340] black_start:15 black_end:17 black_duration:2
[Parsed_blackdetect_2 @ 000001a3a98da340] black_start:25 black_end:27 black_duration:2
[Parsed_silencedetect_0 @ 000001a3a98dacc0] silence_start: 35
[Parsed_silencedetect_0 @ 000001a3a98dacc0] silence_end: 37.000023 | silence_duration: 2.000023
frame=  200 fps=0.0 q=-0.0 Lsize=N/A time=00:00:40.00 bitrate=N/A speed= 620x elapsed=0:00:00.06
`;

test('parsing: the recorded output gives the length, the black and the silent stretches', () => {
  const report = parseReport(RECORDED_STDERR);
  assert.equal(report.duration, 40);
  assert.deepEqual(report.black, [{ start: 15, end: 17 }, { start: 25, end: 27 }]);
  assert.deepEqual(report.silence, [{ start: 15, end: 17.000023 }, { start: 35, end: 37.000023 }]);
});

test('parsing: older builds name the filter without the Parsed_ prefix, and Windows line endings are fine', () => {
  const older = '  Duration: 01:02:03.50, start: 0\r\n[blackdetect @ 0x1] black_start:10.5 black_end:12 black_duration:1.5\r\n[silencedetect @ 0x2] silence_start: 11\r\n[silencedetect @ 0x2] silence_end: 12.5 | silence_duration: 1.5\r\n';
  const report = parseReport(older);
  assert.equal(report.duration, 3723.5);
  assert.deepEqual(report.black, [{ start: 10.5, end: 12 }]);
  assert.deepEqual(report.silence, [{ start: 11, end: 12.5 }]);
});

test('parsing: a silence still open at the end lasts to the end of the file, and no length means no answer', () => {
  const open = '  Duration: 00:01:00.00, start: 0\n[silencedetect @ 0x2] silence_start: 50\n';
  assert.deepEqual(parseReport(open).silence, [{ start: 50, end: 60 }]);
  assert.equal(parseReport('nothing useful').duration, 0);
});

// --- Choosing the breaks ---------------------------------------------------

test('choosing: nothing when there is no black, no silence, or no overlap of half a second', () => {
  assert.deepEqual(findBreaks([], [], HOUR), []);
  assert.deepEqual(findBreaks([{ start: 1000, end: 1002 }], [], HOUR), [], 'fades without silence');
  assert.deepEqual(findBreaks([], [{ start: 1000, end: 1002 }], HOUR), [], 'silence without black');
  assert.deepEqual(findBreaks([{ start: 1000, end: 1002 }], [{ start: 1001.6, end: 1005 }], HOUR), [], 'only 0.4 s in common');
});

test('choosing: one cut is one break, placed in the middle of the overlap', () => {
  const found = findBreaks([{ start: 1000, end: 1002 }], [{ start: 1000.5, end: 1003 }], HALF_HOUR);
  assert.deepEqual(found, [1001.25]);
});

test('choosing: two stretches that overlap in a few pieces count once, with the longest overlap', () => {
  const found = findBreaks([{ start: 1000, end: 1004 }], [{ start: 1000, end: 1001.2 }, { start: 1001.5, end: 1004 }], HALF_HOUR);
  assert.deepEqual(found, [1002.75]);
});

test('choosing: cuts closer than the minimum spacing are one break, the stronger one', () => {
  assert.deepEqual(breaksFor(cuts(cut(1000, 2), cut(1100, 1)), HALF_HOUR), [1000]);
});

test('choosing: too few cuts for the length means the show was made without breaks', () => {
  // A 56 minute streaming episode whose only cut is the end of its title sequence.
  assert.deepEqual(breaksFor(cut(213, 1.5), 56 * 60), []);
  assert.deepEqual(breaksFor(cuts(cut(900, 1.5), cut(2000, 1.5)), 56 * 60), [900, 2000]);
});

test('choosing: nothing in the first or last few minutes', () => {
  // The edge margin is 180 s: a cut at 60 s, or 60 s before the end, is not a break.
  assert.deepEqual(breaksFor(cuts(cut(60, 2), cut(HOUR - 60, 2)), HOUR), []);
  assert.deepEqual(breaksFor(cut(200, 2), HALF_HOUR), [200]);
});

test('choosing: an episode too short for any margin has no breaks', () => {
  assert.deepEqual(breaksFor(cut(100, 2), 300), []);
});

test('choosing: a handful of cuts spread evenly, stronger cut in each stretch of the episode', () => {
  const lengths = { 600: 1, 1100: 2, 1600: 3, 2100: 1, 2600: 1.5, 3100: 0.8 };
  const all = Object.entries(lengths).map(([at, len]) => cut(Number(at), len));
  assert.deepEqual(breaksFor(cuts(...all), HOUR), [600, 1600, 2600, 3100]);
});

test('choosing: more cuts than breaks: at most 4, one in each stretch of the episode', () => {
  const all = [400, 800, 1200, 1600, 2000, 2400, 2800, 3200].map((at) => cut(at, 1));
  assert.deepEqual(breaksFor(cuts(...all), HOUR), [400, 1200, 2000, 2800]);
});

test('choosing: a stretch without a cut is filled from the strongest cuts left', () => {
  const all = [[400, 1], [800, 2], [1200, 3], [1600, 1.5], [2000, 1.2]].map(([at, len]) => cut(at, len));
  assert.deepEqual(breaksFor(cuts(...all), HOUR), [800, 1200, 1600, 2000]);
});

test('choosing: the rules can be changed for a short test clip', () => {
  const rules = { ...DEFAULT_RULES, edgeSeconds: 5 };
  assert.deepEqual(breaksFor(cut(16, 2), 40, rules), [16]);
  assert.deepEqual(breaksFor(cut(16, 2), 40), []);
});

// --- Store and cache -------------------------------------------------------

/** What ffmpeg prints for a file with these stretches (the shape of the recorded output). */
function reportText({ duration, black = [], silence = [] }) {
  const pad = (n) => String(n).padStart(2, '0');
  const lines = [`  Duration: ${pad(Math.floor(duration / 3600))}:${pad(Math.floor((duration % 3600) / 60))}:${pad(duration % 60)}.00, start: 0`];
  for (const b of black) lines.push(`[Parsed_blackdetect_0 @ 0x1] black_start:${b.start} black_end:${b.end} black_duration:${b.end - b.start}`);
  for (const q of silence) {
    lines.push(`[Parsed_silencedetect_1 @ 0x2] silence_start: ${q.start}`);
    lines.push(`[Parsed_silencedetect_1 @ 0x2] silence_end: ${q.end} | silence_duration: ${q.end - q.start}`);
  }
  return `${lines.join('\n')}\n`;
}

/** A temporary folder with a stand-in episode (only its size and time matter here). */
function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adbreaks-'));
  const episode = path.join(dir, 'Show - 01.mkv');
  fs.writeFileSync(episode, 'not media, only a size');
  return { dir, episode, store: path.join(dir, 'data', 'ad-breaks.json'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('cache: a scanned episode is answered from the store until its size or time changes', async () => {
  const ws = workspace();
  try {
    let calls = 0;
    const report = reportText({ duration: 1200, black: [{ start: 600, end: 602 }], silence: [{ start: 600.5, end: 603 }] });
    const scan = async () => { calls++; return report; };
    const options = { ffmpeg: 'ffmpeg', storeFile: ws.store, scan };

    const first = await createAdBreakScanner(options).scanEpisode(ws.episode);
    assert.equal(first.cached, false);
    assert.equal(first.record.status, 'found');
    assert.deepEqual(first.record.breaks, [601.25]);

    // A new scanner (as after a restart) reads the store, so nothing is scanned again.
    const second = await createAdBreakScanner(options).scanEpisode(ws.episode);
    assert.equal(second.cached, true);
    assert.equal(calls, 1);

    // Same size, later modified time: the file changed, so it is scanned again.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(ws.episode, later, later);
    assert.equal((await createAdBreakScanner(options).scanEpisode(ws.episode)).cached, false);
    assert.equal(calls, 2);

    // Different size: scanned again too.
    fs.appendFileSync(ws.episode, 'x');
    assert.equal((await createAdBreakScanner(options).scanEpisode(ws.episode)).cached, false);
    assert.equal(calls, 3);
  } finally {
    ws.cleanup();
  }
});

test('cache: an episode with no breaks is stored as "none found" and not scanned again', async () => {
  const ws = workspace();
  try {
    let calls = 0;
    const scan = async () => { calls++; return reportText({ duration: 1200, black: [{ start: 600, end: 602 }] }); };
    const scanner = createAdBreakScanner({ ffmpeg: 'ffmpeg', storeFile: ws.store, scan });
    const result = await scanner.scanEpisode(ws.episode);
    assert.equal(result.record.status, 'none found');
    assert.deepEqual(result.record.breaks, []);
    const saved = JSON.parse(fs.readFileSync(ws.store, 'utf8'));
    const [record] = Object.values(saved.items);
    assert.equal(record.status, 'none found');
    assert.equal((await scanner.scanEpisode(ws.episode)).cached, true);
    assert.equal(calls, 1);
  } finally {
    ws.cleanup();
  }
});

test('cache: a failed scan is not saved, so the next try scans again', async () => {
  const ws = workspace();
  try {
    let attempts = 0;
    const scan = async () => {
      attempts++;
      if (attempts === 1) throw new AppError(422, 'ffmpeg could not read this file.');
      return reportText({ duration: 1200 });
    };
    const scanner = createAdBreakScanner({ ffmpeg: 'ffmpeg', storeFile: ws.store, scan });
    await assert.rejects(scanner.scanEpisode(ws.episode), /could not read/);
    assert.equal(fs.existsSync(ws.store), false);
    assert.equal((await scanner.scanEpisode(ws.episode)).record.status, 'none found');
    assert.equal(attempts, 2);
  } finally {
    ws.cleanup();
  }
});

test('cache: a corrupt store is set aside and the scans start again', async () => {
  const ws = workspace();
  try {
    fs.mkdirSync(path.dirname(ws.store), { recursive: true });
    fs.writeFileSync(ws.store, '{ not json');
    const scanner = createAdBreakScanner({ ffmpeg: 'ffmpeg', storeFile: ws.store, scan: async () => reportText({ duration: 1200 }) });
    assert.equal((await scanner.scanEpisode(ws.episode)).cached, false);
    const set = fs.readdirSync(path.dirname(ws.store)).filter((n) => n.startsWith('ad-breaks.json.corrupt-'));
    assert.equal(set.length, 1);
    assert.equal(fs.readFileSync(ws.store, 'utf8').includes('"items"'), true, 'a fresh store is written');
  } finally {
    ws.cleanup();
  }
});

test('chapters: the breaks are where they start, without the cold open and the credits', () => {
  assert.deepEqual(chapterBreaks([0, 272, 548, 958, 1239, 1277], 1277), [548, 958]);
  assert.deepEqual(chapterBreaks([0, 105, 122, 398, 560, 1242], 1288), [560]);
  assert.deepEqual(chapterBreaks([0], 1277), []);
});

test('chapters: a file that has them is not scanned, and they are kept', async () => {
  const ws = workspace();
  try {
    let scans = 0;
    let starts = [0, 548, 958];
    const make = () => createAdBreakScanner({ ffmpeg: 'ffmpeg', storeFile: ws.store, scan: async () => { scans++; return reportText({ duration: 1277 }); }, chaptersOf: async () => ({ duration: 1277, starts }) });
    assert.deepEqual(await make().saved(ws.episode), [548, 958], 'also without a scan');
    starts = [];
    assert.deepEqual((await make().scanEpisode(ws.episode)).record.breaks, [548, 958]);
    assert.equal(scans, 0);
    const other = path.join(ws.dir, 'Show - 02.mkv');
    fs.writeFileSync(other, 'second');
    assert.equal(await make().saved(other), null, 'nothing is known, and nothing is scanned');
    assert.equal((await make().scanEpisode(other)).record.status, 'none found');
    assert.equal(scans, 1);
  } finally {
    ws.cleanup();
  }
});

test('scanning: the picture is only looked at around a silence', async () => {
  const looks = [];
  const ffmpeg = async (_exe, args) => {
    if (args.includes('-vn')) return reportText({ duration: 1200, silence: [{ start: 2, end: 4 }, { start: 600, end: 602 }] });
    looks.push([args[args.indexOf('-ss') + 1], args[args.indexOf('-t') + 1]]);
    return reportText({ duration: 1200, black: [{ start: 600, end: 602 }] });
  };
  const report = parseReport(await scanFile('ffmpeg', '/show.mkv', { ffmpeg }));
  assert.deepEqual(looks, [['599', '4']]);
  assert.deepEqual(findBreaks(report.black, report.silence, report.duration), [601]);
});

test('scanning: one episode at a time, even when asked for several at once', async () => {
  const ws = workspace();
  try {
    const other = path.join(ws.dir, 'Show - 02.mkv');
    fs.writeFileSync(other, 'second');
    let running = 0;
    let most = 0;
    const scan = async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return reportText({ duration: 1200 });
    };
    const scanner = createAdBreakScanner({ ffmpeg: 'ffmpeg', storeFile: ws.store, scan });
    await Promise.all([scanner.scanEpisode(ws.episode), scanner.scanEpisode(other)]);
    assert.equal(most, 1);
  } finally {
    ws.cleanup();
  }
});

test('scanning: refuses paths that are relative, missing, folders, or with no ffmpeg; a cancelled scan does not start', async () => {
  const ws = workspace();
  try {
    let calls = 0;
    const scan = async () => { calls++; return reportText({ duration: 1200 }); };
    const scanner = createAdBreakScanner({ ffmpeg: 'ffmpeg', storeFile: ws.store, scan });
    await assert.rejects(scanner.scanEpisode('Show - 01.mkv'), (e) => e.status === 400);
    await assert.rejects(scanner.scanEpisode(path.join(ws.dir, 'missing.mkv')), (e) => e.status === 404);
    await assert.rejects(scanner.scanEpisode(ws.dir), (e) => e.status === 400);
    const none = createAdBreakScanner({ ffmpeg: null, storeFile: ws.store, scan });
    await assert.rejects(none.scanEpisode(ws.episode), (e) => e.status === 503);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(scanner.scanEpisode(ws.episode, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(calls, 0);
  } finally {
    ws.cleanup();
  }
});

test('file ids: the same path gives the same id, different files different ids, and the id is not the path', () => {
  const a = fileId(path.resolve('/media/Show/Show - 01.mkv'));
  assert.equal(a, fileId(path.resolve('/media/Show/Show - 01.mkv')));
  assert.notEqual(a, fileId(path.resolve('/media/Show/Show - 02.mkv')));
  assert.equal(a.length, 32);
  assert.equal(a.includes('Show'), false);
});

// --- Real ffmpeg (skipped where there is none, such as CI) -----------------

function detectFfmpeg() {
  const jellyfin = findFfmpeg(process.env.FFMPEG_PATH);
  if (jellyfin) return jellyfin;
  return spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0 ? 'ffmpeg' : null;
}
const FFMPEG = detectFfmpeg();
const SKIP = FFMPEG ? false : 'ffmpeg is not installed';

/** A 40 second clip: a cut at 15-17 s (black and silent), black with sound at 25-27 s, silence with picture at 35-37 s. */
function makeClip(dir) {
  const file = path.join(dir, 'synthetic-40s.mp4');
  // Picture: white, black, white, black, white, white (silent sound), white. Sound: tone, silence, tone, tone, tone, silence, tone.
  const video = [15, 2, 8, 2, 8, 2, 3];
  const sound = [15, 2, 8, 2, 8, 2, 3];
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  video.forEach((d, i) => {
    const colour = i % 2 === 1 && i !== 5 ? 'black' : 'white';
    args.push('-f', 'lavfi', '-i', `color=c=${colour}:s=160x120:r=25:d=${d}`);
  });
  sound.forEach((d, i) => {
    const silent = i === 1 || i === 5;
    args.push('-f', 'lavfi', '-i', silent ? `anullsrc=r=44100:cl=mono:d=${d}` : `sine=f=440:d=${d}:r=44100`);
  });
  const v = video.map((_, i) => `[${i}:v]`).join('');
  const a = sound.map((_, i) => `[${video.length + i}:a]`).join('');
  args.push('-filter_complex', `${v}concat=n=${video.length}:v=1:a=0[v];${a}concat=n=${sound.length}:v=0:a=1[a]`,
    '-map', '[v]', '-map', '[a]', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', file);
  execFileSync(FFMPEG, args, { windowsHide: true });
  return file;
}

test('end to end: a synthetic clip gives the one cut, and a saved scan is not run again', { skip: SKIP }, async () => {
  const ws = workspace();
  try {
    const clip = makeClip(ws.dir);
    const rules = { ...DEFAULT_RULES, edgeSeconds: 5 };
    const scanner = createAdBreakScanner({ ffmpeg: FFMPEG, storeFile: ws.store, rules });
    const first = await scanner.scanEpisode(clip);
    assert.equal(first.cached, false);
    assert.equal(first.record.duration, 40);
    assert.equal(first.record.status, 'found');
    assert.equal(first.record.breaks.length, 1);
    assert.ok(Math.abs(first.record.breaks[0] - 16) < 0.3, `break near 16 s, got ${first.record.breaks[0]}`);
    assert.equal(first.record.black.length, 1, 'black at 15-17; at 25-27 there is sound, so nobody looks');
    assert.equal(first.record.silence.length, 2, 'silence at 15-17 and 35-37');
    assert.equal((await scanner.scanEpisode(clip)).cached, true);
  } finally {
    ws.cleanup();
  }
});

test('end to end: a scan that runs past its time limit is stopped and reported as such', { skip: SKIP }, async () => {
  const ws = workspace();
  try {
    const clip = makeClip(ws.dir);
    // A limit this short always expires while ffmpeg is still starting.
    await assert.rejects(runFfmpeg(FFMPEG, listenArgs(clip), { timeoutMs: 20 }), (e) => e instanceof AppError && e.status === 504);
  } finally {
    ws.cleanup();
  }
});

test('end to end: cancelling a scan stops ffmpeg and rejects with AbortError', { skip: SKIP }, async () => {
  const ws = workspace();
  try {
    const clip = makeClip(ws.dir);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(runFfmpeg(FFMPEG, listenArgs(clip), { signal: controller.signal }), { name: 'AbortError' });
  } finally {
    ws.cleanup();
  }
});
