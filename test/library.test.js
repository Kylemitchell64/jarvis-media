'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLibrary, buildOwned, airedEpisodeCount, toHomeCards, tmdbIdOf } = require('../src/library');
const { plexFixture } = require('./helpers');

/** @param {Record<string, unknown>} fixture */
const reader = (fixture) => async (/** @type {string} */ endpoint) => {
  if (!(endpoint in fixture)) throw new Error(`unexpected Plex call: ${endpoint}`);
  return fixture[endpoint];
};

test('buildLibrary: movies, shows, seasons and episodes with sizes rolled up', async () => {
  const lib = await buildLibrary(reader(plexFixture()), () => 123);
  assert.equal(lib.ts, 123);

  assert.deepEqual(lib.movies.map((m) => [m.key, m.title, m.tmdbId, m.size, m.watched]), [
    ['10', 'Heat', 949, 5000, true],
    ['11', 'Home Video', null, 700, false],
  ]);

  const [wire] = lib.shows;
  assert.equal(wire.tmdbId, 1438);
  assert.equal(wire.size, 3010);
  assert.equal(wire.episodeCount, 3);
  assert.equal(wire.watchedCount, 1);
  assert.equal(wire.lastViewedAt, 900, 'taken from the most recently watched episode');
  assert.equal(wire.addedAt, 300, 'taken from the newest episode');
  assert.deepEqual(wire.seasons.map((s) => [s.index, s.size]), [[0, 10], [1, 3000]], 'seasons sorted, specials first');
  assert.deepEqual(wire.seasons[1].episodes.map((e) => e.index), [1, 2], 'episodes sorted');
});

test('buildLibrary: the delete index names every level and lists exactly its files', async () => {
  const { index } = await buildLibrary(reader(plexFixture()));
  assert.deepEqual(index.get('10'), { type: 'movie', title: 'Heat', size: 5000, files: ['C:\\m\\Heat.mkv'] });
  assert.equal(index.get('31')?.title, 'The Wire – S01E01');
  assert.equal(index.get('22')?.title, 'The Wire – Season 1');
  assert.deepEqual(index.get('22')?.files.sort(), ['C:\\tv\\s01e01.mkv', 'C:\\tv\\s01e02.mkv']);
  assert.equal(index.get('20')?.files.length, 3);
  assert.equal(index.get('20')?.size, 3010);
  assert.equal(index.has('3'), false, 'section ids are not deletable keys');
});

test('buildLibrary: tolerates sparse Plex data without throwing', async () => {
  const lib = await buildLibrary(reader({
    '/library/sections': { Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'show' }, { key: '../x', type: 'movie' }] },
    '/library/sections/1/all?includeGuids=1': { Metadata: [{ ratingKey: 5 }] },
    '/library/sections/2/all?includeGuids=1': {},
    '/library/sections/2/all?type=3': { Metadata: [{ ratingKey: '7', parentRatingKey: 'gone' }] },
    '/library/sections/2/all?type=4': { Metadata: [{ ratingKey: '8', grandparentRatingKey: 'gone', parentRatingKey: '7' }] },
  }));
  assert.deepEqual(lib.movies[0], {
    key: '5', title: 'Untitled', year: null, tmdbId: null, thumb: '', size: 0,
    resolution: '', addedAt: 0, lastViewedAt: 0, watched: false, slug: '',
  });
  assert.deepEqual(lib.shows, []);
  assert.equal(lib.index.size, 1, 'orphan seasons and episodes are ignored');
});

test('tmdbIdOf: only a well-formed tmdb:// guid counts', () => {
  assert.equal(tmdbIdOf({ Guid: [{ id: 'imdb://tt1' }, { id: 'tmdb://603' }] }), 603);
  assert.equal(tmdbIdOf({ Guid: [{ id: 'tmdb://abc' }] }), null);
  assert.equal(tmdbIdOf({ Guid: [{}] }), null);
  assert.equal(tmdbIdOf({}), null);
});

test('airedEpisodeCount: earlier seasons in full plus the latest aired episode; specials excluded', () => {
  const show = {
    seasons: [
      { season_number: 0, episode_count: 9 },
      { season_number: 1, episode_count: 10 },
      { season_number: 2, episode_count: 12 },
      { season_number: 3, episode_count: 8 },
    ],
    last_episode_to_air: { season_number: 3, episode_number: 2 },
  };
  assert.equal(airedEpisodeCount(show), 24);
  assert.equal(airedEpisodeCount({ seasons: [] }), null);
  assert.equal(airedEpisodeCount({ last_episode_to_air: { season_number: 1, episode_number: 1 } }), null);
  assert.equal(airedEpisodeCount(null), null);
});

test('buildOwned: a show is complete only when every aired regular episode is there', async () => {
  const lib = await buildLibrary(reader(plexFixture()));
  const twoAired = await buildOwned(lib, async () => 2);
  assert.deepEqual(twoAired.movies, { 949: { key: '10', size: 5000, resolution: '1080', slug: '' } }, 'unmatched movies are left out');
  assert.deepEqual(twoAired.shows[1438], { key: '20', have: 2, aired: 2, complete: true, seasons: { 1: [1, 2] }, slug: '' });

  assert.equal((await buildOwned(lib, async () => 13)).shows[1438].complete, false);

  const unknown = await buildOwned(lib, async () => { throw new Error('TMDB down'); });
  assert.equal(unknown.shows[1438].aired, null);
  assert.equal(unknown.shows[1438].complete, false, 'unknown is never treated as complete');
});

test('toHomeCards: movies, episodes and seasons map to cards that open the right library item', () => {
  const cards = toHomeCards([
    { type: 'movie', ratingKey: 10, title: 'Heat', year: 1995, thumb: '/t', viewOffset: 30, duration: 120 },
    { type: 'episode', ratingKey: 31, grandparentRatingKey: 20, grandparentTitle: 'The Wire', parentIndex: 1, index: 2, title: 'The Detail', grandparentThumb: '/g', viewOffset: 500, duration: 100 },
    { type: 'season', ratingKey: 22, parentRatingKey: 20, parentTitle: 'The Wire', title: 'Season 1' },
    { type: 'clip', ratingKey: 99 },
  ]);
  assert.equal(cards.length, 3, 'unknown types are skipped');
  assert.deepEqual(cards[0], { key: '10', kind: 'movie', libraryKey: '10', title: 'Heat', subtitle: '1995', thumb: '/t', progress: 0.25 });
  assert.equal(cards[1].libraryKey, '20');
  assert.equal(cards[1].subtitle, 'S1 · E2 · The Detail');
  assert.equal(cards[1].progress, 1, 'progress is clamped');
  assert.deepEqual([cards[2].kind, cards[2].libraryKey, cards[2].subtitle], ['show', '20', 'Season 1']);
});
