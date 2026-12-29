'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createAds } = require('../src/ads');
const { createLiveTv, trimList } = require('../src/livetv');
const { cleanSettings, createTvSchedule, momentOf, planAds } = require('../src/tvSchedule');
const { liveTvRoutes } = require('../src/routes/livetv');
const { errorHandler } = require('../src/security');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const START = new Date(2026, 5, 1, 12).getTime();
/** @param {string} show @param {number} n @param {object} [more] */
const program = (show, n, more = {}) => ({ id: `${show}|1|${n}`, group: show, movie: false, key: String(n), show, season: 1, episode: n, title: '', about: '', thumb: '', ms: 20 * MIN, file: '', ...more });
const EPISODES = ['a', 'b', 'c'].flatMap((show) => [1, 2, 3, 4].map((n) => program(show, n)));
/** Not random, but spread out, so a test does the same every time. @param {number} [seed] */
const dice = (seed = 1) => () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const tick = (/** @type {number} */ ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** @param {string} show @param {number} n @param {object} [more] */
const plexItem = (show, n, more = {}) => ({
  ratingKey: String(n), grandparentTitle: show, parentIndex: 1, index: n, duration: 20 * MIN, title: `Part ${n}`,
  grandparentThumb: '/library/metadata/1/thumb/1', Media: [{ Part: [{ file: `/tv/${show}/${n}.mkv` }] }], ...more,
});

/** As Plex writes it, with pieces that do not divide evenly. */
const list = (pieces = 150) => ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXT-X-START:TIME-OFFSET=300.000000', '#EXT-X-MEDIA-SEQUENCE:0',
  ...Array.from({ length: pieces }, (_, i) => [`#EXTINF:${i ? 10 : 8}, nodesc`, `${String(i).padStart(5, '0')}.ts`]).flat(), '#EXT-X-ENDLIST', ''].join('\n');

function fakePlex(/** @type {any[]} */ items, /** @type {any[]} */ movies = []) {
  /** @type {string[]} */
  const calls = [];
  const state = { startStatus: 200 };
  return {
    calls,
    state,
    json: async (/** @type {string} */ p) => (p === '/library/sections'
      ? { Directory: [{ type: 'show', key: '2' }, { type: 'movie', key: '1' }] }
      : { Metadata: p.includes('/sections/1/') ? movies : items }),
    raw: async (/** @type {string} */ p) => {
      calls.push(p);
      if (p.includes('/start.m3u8')) return new Response('#EXTM3U', { status: state.startStatus });
      return new Response(p.endsWith('.ts') ? 'video' : list());
    },
  };
}

/** A channel at noon that began its first program five minutes ago. @param {any} plex @param {object} [more] */
function channel(plex, more = {}) {
  const clock = { time: START };
  const now = () => clock.time;
  const schedule = createTvSchedule({ now, random: () => 0 });
  const live = createLiveTv({ plex, schedule, now, cores: 8, ...more });
  return Object.assign(live, { clock, schedule, begin: async () => { await live.guide(); clock.time += 5 * MIN; } });
}
/** @param {object} [more] */
const converter = (more = {}) => {
  /** @type {any[]} */
  const opened = [];
  const state = { closed: 0, opened };
  return Object.assign(state, {
    clean: async () => undefined,
    device: async () => '/dev/x',
    open: async (/** @type {any} */ job) => { opened.push(job); return { list: 'own list', piece: async (/** @type {string} */ f) => `/made/${f}`, close: async () => { state.closed += 1; } }; },
    ...more,
  });
};

