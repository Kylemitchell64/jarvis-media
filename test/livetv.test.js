'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createAds } = require('../src/ads');
const { createLiveTv, lineup, momentOf, planAds, shuffle, trimList } = require('../src/livetv');
const { liveTvRoutes } = require('../src/routes/livetv');
const { errorHandler } = require('../src/security');

const MIN = 60 * 1000;
/** @param {string} show @param {number} n @param {number} [ms] */
const episode = (show, n, ms = 20 * MIN) => ({ id: `${show}|1|${n}`, key: String(n), show, season: 1, episode: n, title: '', thumb: '', ms, file: '' });
const EPISODES = ['a', 'b', 'c'].flatMap((show) => [1, 2, 3, 4].map((n) => episode(show, n)));

/** @param {string} show @param {number} n @param {object} [more] */
const plexItem = (show, n, more = {}) => ({
  ratingKey: String(n), grandparentTitle: show, parentIndex: 1, index: n, duration: 20 * MIN, title: `Part ${n}`,
  grandparentThumb: '/library/metadata/1/thumb/1', Media: [{ Part: [{ file: `/tv/${show}/${n}.mkv` }] }], ...more,
});

/** As Plex writes it, with pieces that do not divide evenly. */
const list = (pieces = 150) => ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXT-X-START:TIME-OFFSET=300.000000', '#EXT-X-MEDIA-SEQUENCE:0',
  ...Array.from({ length: pieces }, (_, i) => [`#EXTINF:${i ? 10 : 8}, nodesc`, `${String(i).padStart(5, '0')}.ts`]).flat(), '#EXT-X-ENDLIST', ''].join('\n');

function fakePlex(/** @type {any[]} */ items) {
  /** @type {string[]} */
  const calls = [];
  const state = { startStatus: 200 };
  return {
    calls,
    state,
    json: async (/** @type {string} */ p) => (p === '/library/sections'
      ? { Directory: [{ type: 'show', key: '2' }, { type: 'movie', key: '1' }] }
      : { Metadata: items }),
    raw: async (/** @type {string} */ p) => {
      calls.push(p);
      if (p.includes('/start.m3u8')) return new Response('#EXTM3U', { status: state.startStatus });
      return new Response(p.endsWith('.ts') ? 'video' : list());
    },
  };
}

/** @param {any} plex @param {object} [more] */
const channel = (plex, more = {}) => createLiveTv({ plex, now: () => 5 * MIN, cores: 8, ...more });

test('every episode plays once a round, and a show does not follow itself while another is left', () => {
  const round = shuffle(EPISODES, 7);
  assert.equal(new Set(round.map((e) => e.id)).size, EPISODES.length);
  assert.notDeepEqual(round, shuffle(EPISODES, 8), 'the next round has another order');
  const uneven = shuffle([...EPISODES, ...[5, 6, 7].map((n) => episode('a', n))], 1);
  assert.equal(uneven.length, 15);
});

test('the order in which Plex lists the episodes does not matter, so two computers agree', () => {
  const at = 1_800_000_000_000;
  assert.deepEqual(lineup(EPISODES, at, 6), lineup([...EPISODES].reverse(), at, 6));
});

test('the lineup has no gaps, also from one round into the next', () => {
  const total = EPISODES.length * 20 * MIN;
  const slots = lineup(EPISODES, total * 5 - MIN, 4);
  assert.ok(slots[0].start <= total * 5 - MIN && slots[0].end > total * 5 - MIN);
  for (let i = 1; i < slots.length; i++) assert.equal(slots[i].start, slots[i - 1].end);
  assert.deepEqual(lineup([], 1, 3), []);
});

test('extras, unreadable lengths, second copies and media on a computer that is off are left out', async () => {
  const plex = fakePlex([
    plexItem('Show', 1), plexItem('Show', 1, { ratingKey: '99' }), plexItem('Show', 2, { parentIndex: 0 }),
    plexItem('Show', 3, { duration: undefined }), plexItem('Away', 4),
  ]);
  const live = channel(plex, { isHidden: (/** @type {string[]} */ files) => files.some((f) => f.includes('Away')) });
  const guide = await live.guide();
  assert.equal(guide.now?.show, 'Show');
  assert.ok(guide.next.every((s) => s.id === 'show|1|1'));
});

test('tuning in starts at the current moment, and a small PC gets a smaller picture', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const tuned = await channel(plex).tune('me');
  assert.equal(tuned.start, 298, 'the piece that holds the moment starts a little earlier');
  const start = plex.calls.find((c) => c.includes('/start.m3u8')) || '';
  assert.match(start, /offset=300&/);
  assert.match(start, /1920x1080/);
  const small = fakePlex([plexItem('Show', 1)]);
  await channel(small, { cores: 4 }).tune('me');
  assert.ok(small.calls.some((c) => c.includes('1280x720')));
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
  const plex = fakePlex([plexItem('Show', 1), plexItem('Other', 2)]);
  const tuned = await channel(plex, { now: () => 20 * MIN - 2000 }).tune('me');
  assert.equal(tuned.start, 0);
  assert.equal(tuned.slot.start, 20 * MIN);
});

test('screens are limited, and one that went quiet is stopped and frees its place', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  let time = 5 * MIN;
  const live = channel(plex, { now: () => time });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await live.tune('me')).id);
  await assert.rejects(live.tune('me'), /3 screens/);
  time += 2 * MIN;
  await live.piece(ids[0], 'me', '00001.ts');
  time += 2 * MIN;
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
  for (let i = 0; i < 5; i++) await assert.rejects(empty.tune('me'), /no episodes/);
});

