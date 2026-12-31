'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanCaptions, cleanText } = require('../src/captionText');

/** One caption among others in ordinary writing, cleaned; null when it went. @param {string} text @param {string} [eol] */
function cue(text, eol = '\n') {
  const at = (/** @type {number} */ n) => `00:00:0${n},000 --> 00:00:0${n},900`;
  const file = [`1\n${at(1)}\nNothing to see here.\n`, `2\n${at(2)}\n${text}\n`, `3\n${at(3)}\nLet's go home.\n`, `4\n${at(4)}\nIt is late.\n`].join('\n').replaceAll('\n', eol);
  const { text: out } = cleanText(file, 'srt');
  assert.equal(cleanText(out, 'srt').removed, 0, `a second time changes nothing: ${text}`);
  assert.ok(out.includes('Nothing to see here.') && out.includes('It is late.'));
  return new RegExp(`2${eol}${at(2)}${eol}([^]*?)${eol}${eol}3${eol}`).exec(out)?.[1].replaceAll(eol, '\n') ?? null;
}

test('captions: descriptions in brackets go, alone or beside speech', () => {
  for (const text of ['[Ann begins humming]', '[Ann slams door]', '(doorbell chime)', '[door\nslams]', '- [sighs]\n- [phone rings]', '<i>[wind howling]</i>', '{\\an8}[MUSIC PLAYING]', '[♪♪♪]', '["I Want It" playing]', '♪ [gentle music] ♪', '[Door opens.]', '(Laughs.)', '(sighs)', '(door slams)', '(laughing)', '(Ann begins humming)', '(Ann slams door)', '(gentle music playing)', '(speaking Spanish)', '(clears throat)', '(laughs and sighs)', '(phone rings in distance)', '("I Want It" playing)', '[he sighs]', '[laughs [loudly]]', '[both]']) {
    assert.equal(cue(text), null, text);
  }
  /** @type {[string, string][]} */
  const mixed = [
    ['[sighs] Fine, take it.', 'Fine, take it.'],
    ['Fine, [sighs] take it.', 'Fine, take it.'],
    ['Fine, take it. (laughs)', 'Fine, take it.'],
    ['Okay [sighs].', 'Okay.'],
    ['Well, [sighs], okay.', 'Well, okay.'],
    ['- [door slams]\n- Who is it?', '- Who is it?'],
    ['- [gasps] Who is it?\n- Nobody.', '- Who is it?\n- Nobody.'],
    ['Come in. [door\nslams] Sit.', 'Come in. Sit.'],
    ['<i>[humming]\nCome in.</i>', '<i>Come in.</i>'],
    ['<i>[whispers] Come in.</i> Now.', '<i>Come in.</i> Now.'],
    ['Come in. <i>[thunder rumbling]</i>', 'Come in.'],
    ['{\\an8}(sighs) Come in.', '{\\an8}Come in.'],
    ['[Ann]: Come in.', 'Come in.'],
    ['[laughs]Come in.', 'Come in.'],
  ];
  for (const [before, after] of mixed) assert.equal(cue(before), after, before);
});

test('captions: what could be speech stays', () => {
  for (const text of [
    '(I told you so.)', '(What was that?)', '(Good night, Ann.)', '[Ann: over here]', 'Call (555) 123-4567.', 'The old (but good) one.', 'Bring the document(s).',
    '[I love you]', 'An open [bracket', '[12]', 'She said - no.', 'Hello  there', '-\n- What?', '...', '[on the phone\n- hi there]',
  ]) assert.equal(cue(text), text);
});

test('captions: sentences, orders, replies and asides in brackets stay', () => {
  const said = ['He cries every night.', 'She never stops talking.', 'And then the music stopped.', 'Stop crying.', 'Nobody cries here.', 'Hello', 'No', 'Wait', 'Thank God'];
  for (const text of said) {
    assert.equal(cue(`(${text})`), `(${text})`);
    assert.equal(cue(`[${text}]`), `[${text}]`);
  }
  for (const text of ['I like it (a lot).', '(Door opens.)', '(stop crying)', '(for crying out loud)', '(wedding rings)', '(good singing)', '(everything stops)', '(♪ the day of the music ♪)', '("Stop," Ann whispers)']) assert.equal(cue(text), text);
});

