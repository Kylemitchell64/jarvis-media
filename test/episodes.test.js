'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEpisodes, releaseScope, skipUnwantedEpisodes } = require('../src/episodes');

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
  assert.equal(releaseScope('Smiling Friends S01-S02', 3).kind, 'seasons');
});

test('parseEpisodes: episodes, multi-episode files and season packs', () => {
  assert.deepEqual(parseEpisodes('Its.Always.Sunny.in.Philadelphia.S18E03.1080p.WEB.h264'), { season: 18, episodes: [3] });
  assert.deepEqual(parseEpisodes('Show S01E01-E03 1080p'), { season: 1, episodes: [1, 2, 3] });
  assert.deepEqual(parseEpisodes('Show.S01E01E02.720p'), { season: 1, episodes: [1, 2] });
  assert.deepEqual(parseEpisodes('Its Always Sunny in Philadelphia S18 1080p WEB'), { season: 18, episodes: [] });
  assert.equal(parseEpisodes('Corporate Retreat 2026 1080p'), null);
  assert.deepEqual(parseEpisodes('Its Always Sunny in Philadelphia Season 18 720p'), { season: 18, episodes: [] });
  assert.deepEqual(parseEpisodes('Its Always Sunny - 18x03 - Title.mkv'), { season: 18, episodes: [3] });
  assert.equal(parseEpisodes('Show S01-S16 Complete'), null);
  assert.equal(parseEpisodes('Show Season 1-3 1080p'), null);
  assert.deepEqual(parseEpisodes('Show S02 1080p DDP5.1x264'), { season: 2, episodes: [] }, '5.1x264 is audio and codec, not 1x26');
});

test('skipUnwantedEpisodes: only the missing episodes of that season are downloaded', async () => {
  /** @type {string[]} */
  const posts = [];
  const files = [
    { index: 0, name: 'Pack/Show.S18E01.mkv' },
    { index: 1, name: 'Pack/Show.S18E02.mkv' },
    { index: 2, name: 'Pack/Show.S18E03.mkv' },
    { index: 3, name: 'Pack/Show.S18E04.mkv' },
    { index: 4, name: 'Pack/Show.S17E08.mkv' },
    { index: 5, name: 'Pack/info.nfo' },
  ];
  let calls = 0;
  const qbt = {
    async call(/** @type {string} */ endpoint, /** @type {any} */ options) {
      if (endpoint.startsWith('/api/v2/torrents/files')) return (calls += 1) === 1 ? [] : files; // file list arrives later
      posts.push(options.body);
      return 'Ok.';
    },
  };
  const skipped = await skipUnwantedEpisodes({ qbt, hash: 'h', season: 18, want: [3, 4], sleep: async () => {} });
  assert.equal(skipped, 3);
  assert.deepEqual(posts, ['hash=h&id=0|1|4&priority=0']);
});
