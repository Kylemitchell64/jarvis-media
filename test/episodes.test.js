'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseEpisodes, releaseScope, createEpisodeSkips } = require('../src/episodes');

test('releaseScope: labels a release by the part of the show it holds', () => {
  const label = (/** @type {string} */ n, seasons = 3) => releaseScope(n, seasons).label;
  assert.equal(label('Smiling Friends S02 1080p AMZN WEB-DL'), 'S2');
  assert.equal(label('Smiling Friends S01E05 1080p WEB-DL'), 'S1 E5');
  assert.equal(label('Smiling Friends S01E01-E03 1080p'), 'S1 E1–E3');
  assert.equal(label('Smiling Friends S01-S03 1080p WEB-DL'), 'All seasons');
  assert.equal(label('Smiling Friends Season 1-2 720p'), 'S1–S2');
  assert.equal(label('Smiling Friends Complete Series 1080p'), 'All seasons');
  assert.equal(label('Smiling Friends S01 COMPLETE 1080p'), 'S1', 'one complete season, not the show');
  assert.equal(label('Smiling Friends S01 1080p', 1), 'All seasons', 'a one-season show');
  assert.equal(releaseScope('Smiling Friends S01-S03', 3).kind, 'complete');
  assert.equal(label('Show S01 S02 S03 COMPLETE', 10), 'S1–S3', 'complete seasons, not the complete show');
  assert.equal(label('Show S01 S02 S03'), 'All seasons');
  assert.equal(label('[Group] Show S1 - 05 (1080p)'), 'S1 E5', 'one episode, not seasons 1 to 5');
  assert.deepEqual(parseEpisodes('[Group] Show S2 - 05 (1080p)'), { season: 2, episodes: [5] });
  assert.equal(label('Show S01 - S05 1080p', 5), 'All seasons');
  assert.equal(label('Show S01-05 1080p', 5), 'All seasons');
  assert.equal(label('Show S01 - 1080p'), 'S1');
  assert.equal(label('Show S01 - 09 Complete 1080p', 9), 'All seasons', 'a package, not episode 9');
  assert.equal(label('Show S01 - 03 Complete 1080p', 9), 'S1–S3');
  assert.equal(parseEpisodes('Show S01 - 09 Complete 1080p'), null);
  assert.equal(label('The Complete Show S1 - 05 (1080p)'), 'S1 E5', 'the word is in the title');
  assert.equal(releaseScope('Smiling Friends S01-S02', 3).kind, 'seasons');
});

test('releaseScope: one season named in words is not the whole show', () => {
  for (const [name, season] of /** @type {[string, number][]} */ ([
    ['Show - The Complete 1st Season - GRP', 1], ['Show First Season', 1], ['Show.2nd.Season.1080p', 2],
    ['Show Season One', 1], ['Show Complete Second Season', 2], ['Show Season 1 Complete', 1], ['Show_Twentieth_Season', 20],
  ])) {
    assert.deepEqual(parseEpisodes(name), { season, episodes: [] }, name);
    assert.equal(releaseScope(name, 30).kind, 'season', name);
  }
  assert.equal(releaseScope('Show The Complete First Season', 1).kind, 'complete', 'a one-season show');
  for (const name of ['Show Complete Seasons One to Five', 'Show 1st to 5th Season Complete', 'Show First and Second Season']) {
    assert.equal(parseEpisodes(name), null, name);
    assert.equal(releaseScope(name, 8).kind, 'unknown', name);
  }
  for (const name of ['Show Complete Series', 'Show All Seasons', 'Show INTEGRALE']) {
    assert.equal(releaseScope(name, 8).kind, 'complete', name);
  }
  assert.equal(parseEpisodes('[Group] Show 2nd Season - 05 (1080p)'), null, 'one episode, not a pack');
});