test('the channel has no gaps, keeps its word, and does not show one show twice in a row', () => {
  let time = START;
  const s = createTvSchedule({ now: () => time, random: dice() });
  /** @type {string[]} */
  const shown = [];
  let line = s.line(EPISODES, []);
  assert.ok(line[0].start <= time && line[0].end > time);
  for (let i = 0; i < 60; i++) {
    const promised = line.slice(1).map((x) => `${x.id}@${x.start}`);
    for (let n = 1; n < line.length; n++) assert.equal(line[n].start, line[n - 1].end);
    shown.push(line[0].id);
    time = line[0].end;
    line = s.line([...EPISODES].reverse(), []);
    assert.deepEqual(line.slice(0, promised.length).map((x) => `${x.id}@${x.start}`), promised);
  }
  for (let i = 1; i < shown.length; i++) assert.notEqual(shown[i][0], shown[i - 1][0]);
  for (let i = 0; i + 5 < shown.length; i++) assert.equal(new Set(shown.slice(i, i + 5)).size, 5, 'nothing comes back soon');
  assert.equal(new Set(shown).size, 12, 'everything gets its turn');
  assert.deepEqual(createTvSchedule({}).line([], []), []);
});

test('the schedule and the settings survive a restart, and a broken file is set aside', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-'));
  const file = path.join(dir, 'livetv.json');
  try {
    const one = createTvSchedule({ file, now: () => START });
    one.change({ moviesPerDay: 4, off: ['b'] });
    const line = one.line(EPISODES, []);
    const two = createTvSchedule({ file, now: () => START + MIN });
    assert.equal(two.settings().moviesPerDay, 4);
    assert.deepEqual(two.line(EPISODES, []), line);
    fs.writeFileSync(file, '{');
    assert.equal(createTvSchedule({ file, now: () => 7 }).settings().moviesPerDay, 2);
    assert.ok(fs.existsSync(`${file}.corrupt-7`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a title that is switched off or gone leaves what is coming, not what is on', () => {
  const s = createTvSchedule({ now: () => START, random: dice(3) });
  const [on] = s.line(EPISODES, []);
  s.change({ off: [on.group] });
  let line = s.line(EPISODES, []);
  assert.equal(line[0].id, on.id);
  assert.ok(line.slice(1).every((x) => x.group !== on.group));
  const gone = line[1].group;
  line = s.line(EPISODES.filter((e) => e.group !== gone), []);
  assert.ok(line.slice(1).every((x) => x.group !== gone && x.group !== on.group));
  assert.equal(line[1].start, line[0].end);
});

test('films only when they are allowed, spread out, and not more a day than chosen', () => {
  const films = Array.from({ length: 9 }, (_, i) => program(`film${i}`, 1, { movie: true, ms: 100 * MIN }));
  let time = new Date(2026, 5, 1).getTime();
  const s = createTvSchedule({ now: () => time, random: dice(5) });
  assert.ok(s.line([...EPISODES, ...films], []).every((x) => !x.movie));
  s.change({ movies: true, moviesPerDay: 3 });
  /** @type {Map<string, number[]>} */
  const days = new Map();
  let last = '';
  while (days.size < 5) {
    const [on] = s.line([...EPISODES, ...films], []);
    if (on.movie && `${on.id}${on.start}` !== last) {
      const day = new Date(on.start).toDateString();
      days.set(day, [...(days.get(day) || []), on.start]);
      last = `${on.id}${on.start}`;
    }
    time = on.end;
  }
  for (const starts of [...days.values()].slice(0, 4)) {
    assert.ok(starts.length >= 2 && starts.length <= 3, String(starts.length));
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 4 * HOUR);
  }
});

test('settings: only what is known is taken over', () => {
  const base = cleanSettings({ ads: false, movies: true, moviesPerDay: 5, off: ['x', 'x', 3], adsOff: ['Food'] });
  assert.deepEqual(base, { ads: false, movies: true, moviesPerDay: 5, off: ['x'], adsOff: ['Food'] });
  assert.deepEqual(cleanSettings({ moviesPerDay: 99, ads: 'yes', off: 'all', other: 1 }, base), base);
  assert.deepEqual(cleanSettings(null, base), base);
});

test('extras, unreadable lengths, second copies, 4K on a small PC and media on a computer that is off are left out', async () => {
  const plex = fakePlex([
    plexItem('Show', 1), plexItem('Show', 1, { ratingKey: '99' }), plexItem('Show', 2, { parentIndex: 0 }),
    plexItem('Show', 3, { duration: undefined }), plexItem('Away', 4), plexItem('Big', 5, { Media: [{ videoResolution: '4k', Part: [{ file: '/tv/big.mkv' }] }] }),
  ], [{ ratingKey: '50', title: 'Film', year: 1999, duration: 90 * MIN }]);
  const isHidden = (/** @type {string[]} */ files) => files.some((f) => f.includes('Away'));
  const names = async (/** @type {number} */ cores) => (await channel(plex, { isHidden, cores }).options()).titles.map((t) => `${t.name} ${t.count}`);
  assert.deepEqual(await names(4), ['Film (1999) 1', 'Show 1']);
  assert.deepEqual(await names(8), ['Big 1', 'Film (1999) 1', 'Show 1']);
});

test('Plex converts from the current moment, and a small PC gets a smaller picture', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const live = channel(plex);
  await live.begin();
  const tuned = await live.tune('me');
  assert.equal(tuned.start, 298, 'the piece that holds the moment starts a little earlier');
  const start = plex.calls.find((c) => c.includes('/start.m3u8')) || '';
  assert.match(start, /offset=300&/);
  assert.match(start, /1920x1080/);
  const other = fakePlex([plexItem('Show', 1)]);
  await channel(other, { cores: 4 }).tune('me');
  assert.ok(other.calls.some((c) => c.includes('1280x720')));
});

