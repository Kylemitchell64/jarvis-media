'use strict';

/**
 * Takes descriptions of sounds and actions ("[door slams]", "(sighs)") out of
 * text captions and leaves what is said. Nothing here touches a file.
 *
 * Losing a spoken word is worse than leaving a description, so whatever could be
 * speech stays:
 * - Text in brackets goes, unless it reads like speech ("(I told you so.)"), is
 *   part of a sentence ("the old (but good) one") or has no words ("(555)").
 * - Without brackets only a caption in capitals that ends in the name of a sound
 *   goes ("DOORBELL CHIMES"), and only in a file that is not in capitals itself.
 * - Speaker labels ("NAME:") stay. One goes only when all it introduced went.
 * - Lyrics stay, with their notes. Notes without any words go.
 */

/** Bumped when the rules change, so files are looked at again. */
const RULES_VERSION = 1;

/** @typedef {'srt' | 'vtt' | 'ass'} Format */

/** Stand in for what was taken out, and for a styling tag. Private characters no caption uses. */
const CUT = '\uE000';
const TAG = '\uE001';
const TAGS = /<\/?[a-z][^<>\n]*>|<[\d:.]+>|\{[^{}\n]*\}/gi;
const NOTE = /[♪♫♬]/;
/** A bracket longer than this was not closed where it should have been. */
const LONGEST = 300;
/** Nobody reads a caption this long, so it is something else. */
const LONGEST_CUE = 5000;
/** More rounds than any caption needs: each one can only make it shorter. */
const MAX_ROUNDS = 20;
/** Above this share of captions in capitals, capitals mean nothing. */
const CAPITALS_SHARE = 0.3;
/** Text of one byte a character has few bytes above 127. More means a script this cannot read safely. */
const MAX_HIGH_BYTES = 0.1;

/** "hum" -> hums, humming; "chime" -> chimes, chiming; "cry" -> cries, crying. @param {string} words */
const forms = (words) => words.split(' ').flatMap((w) => {
  if (/[^aeiou]y$/.test(w)) return [`${w.slice(0, -1)}ies`, `${w}ing`];
  if (w.endsWith('e')) return [`${w}s`, `${w.slice(0, -1)}ing`];
  return [/(s|sh|ch|z|x)$/.test(w) ? `${w}es` : `${w}s`, `${w}ing`, `${w}${w.slice(-1)}ing`];
}).join('|');

const SOUNDS = forms('sigh gasp groan moan laugh chuckle giggle cackle snicker scoff cough sneeze sniffle sniff sob whimper scream shriek grunt growl snarl hum whistle sing whisper mutter mumble murmur clap applaud cheer chant pant breathe exhale inhale snore yawn burp belch hiccup gulp slurp retch bark meow howl roar purr hiss chirp squawk ring chime buzz beep ding honk slam creak squeak click clank clatter clang rattle thud thump rumble crackle sizzle splash drip gurgle whoosh whir screech squeal rustle knock tick toll wail blare vocalize');
const NOISES = 'applause|laughter|footsteps|gunshots?|gunfire|music playing|music plays|music stops|music continues';
/** Also in descriptions, but common in speech and headlines. */
const ACTIONS = forms('cry shout yell weep bang crash shatter explode boom thunder play open close approach continue stop begin start speak chatter tap snap pop');
const DESCRIBES = new RegExp(`(?<!\\p{L})(?:${SOUNDS}|${NOISES}|${ACTIONS}|music|chatter|static|silence|indistinct|inaudible)(?!\\p{L})`, 'iu');
/** The whole of a caption: a few words, the last a sound. */
const NAMES_A_SOUND = new RegExp(`^(?:[\\p{L}'-]+ ){0,5}(?:${SOUNDS}|${NOISES})(?: (?:loudly|softly|quietly|nearby|shut|again|in (?:the )?distance))?$`, 'iu');
/** Someone talking to someone. */
const TALKS = /(?<!\p{L})(?:I|you|your|yours|we|my|me|us|our|let's|don't|can't|won't|it's|that's)(?!\p{L})/iu;
const MUSIC_LINE = /(?:music|playing|plays|continues|theme|instrumental)$/i;

/** @param {string} s */
const hasWords = (s) => /[\p{L}\p{N}]/u.test(s);
/** @param {string} s */
const inCapitals = (s) => /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
/** @param {string} s */
const plain = (s) => s.replaceAll(TAG, '').replaceAll(CUT, '').replace(/[’‘]/g, '\'').replace(/\s+/g, ' ').trim();

/**
 * @param {string} inside what is between the brackets
 * @param {boolean} round
 * @param {string} before the caption up to it @param {string} after the caption from there on
 */
