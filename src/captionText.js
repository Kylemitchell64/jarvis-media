'use strict';

/**
 * Takes descriptions of sounds and actions ("[door slams]", "(sighs)") out of
 * text captions and leaves what is said. Nothing here touches a file.
 *
 * Losing a spoken word is worse than leaving a description, so what could be
 * speech stays, except in square brackets, which nearly always hold descriptions:
 * - Text in round brackets goes only when it has the shape of a description:
 *   "(sighs)", "(door slams)". Asides and whole sentences stay.
 * - Text in square brackets goes, unless it is easily told to be speech
 *   ("[Stop crying.]") or has no words ("[12]"). A rare spoken or on-screen line
 *   in them can go too.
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

const SOUND_WORDS = 'sigh gasp groan moan laugh chuckle giggle cackle snicker scoff cough sneeze sniffle sniff sob whimper scream shriek grunt growl snarl hum whistle sing whisper mutter mumble murmur clap applaud cheer chant pant breathe exhale inhale snore yawn burp belch hiccup gulp slurp retch bark meow howl roar purr hiss chirp squawk ring chime buzz beep ding honk slam creak squeak click clank clatter clang rattle thud thump rumble crackle sizzle splash drip gurgle whoosh whir screech squeal rustle knock tick toll wail blare vocalize';
const SOUNDS = forms(SOUND_WORDS);
const NOISES = 'applause|laughter|footsteps|gunshots?|gunfire';
const MUSIC = 'music (?:playing|plays|stops|continues)';
/** Also in descriptions, but common in speech and headlines. */
const CRIES = forms('cry shout yell weep bang shatter explode chatter');
const MOVES = forms('crash boom thunder play open close approach continue stop begin start tap snap pop blow fire vibrate');
const DESCRIBES = new RegExp(`(?<!\\p{L})(?:${SOUNDS}|${NOISES}|${CRIES}|${MOVES}|${forms('speak')}|music|chatter|static|silence|indistinct|inaudible)(?!\\p{L})`, 'iu');

/** What makes sounds by itself, so that a common word after it still describes one. */
const THINGS = '(?:door|doorbell|bell|phone|telephone|clock|alarm|siren|horn|car|engine|motor|train|glass|gun|bomb|thunder|dog|cat|bird|tire|gate|window|elevator|whistle|helicopter|radio|buzzer|drawer)s?|wind|rain|music|song|laughter|applause|footsteps|crowd|audience';
const LANGUAGES = 'arabic|chinese|dutch|french|german|greek|hebrew|hindi|italian|japanese|korean|latin|mandarin|polish|portuguese|russian|spanish|swedish|turkish|(?:foreign|native|other) language|gibberish';
const DOES = '(?:slams|slamming|opens|opening|closes|closing|knocks on|knocking on|bangs on|banging on|honks|honking|rings|ringing|claps|clapping|snaps|snapping|blows|blowing|clicks|clicking)';
const PHRASES = [
  `(?:${THINGS}) (?:${MOVES})`, `(?:${THINGS}|both|all) (?:${SOUND_WORDS.replaceAll(' ', '|')})`,
  `${DOES} (?:the |his |her |their )?(?:door|window|gate|horn|bell|doorbell|hands|fingers|nose|whistle|tongue)`, '(?:clears|clearing) (?:his |her |their )?throat',
  `(?:speaks|speaking|sings|singing|shouts|shouting|whispers|whispering|mutters|muttering) (?:in )?(?:${LANGUAGES})`,
].join('|');
const WHERE = 'nearby|shut|again|in (?:the )?(?:distance|background)';
/** Who or what makes a sound, the sound, and how. @param {string} sounds @param {string} how */
const shape = (sounds, how) => new RegExp(`^((?:[\\p{L}\\p{N}#'.-]+ ){0,5})(${sounds})(?: (?:${how}))?$`, 'iu');
const LOUD_SHAPE = shape(`${SOUNDS}|${NOISES}|${MUSIC}`, `loudly|softly|quietly|${WHERE}`);
const ROUND_SHAPE = shape(`${SOUNDS}|${NOISES}|${CRIES}|${PHRASES}`, `(?!only|early|really|family)\\p{L}+ly|to (?:him|her|them)sel(?:f|ves)|${WHERE}`);
/** A thing that does two things: "door opens" with "closes". */
const DOES_MORE = new RegExp(`^(?:the )?(?:[\\p{L}'-]+ )?(?:${THINGS}) (?:${MOVES}|${SOUNDS}) (?:${MOVES}|${SOUNDS})$`, 'iu');
/** The rest of "Ann and Ben laughing". */
const TOGETHER = new RegExp(`^(?:[\\p{L}'-]+ ){1,2}(?:${SOUNDS}|${CRIES})(?<=ing)(?: \\p{L}+ly)?$`, 'iu');
const BACKGROUND = /^(?:(?:soft|gentle|quiet|loud|slow|fast|sad|tense|dramatic|ominous|eerie|upbeat|lively|somber|suspenseful|romantic|mysterious|classical|orchestral|instrumental|theme|rock|pop|jazz|indistinct|distant|faint|background) )*(?:music|chatter|static|explosions?|thunder|sigh|gasp|groan|indistinct|inaudible)$/i;

