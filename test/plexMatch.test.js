'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPlexMatcher } = require('../src/plexMatch');

const FOLDER = 'C:\\Videos\\Movies\\Downloads\\www.Site.org - Cold Storage 2026 1080p';
const FILE = `${FOLDER}\\Cold Storage 2026 1080p.mkv`;

/** A tiny Plex with one movie whose TMDB id changes when a match is applied. */
function fakePlex({ startTmdb, matchResults, tmdbForGuid }) {
  const state = { tmdb: startTmdb, writes: /** @type {string[]} */ ([]) };
  const plex = {
    async json(/** @type {string} */ endpoint) {
      if (endpoint === '/library/sections') return { Directory: [{ key: '1', type: 'movie', agent: 'tv.plex.agents.movie' }] };
      if (endpoint.startsWith('/library/sections/1/all')) {
        return { Metadata: [{ ratingKey: '77', Media: [{ Part: [{ file: FILE }] }] }] };
      }
      if (endpoint.startsWith('/library/metadata/77/matches')) return { SearchResult: matchResults };
      if (endpoint.startsWith('/library/metadata/77')) {
        return { Metadata: [{ ratingKey: '77', Guid: state.tmdb ? [{ id: `tmdb://${state.tmdb}` }] : [] }] };
      }
      throw new Error(`unexpected ${endpoint}`);
    },
    async raw(/** @type {string} */ endpoint, /** @type {any} */ options = {}) {
      state.writes.push(`${options.method} ${endpoint}`);
      const guid = new URLSearchParams(endpoint.split('?')[1] || '').get('guid');
      if (guid) state.tmdb = tmdbForGuid[guid] ?? null;
      return new Response('', { status: 200 });
    },
  };
  return { plex, state };
}

const wanted = { tmdbId: 696393, type: /** @type {'movie'} */ ('movie'), title: 'Cold Storage', year: 2026 };
const results = [
  { guid: 'plex://movie/wrong', name: 'Storage', year: 2025 },
  { guid: 'plex://movie/right', name: 'Cold Storage', year: 2026 },
  { guid: 'plex://movie/old', name: 'Cold Storage', year: 2019 }, // year too far off: never tried
];

test('a download Plex matched correctly is left alone', async () => {
  const { plex, state } = fakePlex({ startTmdb: 696393, matchResults: results, tmdbForGuid: {} });
  const m = createPlexMatcher({ plex, sleep: async () => {} });
  assert.equal(await m.check('a'.repeat(40), FOLDER, { ...wanted, at: 0 }), true);
  assert.deepEqual(state.writes, []);
});

test('a mismatched download gets Fix Match + refresh until the TMDB id is right', async () => {
  const { plex, state } = fakePlex({
    startTmdb: null,
    matchResults: results,
    tmdbForGuid: { 'plex://movie/wrong': 5, 'plex://movie/right': 696393 },
  });
  let fixed = 0;
  const m = createPlexMatcher({ plex, sleep: async () => {}, onFixed: () => { fixed += 1; } });
  assert.equal(await m.check('a'.repeat(40), `${FOLDER}\\`, { ...wanted, at: 0 }), true);
  assert.equal(state.tmdb, 696393);
  assert.equal(fixed, 1);
  assert.equal(state.writes.filter((w) => w.includes('/match?')).length, 2);
  assert.ok(state.writes.every((w) => !w.includes('movie%2Fold')),'a candidate from the wrong year is never applied');
});

test("a download that isn't in Plex yet is checked again later", async () => {
  const { plex } = fakePlex({ startTmdb: null, matchResults: results, tmdbForGuid: {} });
  const m = createPlexMatcher({ plex, sleep: async () => {} });
  assert.equal(await m.check('a'.repeat(40), 'C:\\Videos\\Movies\\Downloads\\Something Else', { ...wanted, at: 0 }), false);
});

test('only downloads added from a title page with a TMDB id are remembered', () => {
  const { plex } = fakePlex({ startTmdb: null, matchResults: [], tmdbForGuid: {} });
  const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'match-')), 'titles.json');
  const m = createPlexMatcher({ plex, dataFile });
  m.remember('a'.repeat(40), { tmdbId: 696393, type: 'movie', title: 'Cold Storage', year: 2026 });
  m.remember('b'.repeat(40), { tmdbId: NaN, type: 'movie', title: 'x' });
  m.remember('not-a-hash', { tmdbId: 5, type: 'movie', title: 'x' });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(dataFile, 'utf8'))), ['a'.repeat(40)]);
});

test('a show that was in Plex before the download keeps its match', async () => {
  const added = 1_700_000_000;
  let oldest = added - 86400;
  /** @type {string[]} */
  const writes = [];
  const plex = {
    async json(/** @type {string} */ endpoint) {
      if (endpoint === '/library/sections') return { Directory: [{ key: '2', type: 'show', agent: 'tv.plex.agents.series' }] };
      if (endpoint.startsWith('/library/sections/2/all')) return { Metadata: [{ grandparentRatingKey: '20', Media: [{ Part: [{ file: 'C:\\TV\\Night Shift\\Season 01\\new.mkv' }] }] }] };
      if (endpoint === '/library/metadata/20/allLeaves') return { Metadata: [{ addedAt: oldest }, { addedAt: added + 60 }] };
      if (endpoint.startsWith('/library/metadata/20/matches')) return { SearchResult: [{ guid: 'plex://show/x', name: 'Night Shift: Paris' }] };
      return { Metadata: [{ ratingKey: '20', Guid: [{ id: 'tmdb://1' }] }] };
    },
    async raw(/** @type {string} */ endpoint) {
      writes.push(endpoint);
      return new Response('', { status: 200 });
    },
  };
  const m = createPlexMatcher({ plex: /** @type {any} */ (plex), sleep: async () => {} });
  const w = { tmdbId: 2, type: /** @type {'tv'} */ ('tv'), title: 'Night Shift: Paris', year: null, at: added * 1000 };
  assert.equal(await m.check('a'.repeat(40), 'C:\\TV\\Night Shift\\Season 01', w), true);
  assert.deepEqual(writes, [], 'its older episodes would have been renamed too');
  oldest = added + 30;
  await m.check('a'.repeat(40), 'C:\\TV\\Night Shift\\Season 01', w);
  assert.ok(writes.length > 0, 'nothing older: the match is fixed as before');
});