test('a computer that was just switched off does not hold up the channel', async () => {
  const far = (/** @type {string} */ show, /** @type {number} */ n) => ({ Part: [{ file: `/mnt/jarvis/other/tv/${show}/${n}.mkv` }] });
  const plex = fakePlex([
    plexItem('Far', 1, { Media: [far('Far', 1)] }), plexItem('Far', 2, { Media: [far('Far', 2)] }),
    plexItem('Both', 3, { Media: [far('Both', 3), { Part: [{ file: '/tv/Both/3.mkv' }] }] }),
  ]);
  const chip = converter();
  /** @type {string[]} */
  const asked = [];
  const read = (/** @type {string} */ file) => { asked.push(file); return new Promise(() => undefined); };
  const live = channel(plex, { converter: chip, read, readWaitMs: 20 });
  const now = (await live.guide()).now;
  assert.equal(now?.show, 'Far');
  const on = await live.tune('me');
  assert.equal(on.slot.show, 'Both');
  assert.equal(chip.opened[0].file, '/tv/Both/3.mkv', 'its own copy, not the first in the list');
  assert.equal(asked.length, 1, 'one wait, not one for every file there');
  assert.deepEqual((await live.options()).titles.map((t) => t.name), ['Both']);
  live.clock.time += 2 * MIN;
  assert.equal((await live.options()).titles.length, 2, 'asked again after a while');
});

test('the graphics chip is used when there is one, and Plex is not bothered', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const chip = converter();
  const live = channel(plex, { converter: chip, cores: 2 });
  await live.begin();
  const { id, start } = await live.tune('me');
  assert.equal(start, 300);
  assert.deepEqual({ ...chip.opened[0], id: '' }, { id: '', file: '/tv/Show/1.mkv', offset: 300, height: 720, kbits: 4000 });
  assert.equal(live.list(id, 'me'), 'own list');
  assert.equal(await live.piece(id, 'me', '00002.ts'), '/made/00002.ts');
  assert.throws(() => live.alive(id, 'other'), /ended/);
  await live.stop(id, 'me');
  assert.equal(chip.closed, 1);
  assert.equal(plex.calls.length, 0);
  const plexToo = channel(plex, { converter: converter({ open: async () => null }) });
  assert.match(plexToo.list((await plexToo.tune('me')).id, 'me'), /EXTINF/);
});

