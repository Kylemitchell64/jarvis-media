'use strict';

// Labels and ranks a search result by its file name and size.

/** Camera / telesync / telecine / pre-release DVD recordings, in their usual spellings (upper-cased name). */
const CAM_PATTERN = /(?:^|[^A-Z0-9])(?:HD[ ._-]?CAM|HQ[ ._-]?CAM|NEW[ ._-]?CAM|CAM[ ._-]?RIP|CAMRIP|CAM|HD[ ._-]?TS|TELESYNC|TS[ ._-]?RIP|TS|HD[ ._-]?TC|TELECINE|TC|P[ ._-]?DVD|PRE[ ._-]?DVD)(?=$|[^A-Z0-9])/;

/** Release-name tags for a release in another language (dubbed, or subtitles burned in), upper-cased. */
const LANGUAGE_TAGS = /** @type {[RegExp, string][]} */ ([
  [/PLSUB|POLISH|\bPL\b|LEKTOR|DUBBING[ ._-]?PL/, 'Polish'],
  [/\bRUS\b|RUSSIAN|\bUKR\b|UKRAINIAN/, 'Russian'],
  [/TRUEFRENCH|VOSTFR|SUBFRENCH|FRENCH|\bVFF\b|\bVFQ\b|\bVF2\b/, 'French'],
  [/GERMAN|DEUTSCH|\bGER\b/, 'German'],
  [/\bITA\b|ITALIAN/, 'Italian'],
  [/SPANISH|CASTELLANO|LATINO|\bESP\b/, 'Spanish'],
  [/PORTUGUESE|\bPT[ ._-]?BR\b|\bDUBLADO\b/, 'Portuguese'],
  [/HINDI|TAMIL|TELUGU|MALAYALAM/, 'Indian'],
  [/NORDIC|SWEDISH|DANISH|NORWEGIAN|FINNISH|\bSWE\b/, 'Nordic'],
  [/\bDUTCH\b|\bNL[ ._-]?SUBS?\b/, 'Dutch'],
  [/\bCZ\b|CZECH|\bHUN\b|HUNGARIAN|TURKISH|ARABIC|HEBREW|\bHEB\b|GREEK/, 'Other language'],
  [/\bCHS\b|\bCHT\b|CHINESE|MANDARIN/, 'Chinese'],
]);
/** Multi-language releases usually carry English too: a small step down. */
const MULTI_TAG = /\bMULTI\b/;
// Spoken-language tags, mostly on anime, where English dub vs Japanese with
// subtitles is the choice that matters. Matched on the space-separated name.
// Subtitle phrases go first, so "Eng Subs" does not read as an English dub.
const SUBTITLE_PHRASE = /\b(?:ENG(?:LISH)?|MULTI) ?(?:SOFT ?|HARD ?)?SUB(?:S|BED|TITLES?)?\b|\bESUBS?\b/g;
const DUAL_AUDIO = /\bDUAL ?AUDIO\b|\bDUAL\b/;
const ENGLISH_AUDIO = /\bENG(?:LISH)?\b|\bDUB(?:BED)?\b/;
const JAPANESE_AUDIO = /\bJAP(?:ANESE)?\b|\bJPN?\b/;
// Fansub groups that release Japanese audio with English subtitles.
const SUBBED_RELEASE = /\bSUBBED\b|\bSUBSPLEASE\b|\bERAI RAWS\b|\bHORRIBLESUBS\b|\bJUDAS\b|\bASW\b/;
const FOREIGN_PENALTY = 70;
const MULTI_PENALTY = 15;
// What the living-room TV (an onn. 4K Streaming Box Pro, through the Plex
// app) cannot play as it is, so Plex converts it on the server while it
// plays. The onn. 4K Pro 2 (Amlogic S905X4) hardware-decodes H.264, HEVC,
// VP9 and AV1, and passes through DTS and TrueHD over HDMI: nothing common
// needs server-side conversion. Update these if the TV is replaced.
const VIDEO_TRANSCODE = /(?!)/;
const AUDIO_TRANSCODE = /(?!)/;
const VIDEO_TRANSCODE_PENALTY = 20;
/** Under this share of the bitrate a good encode needs, the file cannot be the whole film at that resolution. */
const TOO_SMALL_RATIO = 0.25;