test('a stream that does not start leaves nothing running', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  plex.state.startStatus = 500;
  const live = channel(plex);
  await assert.rejects(live.tune('me'), /could not start/);
  assert.ok(plex.calls.some((c) => c.includes('/stop?')));
});

const ADS = Array.from({ length: 10 }, (_, i) => ({ id: `ad${i}`, seconds: 15 }));
const SLOT = { ...episode('a', 1), start: 0, end: 20 * MIN + 90000 };

test('ads always take 90 seconds, at the breaks, or after an episode without any', () => {
  for (const [breaks, places] of /** @type {[number[], number[]][]} */ ([
    [[], [1200]], [[400], [400, 1200]], [[300, 700], [300, 700]], [[300, 500, 700, 900], [300, 500, 700, 900]], [[5000], [1200]],
  ])) {
    const pods = planAds(SLOT, breaks, ADS);
    assert.deepEqual(pods.map((p) => p.at), places);
    assert.equal(pods.reduce((sum, p) => sum + p.seconds, 0), 90);
    const shown = pods.flatMap((p) => p.ads.map((a) => a.id));
    assert.equal(shown.length, 6);
    assert.equal(new Set(shown).size, 6, 'no ad twice while others are left');
  }
  assert.deepEqual(planAds(SLOT, [300], []), []);
  const long = planAds(SLOT, [300, 700], [{ id: 'x', seconds: 40 }]);
  assert.deepEqual(long.map((p) => p.ads.length), [1, 1], 'an ad that does not fill the break is not repeated in it');
});

test('the clock says whether the show or an ad is on', () => {
  const pods = planAds(SLOT, [300, 700], ADS);
  assert.deepEqual(momentOf(SLOT, pods, 299000), { at: 299, pod: -1, into: 0 });
  assert.deepEqual(momentOf(SLOT, pods, 320000), { at: 300, pod: 0, into: 20 });
  assert.deepEqual(momentOf(SLOT, pods, 345000), { at: 300, pod: -1, into: 0 });
  assert.deepEqual(momentOf(SLOT, pods, 746000), { at: 700, pod: 1, into: 1 });
  assert.deepEqual(momentOf(SLOT, pods, 1289000), { at: 1199, pod: -1, into: 0 });
});

test('a finished scan moves the ads, not the channel', async () => {
  /** @type {string[]} */
  const scanned = [];
  let found = /** @type {number[] | null} */ (null);
  const breaks = { saved: async () => found, scanEpisode: async (/** @type {string} */ f) => { scanned.push(f); return /** @type {any} */ ({}); } };
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { ads: { list: async () => ADS }, breaks });
  const before = await live.tune('me');
  found = [200, 600];
  const after = await live.tune('me');
  assert.equal(before.slot.end, after.slot.end);
  assert.equal(before.moment.at, 300);
  assert.equal(after.moment.at, 300 - 45, 'the break at 200 has already been shown');
  await live.guide();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.ok(scanned.length === 0, 'not while two screens play');
});

test('coming episodes are scanned when someone looks at the guide', async () => {
  /** @type {string[]} */
  const scanned = [];
  const breaks = { saved: async () => null, scanEpisode: async (/** @type {string} */ f) => { scanned.push(f); throw new Error('unreadable'); } };
  const live = channel(fakePlex([plexItem('Show', 1), plexItem('Other', 2)]), { ads: { list: async () => ADS }, breaks });
  await live.guide();
  await live.guide();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(scanned.length, 6, 'once, and a file that fails does not stop the others');
});

test('during the ads after an episode nothing is converted', async () => {
  const plex = fakePlex([plexItem('Show', 1)]);
  const tuned = await channel(plex, { now: () => 20 * MIN + 30000, ads: { list: async () => ADS } }).tune('me');
  assert.equal(tuned.id, '');
  assert.deepEqual(tuned.moment, { at: 1200, pod: 0, into: 30 });
  assert.equal(plex.calls.length, 0);
});

test('ads: videos of a usable length, named after their file, and read again only when changed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-'));
  try {
    for (const name of ['One.mp4', 'long.mp4', 'broken.webm', 'notes.txt']) fs.writeFileSync(path.join(dir, name), name);
    let reads = 0;
    let time = 0;
    const lengthOf = async (/** @type {string} */ _exe, /** @type {string} */ file) => { reads += 1; return file.includes('One') ? 15 : file.includes('long') ? 600 : 0; };
    const ads = createAds({ dir, ffprobe: 'ffprobe', now: () => time, lengthOf });
    const [ad, ...rest] = await ads.list();
    assert.equal(ad.seconds, 15);
    assert.equal(rest.length, 0);
    assert.equal(await ads.file(ad.id), path.join(dir, 'One.mp4'));
    assert.equal(await createAds({ dir, ffprobe: 'ffprobe', lengthOf: async () => 15 }).file(ad.id), path.join(dir, 'One.mp4'), 'also as the first thing after a restart');
    assert.equal(await ads.file('nope'), null);
    time += 2 * MIN;
    await ads.list();
    assert.equal(reads, 3);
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
    assert.deepEqual(Object.keys(guide.now).sort(), ['end', 'episode', 'season', 'show', 'start', 'thumb', 'title']);
    const tuned = await (await post('/livetv/tune', {})).json();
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
