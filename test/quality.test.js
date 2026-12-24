'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseQuality, rankResult, bitrateMbps } = require('../src/quality');

/** @param {string} fileName @param {number} gb @param {number} seeds */
const result = (fileName, gb, seeds) => {
  const fileSize = gb * 1024 ** 3;
  return { fileName, fileSize, nbSeeders: seeds, quality: parseQuality(fileName, fileSize) };
};

test('bitrate: size and runtime give the average Mbps', () => {
  assert.equal(bitrateMbps(4.2 * 1024 ** 3, 170), 3.5);
  assert.equal(bitrateMbps(1e9, 0), null);
});

test('ranking: a well-seeded BluRay beats a WEB-DL with a fifth of the seeds (The Odyssey listing)', () => {
  const runtime = 170;
  const list = [
    result('The Odyssey (2026) (1080p AMZN WEB-DL x265 10bit EAC3 5.1 Celdra)', 3.4, 824),
    result('The Odyssey 2026 1080p WEB-DL HEVC x265 tiny', 1, 285),
    result('The Odyssey 2026 1080p BluRay HEVC x265 5 1 BONE', 4.2, 4114),
  ].map((r) => ({ ...r, ...rankResult(r, runtime) }));
  const order = list.sort((a, b) => b.rank - a.rank).map((r) => r.nbSeeders);
  assert.deepEqual(order, [4114, 824, 285]);
  assert.equal(list[0].bitrateMbps, 3.5);
});

test('ranking: English first; foreign-language releases are labelled and drop below it', () => {
  const lang = (/** @type {string} */ name) => parseQuality(name, 10 * 1024 ** 3).language;
  assert.equal(lang('Its.Always.Sunny.in.Philadelphia.S18.PLSUB.1080p.WEB-DL.DDP5.1.H.264-Ralf [SomeSite]'), 'Polish');
  assert.equal(lang('Its.Always.Sunny.in.Philadelphia.S18.WEBDL.1080p.Rus.Eng [SomeSite]'), 'Russian');
  assert.equal(lang('It.s.Always.Sunny.in.Philadelphia.2005.S15.CUSTOM.VOSTFR.1080p.WEBRip.x265-NoTag'), 'French');
  assert.equal(lang('Show S01 1080p WEB-DL MULTi x264'), 'Multi');
  assert.equal(lang('Its Always Sunny In Philadelphia s18 WEB-DL 1080p'), '');
  assert.equal(lang('Its.Always.Sunny.in.Philadelphia.S15.1080p.AMZN.WEBRip.DDP5.1.x264-NTb[rartv]'), '');
  // The season 18 listing: the English pack with fewer seeds now comes first.
  const list = [
    result('Its.Always.Sunny.in.Philadelphia.S18.PLSUB.1080p.WEB-DL.DDP5.1.H.264-Ralf', 10.3, 900),
    result('Its.Always.Sunny.in.Philadelphia.S18.WEBDL.1080p.Rus.Eng', 11.5, 700),
    result('Its Always Sunny In Philadelphia s18 WEB-DL 1080p', 10.8, 120),
  ].map((r) => ({ ...r, ...rankResult(r, 0) }));
  assert.equal(list.sort((a, b) => b.rank - a.rank)[0].quality.language, '');
});