test('a screen can go back to an earlier moment, and on from there', async () => {
  const chip = converter();
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { converter: chip });
  await live.begin();
  const first = await live.tune('me');
  live.clock.time += 30 * MIN;
  const behind = await live.tune('me', START + 6 * MIN);
  assert.equal(behind.slot.id, first.slot.id);
  assert.equal(behind.moment.at, 360);
  assert.equal(behind.next[0].start, behind.slot.end);
  const after = await live.tune('me', behind.slot.end);
  assert.equal(after.moment.at, 0);
  assert.notEqual(after.slot.id, first.slot.id);
  const early = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { converter: converter() });
  await early.begin();
  assert.equal((await early.tune('me', early.clock.time + 10 * HOUR)).moment.at, 360, 'the future cannot be seen');
});

test('skip: the channel moves on for a live screen, one that is behind goes to what was next', async () => {
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { converter: converter() });
  await live.begin();
  const first = await live.tune('me');
  assert.equal(await live.skip(live.clock.time), live.clock.time);
  const second = await live.tune('me');
  assert.notEqual(second.slot.id, first.slot.id);
  assert.equal(second.moment.at, 0);
  live.clock.time += MIN;
  assert.equal(await live.skip(START + MIN), second.slot.start);
  const { now, next } = await live.guide();
  assert.equal(now?.start, second.slot.start, 'the channel did not move');
  for (let i = 1; i < next.length; i++) assert.equal(next[i].start, next[i - 1].end);
});

test('the list starts at the piece that holds the moment, and one Jarvis does not know is left alone', () => {
  const cut = trimList(list(4), 20);
  assert.equal(cut.start, 18);
  assert.deepEqual(cut.list.trim().split('\n'), ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXT-X-MEDIA-SEQUENCE:2',
    '#EXTINF:10, nodesc', '00002.ts', '#EXTINF:10, nodesc', '00003.ts', '#EXT-X-ENDLIST']);
  assert.equal(trimList(list(4), 0).start, 0);
  assert.deepEqual(trimList(list(4), 500), { list: list(4), start: 0 });
  assert.deepEqual(trimList('nonsense', 5), { list: 'nonsense', start: 0 });
});

test('an episode that is about to end is skipped', async () => {
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]));
  const { now } = await live.guide();
  live.clock.time = Number(now?.end) - 2000;
  const tuned = await live.tune('me');
  assert.equal(tuned.start, 0);
  assert.equal(tuned.slot.start, now?.end);
});

test('screens are limited, and one that went quiet is stopped and frees its place', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const live = channel(plex);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await live.tune('me')).id);
  await assert.rejects(live.tune('me'), /3 screens/);
  live.clock.time += 2 * MIN;
  await live.piece(ids[0], 'me', '00001.ts');
  live.clock.time += 2 * MIN;
  await live.tune('me');
  assert.equal(plex.calls.filter((c) => c.includes('/stop?')).length, 2, 'the one still playing is kept');
  assert.ok(!plex.calls.some((c) => c.includes(`/stop?session=${ids[0]}`)));
});

test('screens that tune in at the same moment share the limit, and a refused one takes no place', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const live = channel(plex);
  const tuned = await Promise.allSettled(Array.from({ length: 8 }, () => live.tune('me')));
  assert.equal(tuned.filter((r) => r.status === 'fulfilled').length, 3);
  assert.equal(plex.calls.filter((c) => c.includes('/start.m3u8')).length, 3);
  const empty = channel(fakePlex([]));
  for (let i = 0; i < 5; i++) await assert.rejects(empty.tune('me'), /nothing to show/);
});

test('a stream that does not start leaves nothing running', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  plex.state.startStatus = 500;
  const live = channel(plex);
  await assert.rejects(live.tune('me'), /could not start/);
  assert.ok(plex.calls.some((c) => c.includes('/stop?')));
});

/** @param {number} count @param {number} voices */
const spots = (count, voices) => Array.from({ length: count }, (_, i) => ({ id: `ad${i}`, seconds: 15, kind: `k${i % voices}`, voice: `v${i % voices}`, look: `l${i % voices}` }));
const ADS = spots(20, 10);
const SLOT = { ...program('a', 1), start: 0, end: 20 * MIN + 90000 };