test('parseEpisodes: episodes, multi-episode files and season packs', () => {
  assert.deepEqual(parseEpisodes('Its.Always.Sunny.in.Philadelphia.S18E03.1080p.WEB.h264'), { season: 18, episodes: [3] });
  assert.deepEqual(parseEpisodes('Show S01E01-E03 1080p'), { season: 1, episodes: [1, 2, 3] });
  assert.deepEqual(parseEpisodes('Show.S01E01-02.mkv'), { season: 1, episodes: [1, 2] });
  assert.deepEqual(parseEpisodes('Show.S01E01-1080p.mkv'), { season: 1, episodes: [1] });
  assert.deepEqual(parseEpisodes('Show S01E05-02 x'), { season: 1, episodes: [5] });
  assert.equal(parseEpisodes('Show S01 to S05 1080p'), null);
  assert.deepEqual(parseEpisodes('Show.S01E01E02.720p'), { season: 1, episodes: [1, 2] });
  assert.deepEqual(parseEpisodes('Its Always Sunny in Philadelphia S18 1080p WEB'), { season: 18, episodes: [] });
  assert.equal(parseEpisodes('Corporate Retreat 2026 1080p'), null);
  assert.deepEqual(parseEpisodes('Its Always Sunny in Philadelphia Season 18 720p'), { season: 18, episodes: [] });
  assert.deepEqual(parseEpisodes('Its Always Sunny - 18x03 - Title.mkv'), { season: 18, episodes: [3] });
  assert.equal(parseEpisodes('Show S01-S16 Complete'), null);
  assert.equal(parseEpisodes('Show Season 1-3 1080p'), null);
  assert.deepEqual(parseEpisodes('Show S02 1080p DDP5.1x264'), { season: 2, episodes: [] }, '5.1x264 is audio and codec, not 1x26');
  assert.deepEqual(parseEpisodes('Show_S04E05_Title.mkv'), { season: 4, episodes: [5] }, 'underscores separate words too');
  assert.deepEqual(parseEpisodes('Show_S04_1080p'), { season: 4, episodes: [] });
  assert.equal(parseEpisodes('Show_S01-S05_1080p'), null);
});

const PACK = [
  { index: 0, name: 'Pack/Show.S18E01.mkv' },
  { index: 1, name: 'Pack/Show.S18E02.mkv' },
  { index: 2, name: 'Pack/Show.S18E03.mkv' },
  { index: 3, name: 'Pack/Show.S18E04.mkv' },
  { index: 4, name: 'Pack/Show.S17E08.mkv' },
  { index: 5, name: 'Pack/info.nfo' },
];

/** qBittorrent with one pack; `files` is what it says about it. */
function fakeQbt() {
  const state = { files: /** @type {any} */ ([]), /** @type {string[]} */ posts: [], list: [{ hash: 'another' }], answer: 'Ok.' };
  const call = async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
    if (endpoint.startsWith('/api/v2/torrents/files')) return state.files;
    if (endpoint === '/api/v2/torrents/info') return state.list;
    state.posts.push(`${endpoint.split('/').pop()} ${options.body}`);
    return state.answer;
  };
  return { state, call };
}

test('episode skips: only the missing episodes of that season are downloaded, however late the file list comes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-skips-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'episode-skips.json');
  const qbt = fakeQbt();
  let clock = 0;
  await createEpisodeSkips({ qbt, file, now: () => clock }).add('h', 18, [3, 4]);
  assert.deepEqual(qbt.state.posts, []);

  clock = 50 * 60 * 1000;
  qbt.state.files = PACK;
  const afterRestart = createEpisodeSkips({ qbt, file, now: () => clock });
  await afterRestart.check();
  await afterRestart.check();
  assert.deepEqual(qbt.state.posts, ['filePrio hash=h&id=0|1|4&priority=0']);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
});

test('episode skips: a pack added stopped is started once the other episodes are off, also after a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-skips-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'episode-skips.json');
  const qbt = fakeQbt();
  await createEpisodeSkips({ qbt, file }).add('h', 18, [3, 4], true);
  assert.deepEqual(qbt.state.posts, [], 'not started before its file list is there');
  qbt.state.files = PACK;
  const afterRestart = createEpisodeSkips({ qbt, file });
  await afterRestart.check();
  await afterRestart.check();
  assert.deepEqual(qbt.state.posts, ['filePrio hash=h&id=0|1|4&priority=0', 'start hashes=h']);
});