test('audio: English dub, Japanese and dual-audio releases are labelled, without changing the score', () => {
  const GB = 1024 ** 3;
  const audio = (/** @type {string} */ name) => parseQuality(name, 15 * GB).audio;
  // The Attack on Titan season 1 listing.
  assert.equal(audio('Attack on Titan (2013) Season 1 S01 (1080p BluRay x265 HEVC 10bit AAC 5.1 English + Japanese ImE) REPACK [QxR]'), 'English + Japanese');
  assert.equal(audio('Attack on Titan (2013) Season 1 S01 (1080p BluRay x265 HEVC 10bit AAC 5.1 ImE) REPACK'), '');
  assert.equal(audio('[Judas] Shingeki no Kyojin S01 [BD 1080p][HEVC x265 10bit][Dual-Audio][Eng-Subs]'), 'English + Japanese');
  assert.equal(audio('[SubsPlease] Attack on Titan - 01 (1080p) [ABCD1234].mkv'), 'Japanese');
  assert.equal(audio('Attack.on.Titan.S01.1080p.BluRay.x264.JPN.Eng.Subs'), 'Japanese', 'English subtitles are not English audio');
  assert.equal(audio('Attack on Titan S01 1080p BluRay English Dubbed x264'), 'English');
  assert.equal(audio('Movie.2024.1080p.WEB-DL.x265.DDP5.1'), '');
  assert.equal(audio('Its.Always.Sunny.in.Philadelphia.S18.WEBDL.1080p.Rus.Eng'), '', 'another language keeps its own label');
  assert.equal(
    parseQuality('Show S01 1080p BluRay x265 Dual Audio', 15 * GB).score,
    parseQuality('Show S01 1080p BluRay x265', 15 * GB).score,
  );
});

test('ranking: seeds still count past 50, and a starved bitrate is penalised', () => {
  const few = rankResult(result('Movie 2026 1080p BluRay x265', 4, 60));
  const many = rankResult(result('Movie 2026 1080p BluRay x265', 4, 3000));
  assert.ok(many.rank > few.rank);
  const starved = rankResult(result('Movie 2026 1080p WEB-DL x265', 0.9, 500), 150);
  const healthy = rankResult(result('Movie 2026 1080p WEB-DL x265', 4, 500), 150);
  assert.ok(healthy.rank - starved.rank > 25);
});

test('cam rips are flagged under every common name, and real releases are not', () => {
  const { parseQuality: pq } = require('../src/quality');
  for (const name of [
    'Movie 2026 HDCAM x264', 'Movie.2026.CAM.XviD', 'Movie 2026 CAMRip', 'Movie.2026.HQCAM.1080p', 'Movie 2026 NEW CAM',
    'Movie.2026.HDTS.x264', 'Movie 2026 TS 1080p', 'Movie.2026.TELESYNC', 'Movie.2026.1080p.WEBRip.TS', 'Movie 2026 HDTC',
    'Movie.2026.TELECINE', 'Movie 2026 PDVD', 'Movie.2026.PreDVD',
  ]) assert.equal(pq(name, 1e9).cam, true, name);
  for (const name of [
    'Corporate Retreat 2026 WEB H264-CinemaCity', 'Movie.2026.1080p.AMZN.WEB-DL.DDP5.1.H.264', 'Movie (2026) [720p] [WEBRip] [SomeSite]',
    'Scam.Artists.2026.1080p.BluRay', 'Tsunami.2026.1080p.WEB', 'Camera.Shy.2026.1080p.WEB-DL',
  ]) assert.equal(pq(name, 1e9).cam, false, name);
});

test('transcode: AV1 video and DTS or TrueHD audio are flagged, and AV1 no longer outranks HEVC', () => {
  const GB = 1024 ** 3;
  assert.equal(parseQuality('Movie.2024.1080p.WEB-DL.AV1.Opus', 4 * GB).transcode, 'video');
  assert.equal(parseQuality('Movie 2024 1080p BluRay x264 DTS-HD MA 5.1', 8 * GB).transcode, 'audio');
  assert.equal(parseQuality('Movie.2024.2160p.REMUX.HEVC.TrueHD.Atmos', 12 * GB).transcode, 'audio');
  assert.equal(parseQuality('Movie.2024.1080p.WEB-DL.x265.DDP5.1', 3 * GB).transcode, '');
  assert.equal(parseQuality('Movie.Credits.2024.1080p.WEB-DL.x264', 3 * GB).transcode, '', 'letters inside a word do not count');
  const av1 = parseQuality('Movie.2024.1080p.WEB-DL.AV1', 3 * GB).score;
  const hevc = parseQuality('Movie.2024.1080p.WEB-DL.x265', 3 * GB).score;
  assert.ok(av1 < hevc);
});