test('ads: 90 seconds for half an hour, at the breaks, or after an episode without any', () => {
  for (const [breaks, places] of /** @type {[number[], number[]][]} */ ([
    [[], [1200]], [[400], [400, 1200]], [[300, 700], [300, 700]], [[300, 500, 700], [300, 500, 700]], [[5000], [1200]],
  ])) {
    const pods = planAds(SLOT, breaks, ADS, [], dice());
    assert.deepEqual(pods.map((p) => p.at), places);
    assert.equal(pods.reduce((sum, p) => sum + p.seconds, 0), 90);
    const shown = pods.flatMap((p) => p.ads.map((a) => a.id));
    assert.equal(new Set(shown).size, 6, 'no ad twice');
  }
  assert.deepEqual(planAds(SLOT, [300], []), []);
  const film = planAds(program('film', 1, { ms: 120 * MIN }), [1800, 3600, 5400], ADS, [], dice());
  assert.equal(film.reduce((sum, p) => sum + p.seconds, 0), 360);
});

test('ads: never the same voice twice in one break, and what ran lately waits', () => {
  for (let seed = 1; seed < 40; seed++) {
    for (const pod of planAds(SLOT, [300, 700], spots(12, 4), [], dice(seed))) assert.equal(new Set(pod.ads.map((a) => a.voice)).size, pod.ads.length);
  }
  const alike = spots(12, 12).map((a, i) => ({ ...a, look: i % 3 ? 'tape' : `l${i}` }));
  for (let seed = 1; seed < 40; seed++) assert.ok(planAds(SLOT, [], alike, [], dice(seed))[0].ads.filter((a) => a.look === 'tape').length < 2, 'nor the same look');
  assert.equal(planAds(SLOT, [], spots(10, 2))[0].ads.length, 2, 'a shorter break, sooner than the same voice again');
  const recent = ADS.slice(0, 14).map((a) => a.id);
  assert.ok(planAds(SLOT, [300, 700], ADS, recent, dice()).flatMap((p) => p.ads).every((a) => !recent.includes(a.id)));
  const own = Array.from({ length: 6 }, (_, i) => ({ id: `own${i}`, seconds: 15, kind: 'Your own', voice: '', look: '' }));
  assert.equal(planAds(SLOT, [], own)[0].ads.length, 6, 'nobody knows who speaks in the ads of the owner');
});

test('ads: with the real ones, a break has six different kinds, looks and voices, and nothing comes back soon', () => {
  const real = require('../scripts/ads.json').map((/** @type {any} */ a, /** @type {number} */ i) => ({ id: a.id, seconds: i % 4 ? 15 : 20, kind: a.kind, voice: a.voice, look: a.style }));
  let time = START;
  const s = createTvSchedule({ now: () => time, random: dice(9) });
  /** @type {string[]} */
  const shown = [];
  for (let i = 0; i < 300; i++) {
    const slot = s.pin(s.line(EPISODES, real)[0], i % 3 ? [300, 700] : [], real);
    for (const pod of slot.pods || []) {
      for (const key of /** @type {const} */ (['kind', 'voice', 'look'])) assert.equal(new Set(pod.ads.map((a) => a[key])).size, pod.ads.length, key);
      assert.ok(pod.seconds >= (i % 3 ? 30 : 75), `a break of ${pod.seconds} seconds`);
      shown.push(...pod.ads.map((a) => a.id));
    }
    time = slot.end;
  }
  const gaps = shown.map((id, i) => i - shown.lastIndexOf(id, i - 1)).filter((gap, i) => i && shown.indexOf(shown[i]) !== i);
  assert.ok(Math.min(...gaps) >= 25, `one came back after ${Math.min(...gaps)} others`);
});