test('captions: sentences and orders in square brackets stay without a full stop', () => {
  for (const text of [
    '[He is dead]', '[The door is open]', '[She knows everything]', '[This is Paris]', '[Call the police]', '- [He is dead]\n- [They found us]', '[Sit down]', '[Leave]', '[Open up]',
    '[Turn the music off]', '[He cries every night]', '[Ann will come]', '[They\'re here]', '[The music was loud]', '[Someone stole it]',
  ]) assert.equal(cue(text), text);
  for (const text of ['[he sighs]', '[she laughs softly]', '[everyone cheering]', '[Will sighs]', '[can rattles]', '[Ann kisses Ben]', '[in Spanish]', '[both dogs barking]', '[man in the crowd screams]']) assert.equal(cue(text), null, text);
});

test('captions: people and things that do more in round brackets go', () => {
  for (const text of [
    '(Ann and Ben laughing)', '(man and woman crying softly)', '(door opens and closes)', '(the door creaks and slams)', '(wind blowing)', '(whistle blows)', '(gun fires)', '(phone vibrating)',
    '(laughter continues)', '(everyone cheering)', '(clicks tongue)',
  ]) assert.equal(cue(text), null, text);
  for (const text of ['(everyone cheers)', '(Ann and Ben)', '(peace and singing)', '(love and people laughing)', '(shop opens and closes)', '(you and Ben laughing)', '(rings and wedding rings)']) assert.equal(cue(text), text);
});

test('captions: whether the words are English', () => {
  const english = (/** @type {string} */ text) => cleanText(`1\n00:00:01,000 --> 00:00:02,000\n${text}\n`, 'srt').english;
  assert.equal(english('I don’t know what you want. <i>Is that the door?</i>'), true);
  for (const text of ['No sé qué quieres. ¿Es la puerta? [Música]', 'Ich weiß nicht, was du willst. Ist das die Tür?', 'Ik weet niet wat je wilt. Is dat de deur?', 'Je ne sais pas ce que tu veux.', 'Jeg vet ikke hva du vil ha. Er det døren?', '12']) assert.equal(english(text), false, text);
});

test('captions: without brackets only a sound in capitals goes', () => {
  for (const text of ['DOORBELL CHIMES', 'DOOR SLAMS SHUT', 'LAUGHTER', 'CHEERING AND APPLAUSE', 'ANN SIGHS']) assert.equal(cue(text), null, text);
  for (const text of ['doorbell chimes', 'Ann begins humming', 'The phone rings.', 'NO!', 'STOP LAUGHING!', 'NOBODY LAUGHS AT ME', 'MUSIC HALL', 'NEW YORK, 1965', 'BOMB EXPLODES', 'STOP SINGING', 'KEEP SINGING', 'NO SINGING', 'WEDDING RINGS', 'KEEPER OF THE RINGS', 'TEACHING SINGING', 'SINGING LOUDLY']) assert.equal(cue(text), text);
  const loud = '1\n00:00:01,000 --> 00:00:02,000\nTHE PHONE RINGS\n\n2\n00:00:03,000 --> 00:00:04,000\nWHO IS IT? [SIGHS]\n';
  assert.equal(cleanText(loud, 'srt').text, loud.replace(' [SIGHS]', ''), 'in a file that is all capitals they mean nothing');
});

test('captions: speaker labels stay, unless all they introduced went', () => {
  assert.equal(cue('ANN: Come in.'), 'ANN: Come in.');
  assert.equal(cue('ANN [sighs]: Come in.'), 'ANN: Come in.');
  assert.equal(cue('ANN: [sighs]'), null);
  assert.equal(cue('Listen: [beeping]'), 'Listen:');
  assert.equal(cue('ANN:'), 'ANN:');
});

test('captions: lyrics stay, notes without words go', () => {
  for (const text of ['♪ Row, row, row your boat ♪', '♪ Let the music play', '# La la la #', '[♪ Row your boat ♪]']) assert.equal(cue(text), text);
  assert.equal(cue('♪ ♪'), null);
  assert.equal(cue('[♪ gentle music playing ♪]'), null);
  assert.equal(cue('(singing) ♪ Row your boat ♪'), '♪ Row your boat ♪');
});