function isDescription(inside, round, before, after) {
  if (inside.length > LONGEST || /\n[ \t]*-/.test(inside)) return false;
  // The name of a song in it is not somebody talking.
  const said = plain(inside).replace(/"[^"]*"|“[^”]*”/g, '').trim();
  if (!/\p{L}/u.test(said)) return NOTE.test(inside) && !hasWords(inside);
  if (NOTE.test(said) && !MUSIC_LINE.test(said.replace(/[♪♫♬\s]+$/, ''))) return false;
  if (TALKS.test(said) || /^[^:]{1,30}:\s*\S/.test(said)) return false;
  if (DESCRIBES.test(said)) return true;
  if (/[.?!…]$/.test(said)) return false;
  if (/[\p{L}\p{N}]$/u.test(before)) return false; // "word(s)"
  return !(round && /[\p{L},][ \t]+$/u.test(before.replaceAll(TAG, '')) && /^[ \t]+\p{Ll}/u.test(after.replaceAll(TAG, '')));
}

/** Take the marks of what was cut out of a line, with the spaces and commas that belonged to it. @param {string} line */
function mend(line) {
  return line.replace(/([ \t]*)([\uE000\uE001](?:[ \t]*[\uE000\uE001])*)([ \t]*)([,:;.]?)([ \t]*)/g, (all, space, marks, gap, mark, end, at) => {
    if (!marks.includes(CUT)) return all;
    const tags = marks.replace(/[^\uE001]/g, '');
    const before = line.slice(0, at).replaceAll(TAG, '').replaceAll(CUT, '').trimEnd();
    if (!/[^\s-]/.test(before)) return (before ? ' ' : '') + tags + (mark === '.' ? mark + end : '');
    const rest = line.slice(at + all.length);
    if (mark) return tags + (/[,:;]$/.test(before) && mark !== '.' ? '' : mark) + end;
    return ((space || gap) && rest ? ' ' : '') + tags;
  }).trimEnd();
}

/**
 * One caption, its lines separated by \n.
 * @param {string} text @param {boolean} capitals the file is in capitals
 * @returns {string | null} null when nothing is left
 */
function cleanCue(text, capitals) {
  if (text.length > LONGEST_CUE || text.includes(CUT) || text.includes(TAG)) return text;
  /** @type {string[]} */
  const tags = [];
  const start = text.replace(TAGS, (tag) => { tags.push(tag); return TAG; });
  const words = plain(start);
  if (NOTE.test(words) && /^[♪♫♬\s-]+$/.test(words)) return null;
  if (!capitals && inCapitals(words) && NAMES_A_SOUND.test(words) && !TALKS.test(words)) return null;

  let left = start;
  for (const [pattern, round] of /** @type {[RegExp, boolean][]} */ ([[/\[([^[\]]*)\]/g, false], [/\(([^()]*)\)/g, true]])) {
    for (let again = true; again;) { // from the inside out
      const next = left.replace(pattern, (all, inside, at, whole) => (
        isDescription(inside, round, whole.slice(0, at), whole.slice(at + all.length)) ? CUT + inside.replace(/[^\uE001]/g, '') : all));
      again = next !== left;
      left = next;
    }
  }
  if (left === start) return text;

  /** @type {string[]} */
  const lines = [];
  let orphans = ''; // tags of a line that went, for the next one
  for (const line of left.split('\n')) {
    const mended = line.includes(CUT) ? mend(line) : line;
    const said = plain(mended);
    if (line.includes(CUT) && (!hasWords(said) || (!capitals && inCapitals(said) && /^[^:]{1,30}:$/.test(said)))) orphans += mended.replace(/[^\uE001]/g, '');
    else {
      lines.push(orphans + mended);
      orphans = '';
    }
  }
  if (!lines.some((l) => plain(l))) return null;
  lines[lines.length - 1] += orphans;
  let out = lines.join('\n').replaceAll(TAG, () => String(tags.shift()));
  for (let last = ''; last !== out;) {
    last = out;
    out = out.replace(/<([a-z]+)\b[^<>]*><\/\1>/gi, '');
  }
  return out;
}

/**
 * A file in pieces: captions, and all that is between them.
 * @typedef {{ head: string, text: string, tail: string, eol: string, cue: boolean }} Piece
 */

const TIMING = /^\s*(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}/;

/** @param {string} text @param {boolean} vtt @returns {Piece[]} */
function splitTimed(text, vtt) {
  const lines = text.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) || [];
  const isTiming = lines.map((l) => TIMING.test(l));
  /** @param {number} i a line that begins a caption */
  const begins = (i) => isTiming[i] || (isTiming[i + 1] && (/^\s*\d+\s*$/.test(lines[i]) || (vtt && Boolean(lines[i].trim()) && !lines[i - 1]?.trim())));
  /** @type {Piece[]} */
  const pieces = [];
  for (let i = 0; i < lines.length;) {
    if (!begins(i)) {
      pieces.push({ head: lines[i++], text: '', tail: '', eol: '', cue: false });
      continue;
    }
    let head = lines[i++];
    if (!isTiming[i - 1]) head += lines[i++];
    const from = i;
    // In SRT a caption can hold an empty line; in VTT that ends it.
    while (i < lines.length && !begins(i) && !(vtt && !lines[i].trim())) i++;
    let to = i;
    while (to > from && !lines[to - 1].trim()) to--;
    while (i < lines.length && !lines[i].trim()) i++;
    const body = lines.slice(from, to).join('');
    const end = /(?:\r\n|\n|\r)$/.exec(body)?.[0] || '';
    pieces.push({ head, text: body.slice(0, body.length - end.length), tail: end + lines.slice(to, i).join(''), eol: /\r\n|\n|\r/.exec(head)?.[0] || '\n', cue: true });
  }
  return pieces;
}