/** The other language a release name says it is in, or '' for English (the default). @param {string} upper */
function releaseLanguage(upper) {
  // Words, not dots: "Rus.Eng" -> "RUS ENG", so \b works on dotted names.
  const words = upper.replace(/[._\-[\]()]+/g, ' ');
  for (const [pattern, label] of LANGUAGE_TAGS) if (pattern.test(words)) return label;
  return MULTI_TAG.test(words) ? 'Multi' : '';
}

/**
 * The spoken language a release name states, when it says: 'English + Japanese'
 * (dual audio), 'English', 'Japanese', or '' when the name does not say.
 * A label only: it does not change the ranking.
 * @param {string} upper
 */
function audioLanguage(upper) {
  const words = upper.replace(/[._\-[\]()+,]+/g, ' ').replace(/\s+/g, ' ');
  const spoken = words.replace(SUBTITLE_PHRASE, ' ');
  const english = ENGLISH_AUDIO.test(spoken);
  const japanese = JAPANESE_AUDIO.test(spoken);
  if (DUAL_AUDIO.test(spoken) || (english && japanese)) return 'English + Japanese';
  if (japanese || SUBBED_RELEASE.test(words)) return 'Japanese';
  if (english) return 'English';
  return '';
}

/**
 * @param {string} fileName
 * @param {number} fileSize bytes
 */
function parseQuality(fileName, fileSize) {
  const f = fileName.toUpperCase();
  const sizeGB = fileSize / (1024 * 1024 * 1024);

  let resolution = '';
  if (f.includes('2160P') || f.includes('4K') || f.includes('UHD')) resolution = '4K';
  else if (f.includes('1080P')) resolution = '1080p';
  else if (f.includes('720P')) resolution = '720p';
  else if (f.includes('480P')) resolution = '480p';

  let source = '';
  if (f.includes('WEB-DL') || f.includes('WEBDL') || f.includes('WEB DL')) source = 'WEB-DL';
  else if (f.includes('WEBRIP') || f.includes('WEB-RIP') || f.includes('WEB RIP')) source = 'WEBRip';
  else if (f.includes('REMUX')) source = 'REMUX';
  else if (f.match(/BLU[\s.-]?RAY|BRRIP|BDRIP|BDREMUX/)) source = 'BluRay';
  else if (f.includes('HDTV')) source = 'HDTV';
  else if (f.includes('HDRIP')) source = 'HDRip';
  else if (f.includes('DVDRIP') || f.includes('DVD-RIP')) source = 'DVDRip';
  // A camera or telesync recording, under any of its names, whatever else the
  // name claims: these are never offered.
  const cam = CAM_PATTERN.test(f);
  if (cam) source = /TS|TELESYNC|TC|TELECINE/.test(f.match(CAM_PATTERN)?.[0] || '') ? 'TS' : 'CAM';

  let codec = '';
  if (f.includes('X265') || f.includes('H265') || f.includes('H.265') || f.includes('HEVC')) codec = 'HEVC';
  else if (f.includes('X264') || f.includes('H264') || f.includes('H.264')) codec = 'H.264';
  else if (f.includes('AV1')) codec = 'AV1';

  // Matched on word boundaries over the name with separators as spaces, so
  // "AV1" or "DTS-HD" count but not the same letters inside a word.
  const words = f.replace(/[._]/g, ' ');
  const transcode = VIDEO_TRANSCODE.test(words) ? 'video' : AUDIO_TRANSCODE.test(words) ? 'audio' : '';

  let hdr = '';
  if (f.includes('HDR10+')) hdr = 'HDR10+';
  else if (f.includes('HDR10')) hdr = 'HDR10';
  else if (f.includes('DOLBY VISION') || f.match(/\bDV\b/)) hdr = 'DV';
  else if (f.includes('HDR')) hdr = 'HDR';

  let score = 0;
  if (resolution === '1080p') score += 100;
  else if (resolution === '4K') score += 80;
  else if (resolution === '720p') score += 60;
  else score += 20;

  // BluRay encodes come from the disc master; they are at least as good as WEB-DL.
  if (source === 'BluRay') score += 92;
  else if (source === 'WEB-DL') score += 90;
  else if (source === 'WEBRip') score += 75;
  else if (source === 'HDRip') score += 40;
  else if (source === 'HDTV') score += 30;
  else if (source === 'REMUX') score += 15;
  else if (source === 'CAM' || source === 'TS') score -= 200;

  if (codec === 'HEVC' || codec === 'AV1') score += 15;
  else if (codec === 'H.264') score += 10;

  if (transcode === 'video') score -= VIDEO_TRANSCODE_PENALTY;

  if (sizeGB < 1) score -= 40;
  if (sizeGB > 20) score -= 80;
  else if (sizeGB > 15) score -= 30;

  // English first: a dubbed or foreign-subtitled release ranks below an
  // English one of the same quality (about a step down in resolution).
  const language = releaseLanguage(f);
  if (language === 'Multi') score -= MULTI_PENALTY;
  else if (language) score -= FOREIGN_PENALTY;

  // A release already marked as another language keeps that one label only.
  const audio = language && language !== 'Multi' ? '' : audioLanguage(f);

  const label = [resolution, source, codec, hdr].filter(Boolean).join(' ') || 'Unknown';

  return { resolution, source, codec, hdr, label, sizeGB: +sizeGB.toFixed(1), score, cam, language, audio, transcode };
}