/** @param {string} words */
const anyOf = (words) => `(?<![\\p{L}'-])(?:${words.replaceAll(' ', '|')})(?![\\p{L}'-])`;
const NEGATIONS = 'no not never nobody nothing none nor neither without cannot';
const COMMANDS = 'call leave sit open shut stand move turn follow find tell ask say send stay hurry relax stop keep quit start begin continue go come get let make give take try look listen hear wait help run please enjoy practice teach learn bring hold cue avoid imagine remember forget';
/** Someone talking to someone. */
const TALKS = /(?<!\p{L})(?:I|you|your|yours|we|my|me|us|our|let's|it's|that's|\p{L}+n't)(?!\p{L})/iu;
/** In front of the name of a sound, these make a sentence or a title of it. */
const SENTENCE = new RegExp(anyOf(`${NEGATIONS} ${COMMANDS} he she they it him her them his their this that these those who whom whose what when where why how which everything is are was were be been am do does did have has had will would can could should may might must shall and but or if so because then than just now always ever of for from about in by with like love hate need want good nice great bad best better more less much enough lovely beautiful thanks thank sorry`), 'iu');
/** "everyone cheering" describes, "everyone cheers" may be said. */
const ANYBODY = /(?:^| )(?:every|some)(?:one|body) /i;
const COUNTED = /(?:^| )(?:the|a|an|some|few|many|any|two|three|four|five) $/i;
/** Things as well as sounds: "wedding rings". */
const ALSO_THINGS = /^(?:rings|pants|tolls|ticks)$/i;
const RINGERS = /(?:^| )(?:cell|cellphone|mobile|phones?|telephones?|bells?|doorbell|clock|alarm) $/i;
/** Speech, also in square brackets. */
const CLEARLY_SAID = new RegExp(`${anyOf(NEGATIONS)}|^${anyOf(`${COMMANDS} hello hi hey yes yeah yep nope okay ok thanks thank goodbye bye sorry oh god maybe exactly sure what why how where who and but so because if then`)}|^good (?:night|morning|evening|afternoon|luck)(?!\\p{L})`, 'iu');
/** "Call the police", "Sit down": what a description never begins with. */
const ORDER = /^(?!(?:both|all|only) |\p{L}*(?:[^s]s|ing) )\p{L}+ (?:the|a|an|him|them|it|down|up|out|back|away|here|now|everyone)(?!\p{L})/iu;
/** A verb only sentences have. Will is also a name, and a can a thing that rattles. */
const STATES = new RegExp(`${anyOf('is are was were am has have had would could should must does did')}|${anyOf('will can may')} (?!\\p{L}*(?:s|ing)(?!\\p{L}))\\p{L}|\\p{L}'(?:re|ll|ve|d|m)(?!\\p{L})|${anyOf("he's she's there's what's who's where's here's")}`, 'iu');
/** Somebody or something a sentence is about; a description may name them too: "he sighs". */
const SUBJECTS = 'he she they it this that these those there everyone everybody everything someone somebody';
const SUBJECT = new RegExp(anyOf(SUBJECTS), 'iu');
const FIRST_SUBJECT = new RegExp(`(^|, | and )${anyOf(SUBJECTS)} `, 'giu');
const MUSIC_LINE = /(?:music|playing|plays|continues|theme|instrumental)$/i;

/** Words that are common in English and in no other language written with these letters. */
const ENGLISH_WORDS = new Set('the you and that this what your with they she it\'s don\'t i\'m you\'re that\'s know there here would'.split(' '));
/** At least this share of the words of English talk is among them; it is about twice as much. */
const ENGLISH_SHARE = 0.08;

/** @param {string} s */
const hasWords = (s) => /[\p{L}\p{N}]/u.test(s);
/** @param {string} s */
const inCapitals = (s) => /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
/** @param {string} s */
const plain = (s) => s.replaceAll(TAG, '').replaceAll(CUT, '').replace(/[’‘]/g, '\'').replace(/\s+/g, ' ').trim();

/**
 * The text around the styling tags, and the tags: one more piece of text than tags.
 * @param {string} text
 */
function splitTags(text) {
  const tags = [...text.matchAll(TAGS)];
  const ends = tags.map((t) => t.index + t[0].length);
  return { said: [0, ...ends].map((from, i) => text.slice(from, tags[i]?.index)), tags: tags.map((t) => t[0]) };
}

/**
 * Whether these words name one sound: "door slams", "Ann sighs softly".
 * @param {string} words @param {boolean} loud in capitals without brackets, where less is certain
 */
function namesSound(words, loud) {
  if (!loud && BACKGROUND.test(words)) return true;
  const [, who, sound] = (loud ? LOUD_SHAPE : ROUND_SHAPE).exec(words) || [];
  if (sound === undefined || SENTENCE.test(who) || / (?:the|an?) /i.test(who.trimEnd())) return false;
  if (ANYBODY.test(who) && (loud || !/ing(?!\p{L})/iu.test(sound))) return false;
  if (/^\p{L}+ing /iu.test(loud ? words : who)) return false; // "singing lessons"
  if (COUNTED.test(who) && !sound.includes(' ')) return false;
  return !ALSO_THINGS.test(sound) || RINGERS.test(who) || (!loud && !who);
}