test('the clock says whether the show or an ad is on', () => {
  const pods = planAds(SLOT, [300, 700], ADS, [], dice());
  assert.deepEqual(momentOf(SLOT, pods, 299000), { at: 299, pod: -1, into: 0 });
  assert.deepEqual(momentOf(SLOT, pods, 320000), { at: 300, pod: 0, into: 20 });
  assert.deepEqual(momentOf(SLOT, pods, 345000), { at: 300, pod: -1, into: 0 });
  assert.deepEqual(momentOf(SLOT, pods, 746000), { at: 700, pod: 1, into: 1 });
  assert.deepEqual(momentOf(SLOT, pods, 1289000), { at: 1199, pod: -1, into: 0 });
});

test('ads follow the settings, and stay as they are once a program has begun', async () => {
  const breaks = { found: [200, 600], saved: async () => breaks.found, scanEpisode: async () => /** @type {any} */ ({}) };
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { ads: { list: async () => ADS }, breaks, converter: converter() });
  await live.begin();
  live.change({ adsOff: ['k1', 'k3'] });
  const before = await live.tune('me');
  assert.deepEqual(before.pods.map((p) => p.at), [200, 600]);
  assert.ok(before.pods.every((p) => p.ads.every((a) => a.kind !== 'k1' && a.kind !== 'k3')));
  breaks.found = [100, 900];
  assert.deepEqual((await live.tune('me')).pods, before.pods);
  assert.equal(before.moment.at, 300 - before.pods[0].seconds);
  live.change({ ads: false });
  const after = await live.tune('me');
  assert.deepEqual(after.pods.map((p) => p.at), [200], 'the ads still to come are gone');
  assert.equal(after.slot.end, after.slot.start + 20 * MIN + before.pods[0].seconds * 1000);
  assert.ok((await live.guide()).next.every((s) => s.end - s.start === 20 * MIN));
});

test('breaks are looked for only while somebody watches, and not beside Plex on a small PC', async () => {
  /** @type {AbortSignal[]} */
  const scans = [];
  const breaks = { saved: async () => null, scanEpisode: (/** @type {string} */ _f, /** @type {any} */ { signal }) => { scans.push(signal); return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('stopped'))); }); } };
  const more = { ads: { list: async () => ADS }, breaks, searchAfterMs: 5 };
  const items = [plexItem('Show', 1), plexItem('Other', 2)];
  const live = channel(fakePlex(items), { ...more, converter: converter() });
  await live.guide();
  await tick(30);
  assert.equal(scans.length, 0, 'the tab alone starts nothing');
  const { id } = await live.tune('me');
  await tick(30);
  assert.equal(scans.length, 1, 'one at a time');
  await live.stop(id, 'me');
  assert.ok(scans[0].aborted);
  await tick(30);
  assert.equal(scans.length, 1);
  await channel(fakePlex(items), { ...more, cores: 2 }).tune('me');
  await tick(30);
  assert.equal(scans.length, 1);
});

test('ads after an episode move into it once its breaks are found', async () => {
  let known = /** @type {number[] | null} */ (null);
  const breaks = { saved: async () => known, scanEpisode: async () => { known = [100, 400, 900]; return /** @type {any} */ ({}); } };
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { ads: { list: async () => ADS }, breaks, searchAfterMs: 5, converter: converter() });
  await live.begin();
  const { id, pods, slot } = await live.tune('me');
  assert.deepEqual(pods.map((p) => p.at), [1200]);
  const end = slot.end;
  await tick(40);
  const after = live.alive(id, 'me');
  assert.deepEqual(after.pods.map((p) => p.at), [400, 900], 'not the one that is over');
  assert.deepEqual(after.pods.flatMap((p) => p.ads), pods.flatMap((p) => p.ads));
  assert.equal(after.slot?.end, end, 'what comes next does not move');
});

test('during the ads after an episode nothing is converted', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const live = channel(plex, { ads: { list: async () => ADS } });
  const { now } = await live.guide();
  live.clock.time = Number(now?.start) + 20 * MIN + 30000;
  const tuned = await live.tune('me');
  assert.equal(tuned.id, '');
  assert.deepEqual(tuned.moment, { at: 1200, pod: 0, into: 30 });
  assert.equal(plex.calls.length, 0);
});