test('captions: times, order, line ends and encoding stay', () => {
  assert.equal(cue('- [sighs]\n- Hi.\n- Bye.', '\r\n'), '- Hi.\n- Bye.');
  const srt = '7\r\n00:00:01,000 --> 00:00:02,000 X1:10\r\n[sighs] Café – olé\r\n\r\n8\r\n00:00:03,000 --> 00:00:04,000\r\n[sighs]\r\n\r\n9\r\n00:00:05,000 --> 00:00:06,000\r\nBye.';
  const want = '7\r\n00:00:01,000 --> 00:00:02,000 X1:10\r\nCafé – olé\r\n\r\n9\r\n00:00:05,000 --> 00:00:06,000\r\nBye.';
  const run = (/** @type {Buffer} */ b) => cleanCaptions(b, 'srt')?.bytes;
  assert.deepEqual(run(Buffer.from(srt)), Buffer.from(want));
  assert.deepEqual(run(Buffer.from(`\uFEFF${srt}`)), Buffer.from(`\uFEFF${want}`));
  assert.deepEqual(run(Buffer.from(`\uFEFF${srt}`, 'utf16le')), Buffer.from(`\uFEFF${want}`, 'utf16le'));
  assert.deepEqual(run(Buffer.from(`\uFEFF${srt}`, 'utf16le').swap16()), Buffer.from(`\uFEFF${want}`, 'utf16le').swap16());
  const old = (/** @type {string} */ s) => Buffer.from(s.replaceAll('–', '\x96'), 'latin1');
  assert.deepEqual(run(old(srt)), old(want));
  const clean = Buffer.from(want);
  assert.equal(cleanCaptions(clean, 'srt')?.bytes, clean);
  assert.equal(cleanCaptions(Buffer.from([0x83, 0x5B, 0x83, 0x8B, 0x81, 0x5D]), 'srt'), null, 'a script it cannot read safely');
  assert.equal(cleanCaptions(Buffer.from([1, 0, 2, 0]), 'srt'), null);
});

test('captions: WebVTT keeps its header, notes and settings', () => {
  const vtt = 'WEBVTT\n\nNOTE [sighs] is for the editor\n\nintro\n00:01.000 --> 00:02.000 align:start\n<v Ann>[sighs] Come in.</v>\n\n00:03.000 --> 00:04.000\n[door slams]\n\nNOTE end\n';
  assert.equal(cleanText(vtt, 'vtt').text, 'WEBVTT\n\nNOTE [sighs] is for the editor\n\nintro\n00:01.000 --> 00:02.000 align:start\n<v Ann>Come in.</v>\n\nNOTE end\n');
});

test('captions: ASS keeps its styles, drawings and other fields', () => {
  const head = '[Script Info]\nTitle: x\n\n[V4+ Styles]\nStyle: Default,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  const line = (/** @type {string} */ text) => `Dialogue: 0,0:00:01.00,0:00:02.00,Default,[x],0,0,0,,${text}\n`;
  const file = head + line('{\\i1}[sighs]\\NWell, come in.{\\i0}') + line('[door slams]') + line('{\\p1}m 0 0 l 1 1 [sighs]') + line('Hi, (laughs) there') + 'Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,[sighs]\n';
  const out = cleanText(file, 'ass');
  assert.equal(out.text, head + line('{\\i1}Well, come in.{\\i0}') + line('{\\p1}m 0 0 l 1 1 [sighs]') + line('Hi, there') + 'Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,[sighs]\n');
  assert.equal(cleanText(out.text, 'ass').removed, 0);
});

test('captions: strange files take no time', () => {
  const at = '1\n00:00:01,000 --> 00:00:02,000\n';
  const began = Date.now();
  for (const s of ['['.repeat(200000), `${' '.repeat(200000)}[sighs]`, '<a'.repeat(100000), '([sighs'.repeat(700), `${'[a '.repeat(1500)}`]) cleanText(at + s, 'srt');
  cleanText('\n'.repeat(200000), 'srt');
  assert.ok(Date.now() - began < 3000);
});