test('episode skips: a held pack that qBittorrent would not start is started in a later round', async () => {
  const qbt = fakeQbt();
  qbt.state.files = PACK;
  let refuse = true;
  const call = async (/** @type {string} */ endpoint, /** @type {any} */ options) => {
    if (endpoint.endsWith('/start') && refuse) return 'Forbidden';
    return qbt.call(endpoint, options);
  };
  const skips = createEpisodeSkips({ qbt: { ...qbt, call } });
  await skips.add('h', 18, [3, 4], true);
  assert.ok(!qbt.state.posts.some((/** @type {string} */ p) => p.startsWith('start')), 'refused');
  refuse = false;
  await skips.check();
  assert.equal(qbt.state.posts.at(-1), 'start hashes=h');
});

test('episode skips: a torrent that was removed is forgotten', async () => {
  const qbt = fakeQbt();
  let clock = 0;
  const skips = createEpisodeSkips({ qbt, now: () => clock });
  qbt.state.files = 'Not Found';
  await skips.add('h', 18, [3]);
  await skips.check();
  clock = 2 * 60 * 1000;
  await skips.check();
  qbt.state.files = PACK;
  await skips.check();
  assert.deepEqual(qbt.state.posts, []);
});

test('episode skips: a qBittorrent that is still starting, or refuses, is asked again', async () => {
  const qbt = fakeQbt();
  let clock = 0;
  const skips = createEpisodeSkips({ qbt, now: () => clock });
  qbt.state.files = 'Not Found';
  qbt.state.list = [];
  await skips.add('h', 18, [3, 4]);
  clock = 60 * 60 * 1000;
  await skips.check();
  await skips.check();
  qbt.state.files = PACK;
  qbt.state.answer = 'Conflict';
  await skips.check();
  qbt.state.answer = 'Ok.';
  await skips.check();
  await skips.check();
  assert.deepEqual(qbt.state.posts, Array(2).fill('filePrio hash=h&id=0|1|4&priority=0'));
});

test('episode skips: files switched back on have to fit on the drive', async () => {
  const qbt = fakeQbt();
  const skips = createEpisodeSkips({ qbt });
  qbt.state.files = PACK.map((f) => ({ ...f, size: 5, priority: 0 }));
  await assert.rejects(skips.include('h', 18, [2, 3], async (bytes) => { throw new Error(`no room for ${bytes}`); }), /no room for 10/);
  assert.deepEqual(qbt.state.posts, []);
});

test('episode skips: more episodes of a pack that is there already are switched on', async () => {
  const qbt = fakeQbt();
  const skips = createEpisodeSkips({ qbt });
  await skips.add('h', 18, [3]);
  await skips.include('h', 18, [4]); // before its file list is there
  qbt.state.files = PACK;
  await skips.check();
  assert.deepEqual(qbt.state.posts.splice(0), ['filePrio hash=h&id=0|1|4&priority=0']);

  qbt.state.files = PACK.map((f) => ({ ...f, priority: [0, 1, 4].includes(f.index) ? 0 : 1 }));
  await skips.include('h', 18, [2, 3]);
  assert.deepEqual(qbt.state.posts, ['filePrio hash=h&id=1&priority=1', 'start hashes=h']);
});

test('episode skips: a pack whose files are named with underscores', async () => {
  const qbt = fakeQbt();
  const skips = createEpisodeSkips({ qbt });
  await skips.add('h', 4, [5]);
  qbt.state.files = [4, 5, 6].map((e, index) => ({ index, name: `Pack/Show_S04E0${e}_Title.mkv`, size: 5, priority: 1 }));
  await skips.check();
  assert.deepEqual(qbt.state.posts, ['filePrio hash=h&id=0|2&priority=0']);
});