/** Average video bitrate a file of this size implies for this runtime. */
function bitrateMbps(fileSize, runtimeMinutes) {
  if (!fileSize || !runtimeMinutes) return null;
  return +((fileSize * 8) / (runtimeMinutes * 60) / 1e6).toFixed(1);
}

/** Roughly what a good encode needs, in Mbps, by resolution and codec. */
function targetMbps(resolution, codec) {
  const efficient = codec === 'HEVC' || codec === 'AV1';
  if (resolution === '4K') return efficient ? 12 : 20;
  if (resolution === '1080p') return efficient ? 4 : 6;
  if (resolution === '720p') return efficient ? 2 : 3;
  return 1.5;
}

/**
 * One ranking for a search result, used by the server and shown by the page.
 * Quality comes first; seeds count on a log scale (824 vs 4114 seeds still
 * matters, where a cap at 50 used to make them equal); and when the runtime
 * is known, a bitrate far below what the resolution needs is penalised.
 *
 * @param {{ quality: ReturnType<typeof parseQuality>, nbSeeders?: number, fileSize?: number }} result
 * @param {number} [runtimeMinutes]
 */
function rankResult(result, runtimeMinutes) {
  const seeds = Math.max(0, Number(result.nbSeeders) || 0);
  let rank = result.quality.score + 12 * Math.log10(seeds + 1);
  const mbps = bitrateMbps(Number(result.fileSize) || 0, runtimeMinutes || 0);
  let tooSmall = false;
  if (mbps !== null) {
    const ratio = mbps / targetMbps(result.quality.resolution, result.quality.codec);
    tooSmall = ratio < TOO_SMALL_RATIO;
    if (ratio < 0.5) rank -= 25;
    else if (ratio < 0.8) rank -= 8;
    else rank += 8 * Math.min(ratio, 1.5);
  }
  return { rank: +rank.toFixed(1), bitrateMbps: mbps, ...(tooSmall ? { tooSmall } : {}) };
}

module.exports = { parseQuality, rankResult, bitrateMbps };