/**
 * Whether these words only name sounds: "Ann gasps and sighs", "door opens and closes", "Ann and Ben laughing".
 * @param {string} words @param {boolean} loud
 */
function namesSounds(words, loud) {
  const parts = words.split(/, (?:and |then )?| and /i);
  if (parts.every((part, i) => namesSound(part, loud) || (!loud && i > 0 && DOES_MORE.test(`${parts[0]} ${part}`)))) return true;
  const [, one, others] = /^((?:the )?[\p{L}'-]+) and ([^,]+)$/iu.exec(words) || [];
  return !loud && Boolean(one) && !SENTENCE.test(one) && TOGETHER.test(others) && namesSound(others, false);
}

/**
 * @param {string} inside what is between the brackets
 * @param {boolean} round
 * @param {string} before the caption up to it
 */
function isDescription(inside, round, before) {
  if (inside.length > LONGEST || /\n[ \t]*-/.test(inside)) return false;
  // The name of a song in it is not somebody talking.
  const all = plain(inside);
  const said = all.replace(/"[^"]*"|“[^”]*”/g, '').trim();
  if (!/\p{L}/u.test(said)) return NOTE.test(inside) && !hasWords(inside);
  if (NOTE.test(said) && !MUSIC_LINE.test(said.replace(/[♪♫♬\s]+$/, ''))) return false;
  if (TALKS.test(said) || CLEARLY_SAID.test(said) || ORDER.test(said) || /^[^:]{1,30}:\s*\S/.test(said) || /[?!]$/.test(said)) return false;
  const words = said.replace(/[♪♫♬]/g, '').replace(/[.…]+$/, '').trim();
  const sentence = /[.…]$/.test(said) && words.includes(' ');
  if (round) return !sentence && (said === all ? namesSounds(words, false) : MUSIC_LINE.test(words));
  if (/[.…]$/.test(said)) return namesSounds(words, false);
  if (STATES.test(said)) return false;
  if (SUBJECT.test(said)) return namesSounds(words.replace(FIRST_SUBJECT, '$1'), false);
  return DESCRIBES.test(said) || !/[\p{L}\p{N}]$/u.test(before); // "word[s]"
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
  const { said: around, tags } = splitTags(text);
  const start = around.join(TAG);
  const words = plain(start);
  if (NOTE.test(words) && /^[♪♫♬\s-]+$/.test(words)) return null;
  if (!capitals && inCapitals(words) && !TALKS.test(words) && namesSounds(words, true)) return null;

  let left = start;
  for (const [pattern, round] of /** @type {[RegExp, boolean][]} */ ([[/\[([^[\]]*)\]/g, false], [/\(([^()]*)\)/g, true]])) {
    for (let again = true; again;) { // from the inside out
      const next = left.replace(pattern, (all, inside, at, whole) => (
        isDescription(inside, round, whole.slice(0, at)) ? CUT + inside.replace(/[^\uE001]/g, '') : all));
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

/** @param {string} text what is said, in one line */
function looksEnglish(text) {
  const words = text.toLowerCase().match(/[\p{L}']+/gu) || [];
  return words.length > 0 && words.filter((w) => ENGLISH_WORDS.has(w)).length >= words.length * ENGLISH_SHARE;
}

/**
 * @param {string} text the whole file @param {Format} format
 * @returns {{ text: string, cues: number, removed: number, english: boolean }} captions there were, how many changed or went, and whether the words are surely English
 */
function cleanText(text, format) {
  let pieces = format === 'ass' ? splitAss(text) : splitTimed(text, format === 'vtt');
  const cues = pieces.filter((p) => p.cue).length;
  const english = looksEnglish(pieces.filter((p) => p.cue).map((p) => plain(splitTags(p.text).said.join(' ').replace(/\\[Nn]/g, ' '))).join(' '));
  let removed = 0;
  // Until nothing changes, so that cleaning the result again finds nothing.
  for (let round = 0, again = true; again && round < MAX_ROUNDS; round++) {
    again = false;
    const said = pieces.filter((p) => p.cue).map((p) => plain(splitTags(p.text).said.join(''))).filter((t) => /\p{L}/u.test(t));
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
  return { text: removed ? pieces.map((p) => p.head + p.text + p.tail).join('') : text, cues: pieces.some((p) => p.cue) ? cues : 0, removed, english };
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
 * @returns {{ bytes: Buffer, cues: number, removed: number, english: boolean } | null} null when it cannot be read as captions
 */
function cleanCaptions(bytes, format) {
  const file = decode(bytes);
  if (!file) return null;
  // The mark at the start of a file would hide its first line.
  const mark = file.text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const { text, cues, removed, english } = cleanText(file.text.slice(mark.length), format);
  return { bytes: removed ? file.encode(mark + text) : bytes, cues, removed, english };
}

module.exports = { cleanCaptions, cleanText, RULES_VERSION };
