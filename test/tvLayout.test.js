'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createFolderBook, planTvSave, seasonOf, safeFolderName } = require('../src/tvLayout');

test('seasonOf: one season or episode gives its number, several seasons give null', () => {
  assert.equal(seasonOf('VisionQuest- 2026 -S01- 1080p-DSNP-WEB-DL-x265-EAC3-Atmos-5-1-Silence - QxR '), 1);
  assert.equal(seasonOf('VisionQuest (2026) S01 (1080p DSNP WEB-DL x265 10bit EAC3 Atmos 5.1 Silence)'), 1);
  assert.equal(seasonOf('South.Park.S05E03.1080p.WEB'), 5);
  assert.equal(seasonOf('The Office Season 4 1080p'), 4);
  assert.equal(seasonOf('Some_Show_S04_1080p'), 4);
  assert.equal(seasonOf('Some_Show_S01-S05_1080p'), null);
  assert.equal(seasonOf('The.Office.S01.Complete.1080p'), 1);
  assert.equal(seasonOf('Workaholics S01-S07 1080p'), null);
  assert.equal(seasonOf('Workaholics S01-07 1080p'), null);
  assert.equal(seasonOf('Attack on Titan Season 1-3 1080p'), null);
  assert.equal(seasonOf('Show S01 to S05 Complete 1080p'), null);
  assert.equal(seasonOf('Show Season 1 to 5 1080p'), null);
  assert.equal(seasonOf('Show S01 S02 S03 1080p'), null);
  assert.equal(seasonOf('Show S01 - 09 Complete 1080p'), null);
  assert.equal(seasonOf('[Group] Show S2 - 05 (1080p)'), 2);
  assert.equal(seasonOf('Road to Avonlea S02 1080p'), 2);
  assert.equal(seasonOf('Some Show Complete Series 1080p'), null);
  assert.equal(seasonOf(''), null);
});

test('show folder: where its episodes are already, else its own name; a spin-off or remake gets its own', async () => {
  const tvRoot = path.resolve('tv');
  const listFolders = async () => ['Its Always Sunny', 'The Office', 'The Walking Dead', 'Night Shift', '全职'];
  const shows = [
    { tmdbId: 1, files: [path.join(tvRoot, 'Its Always Sunny', 'Season 01', 'a.mkv')] },
    { tmdbId: 2, files: [path.join(tvRoot, 'Night Shift', 'Season 01', 'a.mkv')] },
  ];
  const folder = async (/** @type {any} */ show) => path.basename((await planTvSave({ tvRoot, listFolders, shows, ...show })).savepath);
  assert.equal(await folder({ title: "It's Always Sunny in Philadelphia", tmdbId: 1, year: 2005 }), 'Its Always Sunny');
  assert.equal(await folder({ title: 'the office' }), 'The Office');
  assert.equal(await folder({ title: 'The Walking Dead: Daryl Dixon', tmdbId: 3 }), 'The Walking Dead Daryl Dixon');
  assert.equal(await folder({ title: 'Night Shift', tmdbId: 2, year: 1999 }), 'Night Shift');
  assert.equal(await folder({ title: '進撃' }), '進撃', 'no Latin letters does not mean the same name');
  assert.equal(await folder({ title: 'Night Shift', tmdbId: 9, year: 2024 }), 'Night Shift (2024)', 'another show has that folder');
});

test('planTvSave: a season goes into <TV>\\<Show>\\Season NN without the torrent folder', async () => {
  const root = path.join('C:', 'TV Shows');
  const listFolders = async () => ['The Office'];
  assert.deepEqual(
    await planTvSave({ tvRoot: root, title: 'The Office', releaseName: 'The.Office.S04.1080p', listFolders }),
    { savepath: path.join(root, 'The Office', 'Season 04'), contentLayout: 'NoSubfolder', season: 4 }
  );
  assert.deepEqual(
    await planTvSave({ tvRoot: root, title: 'Marvel: VisionQuest?', releaseName: 'Workaholics S01-S03', listFolders }),
    { savepath: path.join(root, 'Marvel VisionQuest'), contentLayout: 'Original', season: null }
  );
  assert.equal(safeFolderName('  ...  '), 'Unknown Show');
});

test('show folder: a namesake added before the first one is in Plex, or while Plex is away, gets its own', async () => {
  const tvRoot = path.resolve('tv');
  const book = createFolderBook(undefined);
  const add = async (/** @type {string} */ title, /** @type {number} */ tmdbId, /** @type {number | null} */ year) => {
    const { savepath } = await planTvSave({ tvRoot, title, tmdbId, year, shows: book.shows(), listFolders: async () => [] });
    book.learn(tvRoot, [{ tmdbId, files: [path.join(savepath, 'planned')] }]);
    return path.basename(savepath);
  };
  assert.equal(await add('The Office', 1, 2005), 'The Office');
  assert.equal(await add('The Office', 2, 2001), 'The Office (2001)');
  assert.equal(await add('The Office', 3, null), 'The Office (3)', 'no year to tell it by');
  assert.equal(await add('The Office', 2, 2001), 'The Office (2001)', 'and stays there');
  assert.notEqual(await add('???', 5, 2020), await add(':::', 6, 2021));
});