test('ads: videos of a usable length, named after their file, and read again only when changed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-'));
  try {
    for (const name of ['One.mp4', 'long.mp4', 'broken.webm', 'notes.txt', 'Snooze-XL.mp4']) fs.writeFileSync(path.join(dir, name), name);
    let reads = 0;
    let time = 0;
    const lengthOf = async (/** @type {string} */ _exe, /** @type {string} */ file) => { reads += 1; return /One|Snooze/.test(file) ? 15 : file.includes('long') ? 600 : 0; };
    const ads = createAds({ dir, ffprobe: 'ffprobe', now: () => time, lengthOf });
    const [ad, made, ...rest] = await ads.list();
    assert.deepEqual({ ...ad, id: '' }, { id: '', seconds: 15, kind: 'Your own', voice: '', look: '' });
    assert.ok(made.kind !== 'Your own' && made.voice, 'the ads that come with Jarvis say what they are');
    assert.equal(rest.length, 0);
    assert.equal(await ads.file(ad.id), path.join(dir, 'One.mp4'));
    assert.equal(await createAds({ dir, ffprobe: 'ffprobe', lengthOf: async () => 15 }).file(ad.id), path.join(dir, 'One.mp4'), 'also as the first thing after a restart');
    assert.equal(await ads.file('nope'), null);
    time += 2 * MIN;
    await ads.list();
    assert.equal(reads, 4);
    assert.deepEqual(await createAds({ dir, ffprobe: null }).list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('over HTTP: no Plex key or address in answers, and a stream belongs to who started it', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { res.locals.user = { id: String(req.headers['x-user'] || 'me') }; next(); });
  app.use(liveTvRoutes({ liveTv: channel(plex), ads: { file: async (id) => (id === 'a'.repeat(12) ? __filename : null) } }));
  app.use(errorHandler(/** @type {any} */ ({ error() {}, warn() {}, info() {} })));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  const post = (/** @type {string} */ p, /** @type {object} */ body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const guide = await (await fetch(`${base}/livetv`)).json();
    assert.deepEqual(Object.keys(guide.now).sort(), ['about', 'end', 'episode', 'movie', 'season', 'show', 'start', 'thumb', 'title']);
    const tuned = await (await post('/livetv/tune', {})).json();
    assert.equal((await post('/livetv/tune', { at: 'noon' })).status, 400);
    assert.equal((await post('/livetv/alive', { id: tuned.id })).status, 200);
    assert.equal(typeof (await (await post('/livetv/skip', {})).json()).at, 'number');
    const options = await (await fetch(`${base}/livetv/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"movies":true}' })).json();
    assert.equal(options.settings.movies, true);
    assert.deepEqual(options.titles, [{ id: 'show', name: 'Show', movie: false, count: 1 }]);
    const stream = `${base}/livetv/stream/${tuned.id}`;
    const piece = await fetch(`${stream}/00001.ts`);
    assert.equal(piece.headers.get('content-type'), 'video/mp2t');
    assert.equal(await piece.text(), 'video');
    assert.equal((await fetch(`${stream}/00001.ts`, { headers: { 'x-user': 'other' } })).status, 404);
    for (const bad of ['..%2f..%2fstop', 'index.m3u8%3fa=1', 'x.ts']) assert.equal((await fetch(`${stream}/${bad}`)).status, 400, bad);
    assert.equal((await post('/livetv/stop', { id: 'x' })).status, 400);
    assert.equal(await (await fetch(`${base}/livetv/ad/${'a'.repeat(12)}`)).text(), fs.readFileSync(__filename, 'utf8'));
    for (const bad of ['b'.repeat(12), '..%2f..%2f.env']) assert.equal((await fetch(`${base}/livetv/ad/${bad}`)).status, 404);
    await post('/livetv/stop', { id: tuned.id });
    assert.equal((await fetch(`${stream}/index.m3u8`)).status, 404);
  } finally {
    server.close();
  }
});