/** @param {string} text @returns {Piece[]} */
function splitAss(text) {
  let events = false;
  let before = 9; // fields in front of the text
  return (text.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) || []).map((line) => {
    const other = { head: line, text: '', tail: '', eol: '', cue: false };
    if (/^\s*\[/.test(line)) events = /^\s*\[events\]/i.test(line);
    if (!events) return other;
    const format = /^\s*Format:(.*)/i.exec(line);
    if (format) {
      const at = format[1].split(',').findIndex((f) => f.trim().toLowerCase() === 'text');
      if (at > 0) before = at;
      return other;
    }
    const cue = new RegExp(`^(\\s*Dialogue:(?:[^,]*,){${before}})(.*?)([\\r\\n]*)$`, 'i').exec(line);
    // {\p1} starts a drawing.
    if (!cue || /\{[^}]*\\p[1-9]/.test(cue[2])) return other;
    return { head: cue[1], text: cue[2], tail: cue[3], eol: '\\N', cue: true };
  });
}

/**
 * @param {string} text the whole file @param {Format} format
 * @returns {{ text: string, cues: number, removed: number }} captions there were, and how many changed or went
 */
function cleanText(text, format) {
  let pieces = format === 'ass' ? splitAss(text) : splitTimed(text, format === 'vtt');
  const cues = pieces.filter((p) => p.cue).length;
  let removed = 0;
  // Until nothing changes, so that cleaning the result again finds nothing.
  for (let round = 0, again = true; again && round < MAX_ROUNDS; round++) {
    again = false;
    const said = pieces.filter((p) => p.cue).map((p) => plain(p.text.replace(TAGS, ''))).filter((t) => /\p{L}/u.test(t));
    const capitals = said.filter(inCapitals).length > said.length * CAPITALS_SHARE;
    /** @type {Piece[]} */
    const kept = [];
    for (const p of pieces) {
      if (!p.cue || !p.text.trim()) {
        kept.push(p);
        continue;
      }
      const lines = p.text.replace(format === 'ass' ? /\\[Nn]/g : /\r\n|\r/g, '\n');
      const cleaned = cleanCue(lines, capitals);
      if (cleaned === lines) kept.push(p);
      else {
        removed += 1;
        again = true;
        if (cleaned !== null) kept.push({ ...p, text: cleaned.replaceAll('\n', () => p.eol) });
      }
    }
    pieces = kept;
  }
  return { text: removed ? pieces.map((p) => p.head + p.text + p.tail).join('') : text, cues: pieces.some((p) => p.cue) ? cues : 0, removed };
}

/** @param {Buffer} bytes @returns {{ text: string, encode: (text: string) => Buffer } | null} null for one it does not know */
function decode(bytes) {
  const swap = (/** @type {Buffer} */ b) => Buffer.from(b.subarray(0, b.length & ~1)).swap16();
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return { text: bytes.toString('utf16le'), encode: (t) => Buffer.from(t, 'utf16le') };
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return { text: swap(bytes).toString('utf16le'), encode: (t) => Buffer.from(t, 'utf16le').swap16() };
  if (bytes.includes(0)) return null;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encode: (t) => Buffer.from(t, 'utf8') };
  } catch { /* an older encoding */ }
  let high = 0;
  for (const b of bytes) if (b > 127) high += 1;
  if (high > bytes.length * MAX_HIGH_BYTES) return null;
  // Every byte is one character and goes back as it was, whichever encoding of the kind it is.
  return { text: bytes.toString('latin1'), encode: (t) => Buffer.from(t, 'latin1') };
}

/**
 * Clean a caption file. Its encoding, line ends, times and order stay.
 * @param {Buffer} bytes @param {Format} format
 * @returns {{ bytes: Buffer, cues: number, removed: number } | null} null when it cannot be read as captions
 */
function cleanCaptions(bytes, format) {
  const file = decode(bytes);
  if (!file) return null;
  // The mark at the start of a file would hide its first line.
  const mark = file.text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const { text, cues, removed } = cleanText(file.text.slice(mark.length), format);
  return { bytes: removed ? file.encode(mark + text) : bytes, cues, removed };
}

module.exports = { cleanCaptions, cleanText, RULES_VERSION };
