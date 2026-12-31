'use strict';

/**
 * How the made-up commercials look and sound (see make-ads.js). Every style is
 * a page of its own with moving parts, some music and a finish, so that two ads
 * after each other do not look like they came from the same place.
 *
 * Movement is CSS only: make-ads.js sets the time of every animation itself and
 * takes one picture after the other.
 */

/** @typedef {{ id: string, kind: string, style: string, voice: string, pace?: number, colors: string[], art: string, title: string, line: string, price: string, small: string, say: string }} Ad */
/** @typedef {{ html: (ad: Ad, seconds: number) => string, css: string, music: string, finish: string, size?: [number, number] }} Style  size: 1280 x 720 when not given */

const RATE = 22050;

/** @param {string} text */
const safe = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Large letters that still fit on the line. @param {string} text @param {number} most @param {number} [width] */
const fit = (text, most, width = 1150) => Math.min(most, Math.floor(width / (Math.max(4, text.length) * 0.62)));
/** Each word in its own box, one after the other. @param {string} text @param {number} from @param {number} step @param {string} motion */
const words = (text, from, step, motion) => text.split(' ').map((w, i) => `<span style="display:inline-block;animation:${motion} both ${(from + i * step).toFixed(2)}s">${safe(w)}</span>`).join(' ');

const BASE = `*{box-sizing:border-box;margin:0}body{width:100vw;height:100vh;overflow:hidden;position:relative;color:#fff;text-align:center}
.f{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:40px}
.a{position:absolute;inset:0}
@keyframes in{from{opacity:0}}@keyframes up{from{opacity:0;transform:translateY(70px)}}@keyframes pop{0%{opacity:0;transform:scale(.2)}70%{transform:scale(1.12)}}
@keyframes slam{0%{opacity:0;transform:scale(5)}60%{opacity:1;transform:scale(.94)}}@keyframes left{from{transform:translateX(-1400px)}}@keyframes right{from{transform:translateX(1400px)}}
@keyframes bob{50%{transform:translateY(-26px) rotate(5deg)}}@keyframes wag{0%,100%{transform:rotate(-7deg)}50%{transform:rotate(7deg)}}@keyframes turn{to{transform:rotate(1turn)}}
@keyframes blink{0%,60%{opacity:1}61%,100%{opacity:0}}@keyframes grow{to{transform:scale(1.18)}}@keyframes roll{to{transform:translateX(-100%)}}@keyframes slide{to{background-position:200px 0}}`;

/** @type {Record<string, Style>} */
const STYLES = {
  // A tape from the nineties.
  tape: {
    css: `body{background:linear-gradient(115deg,var(--a),var(--b),var(--a));background-size:300% 100%;font-family:'Nimbus Sans Narrow',Impact,sans-serif;font-weight:700}
      .t{text-shadow:6px 6px 0 #000,-2px -2px 0 #000,2px -2px 0 #000,-2px 2px 0 #000}.y{color:#ffe94a}`,
    html: (ad, s) => `<div class="f"><div style="font-size:170px;animation:bob 1.1s infinite">${ad.art}</div><div class="t" style="font-size:${fit(ad.title, 150)}px;animation:left .5s both .2s">${safe(ad.title)}</div>
      <div class="t y" style="font-size:52px;animation:right .5s both 2.4s">${safe(ad.line)}</div><div style="animation:pop .5s both ${s * 0.5}s"><div class="t" style="font-size:78px;animation:blink .8s infinite">${safe(ad.price)}</div></div>
      <small class="t" style="font-size:24px;animation:in .5s both ${s * 0.6}s">${safe(ad.small)}</small></div>`,
    music: 'arcade', finish: 'tape', size: [1280, 960],
  },
  // The shop down the road, shouting.
  shout: {
    css: `body{background:var(--b);font-family:'Nimbus Sans',Arial,sans-serif;font-weight:700;font-style:italic}
      .rays{position:absolute;inset:-60%;background:repeating-conic-gradient(var(--a) 0 9deg,var(--b) 9deg 18deg);animation:turn 24s linear infinite}
      .card{background:#fff;color:#c1121f;padding:14px 46px;transform:rotate(-3deg);box-shadow:12px 12px 0 #000}.star{position:absolute;right:60px;bottom:60px;width:300px;height:300px;display:grid;place-content:center;background:#ffd60a;color:#c1121f;font-size:38px;line-height:1.05;padding:40px;clip-path:polygon(50% 0,61% 18%,79% 7%,80% 28%,100% 30%,88% 48%,100% 65%,80% 70%,79% 92%,61% 81%,50% 100%,39% 81%,21% 92%,20% 70%,0 65%,12% 48%,0 30%,20% 28%,21% 7%,39% 18%)}`,
    html: (ad, s) => `<div class="rays"></div><div class="f" style="align-items:flex-start;padding:60px"><div style="animation:slam .4s both .1s"><div class="card" style="font-size:${fit(ad.title, 130, 1000)}px">${safe(ad.title)}</div></div>
      <div style="font-size:50px;background:#000;padding:10px 26px;max-width:860px;text-align:left;animation:left .4s both 2s">${safe(ad.line)}</div><div style="display:flex;gap:30px;font-size:180px;animation:right .5s both 3.2s"><span style="animation:wag .5s infinite">${ad.art}</span><span style="animation:wag .5s .25s infinite">${ad.art}</span></div>
      <small style="font-size:22px;background:#000;padding:4px 14px;animation:in .3s both ${s * 0.65}s">${safe(ad.small)}</small></div><div class="a" style="animation:pop .4s both ${s * 0.45}s"><div class="star" style="animation:wag .7s infinite">${safe(ad.price)}</div></div>`,
    music: 'march', finish: 'none',
  },
  // Perfume, or something that thinks it is.
  luxury: {
    css: `body{background:radial-gradient(circle at 50% 40%,var(--a),#000 70%);font-family:C059,'Century Schoolbook',Georgia,serif;letter-spacing:.12em;color:#f3e3c3}.s{font-family:Z003,'Monotype Corsiva',cursive;letter-spacing:0}`,
    html: (ad, s) => `<div class="f" style="gap:26px"><div style="font-size:190px;filter:drop-shadow(0 20px 40px #000) saturate(.7);animation:in 2.5s both .3s,grow ${s}s linear both">${ad.art}</div>
      <div style="font-size:${fit(ad.title, 84, 900)}px;animation:in 2s both 2s">${safe(ad.title)}</div><div class="s" style="font-size:52px;animation:in 2s both ${s * 0.4}s">${safe(ad.line)}</div><small style="font-size:20px;opacity:.8;animation:in 1.5s both ${s * 0.65}s">${safe(ad.price)}<br>${safe(ad.small)}</small></div>`,
    music: 'strings', finish: 'soft', size: [1280, 640],
  },
  // Black and white, before colour was invented.
  reel: {
    css: `body{background:radial-gradient(#e9e4d8,#8d877a);color:#1c1a17;font-family:URWBookman,'Bookman Old Style',Georgia,serif;font-weight:700}.b{border:10px double #1c1a17;position:absolute;inset:36px;border-radius:30px}.s{font-family:Z003,'Monotype Corsiva',cursive;font-weight:400}`,
    html: (ad, s) => `<div class="b"></div><div class="f"><div class="s" style="font-size:44px;animation:in .6s both .3s">Introducing the marvelous</div><div style="font-size:${fit(ad.title, 104, 1000)}px;animation:pop .6s both 1s">${safe(ad.title)}</div>
      <div style="font-size:190px;animation:wag 1.6s ease-in-out infinite">${ad.art}</div><div class="s" style="font-size:52px;animation:up .8s both ${s * 0.35}s">${safe(ad.line)}</div><div style="font-size:34px;animation:in .6s both ${s * 0.55}s">${safe(ad.price)} &nbsp; <small style="font-weight:400;font-size:22px">${safe(ad.small)}</small></div></div>`,
    music: 'waltz', finish: 'film', size: [1280, 960],
  },
  // A start-up that has raised a lot of money.
  startup: {
    css: `body{background:#fafafa;color:#111;font-family:'URW Gothic','Century Gothic',Inter,sans-serif;font-weight:600}.blob{position:absolute;width:760px;height:760px;border-radius:50%;filter:blur(90px);opacity:.55}.pill{background:#111;color:#fff;border-radius:60px;padding:16px 44px}`,
    html: (ad, s) => `<div class="blob" style="background:var(--a);left:-200px;top:-260px;animation:bob 7s infinite"></div><div class="blob" style="background:var(--b);right:-220px;bottom:-300px;animation:bob 9s infinite"></div>
      <div class="f" style="gap:26px"><div style="font-size:150px;animation:pop .6s both .2s">${ad.art}</div><div style="font-size:${fit(ad.title, 120)}px;letter-spacing:-.04em">${words(ad.title, 0.8, 0.2, 'up .5s')}</div>
      <div style="font-size:44px;font-weight:400;max-width:980px">${words(ad.line, 2.6, 0.16, 'up .4s')}</div><div class="pill" style="font-size:32px;animation:pop .5s both ${s * 0.55}s">${safe(ad.price)}</div><small style="font-size:20px;color:#666;font-weight:400;animation:in .5s both ${s * 0.7}s">${safe(ad.small)}</small></div>`,
    music: 'plucks', finish: 'none',
  },
  // Saturday morning.
  cartoon: {
    css: `body{background:linear-gradient(#5ad1ff,#c9f2ff 62%,#6fd44f 62%);font-family:'Baloo 2','Comic Neue','Comic Sans MS','URW Gothic',sans-serif;font-weight:700}.o{color:#fff;-webkit-text-stroke:10px #1b1b3a;paint-order:stroke fill}.c{position:absolute;font-size:130px}`,
    html: (ad, s) => `<div class="c" style="left:60px;top:30px;animation:bob 4s infinite">☁️</div><div class="c" style="right:90px;top:70px;animation:bob 5s infinite">☁️</div><div class="c" style="right:380px;top:10px;animation:turn 12s linear infinite">🌞</div>
      <div class="f" style="gap:6px"><div class="o" style="font-size:${fit(ad.title, 140)}px">${ad.title.split('').map((c, i) => `<span style="display:inline-block;min-width:.3em;animation:pop .4s both ${(0.2 + i * 0.06).toFixed(2)}s"><span style="display:inline-block;animation:bob ${0.8 + (i % 3) * 0.15}s infinite">${safe(c)}</span></span>`).join('')}</div>
      <div style="display:flex;gap:70px;font-size:210px"><span style="animation:bob .7s infinite">${ad.art}</span><span style="animation:left .6s both 2s"><span style="display:inline-block;animation:bob .7s .2s infinite">${ad.art}</span></span><span style="animation:right .6s both 3s"><span style="display:inline-block;animation:bob .7s .4s infinite">${ad.art}</span></span></div>
      <div class="o" style="font-size:54px;animation:pop .5s both ${s * 0.35}s">${safe(ad.line)}</div><div class="o" style="font-size:44px;color:#ffe94a;animation:pop .5s both ${s * 0.55}s">${safe(ad.price)}</div><small style="color:#1b1b3a;font-size:22px;animation:in .3s both ${s * 0.65}s">${safe(ad.small)}</small></div>`,
    music: 'bounce', finish: 'none',
  },
  // In a world.
  trailer: {
    css: `body{background:#000;font-family:P052,'Palatino Linotype',Palatino,serif;letter-spacing:.18em;text-transform:uppercase}.g{background:radial-gradient(circle at 50% 55%,var(--a),transparent 60%);opacity:.7}`,
    html: (ad, s) => `<div class="a g" style="animation:in 4s both,grow ${s}s linear both"></div><div class="f" style="animation:in .8s both .5s"><div style="animation:in .7s reverse both ${s * 0.33}s;font-size:44px;line-height:1.7;max-width:1000px">${words(ad.line, 0.8, 0.4, 'in .8s')}</div></div>
      <div class="f" style="gap:30px"><div style="font-size:150px;filter:drop-shadow(0 0 50px var(--b));animation:in 1.2s both ${s * 0.4}s">${ad.art}</div><div style="font-size:${fit(ad.title, 92, 880)}px;animation:slam .35s both ${s * 0.55}s">${safe(ad.title)}</div>
      <div style="font-size:30px;animation:in 1s both ${s * 0.72}s">${safe(ad.price)}</div><small style="font-size:16px;opacity:.7;animation:in 1s both ${s * 0.78}s">${safe(ad.small)}</small></div>`,
    music: 'booms', finish: 'soft', size: [1280, 544],
  },
  // Three in the morning, call now.
  call: {
    css: `body{background:linear-gradient(160deg,var(--a),#0b1026);font-family:'Liberation Sans',Arial,sans-serif;font-weight:700}.box{position:absolute;right:50px;top:90px;width:480px;height:560px;background:#fffdf0;border:8px solid #e0a800;color:#111;display:grid;place-content:center;gap:10px;padding:20px}
      .bar{position:absolute;left:0;right:0;bottom:0;height:120px;background:#c1121f;display:flex;align-items:center;justify-content:center;font-size:52px;gap:30px}.tick{position:absolute;bottom:120px;left:0;right:0;height:46px;background:#ffd60a;color:#111;font-size:26px;line-height:46px;white-space:nowrap;overflow:hidden}`,
    html: (ad, s) => `<div class="a" style="left:50px;top:90px;width:660px;height:560px;text-align:left"><div style="font-size:${fit(ad.title, 84, 660)}px;line-height:1.05">${safe(ad.title)}</div>
      ${ad.line.split('. ').map((l, i) => `<div style="font-size:46px;margin-top:34px;animation:left .4s both ${(1.6 + i * 1.6).toFixed(1)}s">✅ ${safe(l)}</div>`).join('')}</div>
      <div class="box"><div style="font-size:190px;animation:wag 1.4s infinite">${ad.art}</div><div style="font-size:42px;color:#c1121f;animation:blink 1s infinite ${s * 0.4}s">${safe(ad.price)}</div></div>
      <div class="tick"><span style="display:inline-block;padding-left:1280px;animation:roll ${s * 1.6}s linear both">${safe(ad.small)} ★ Operators are standing by ★ Some of them are sitting ★ ${safe(ad.small)} ★ Allow 6 to 8 weeks</span></div><div class="bar"><span>CALL NOW</span><span style="animation:blink .7s infinite">1-800-555-01${String(ad.id.length * 7 % 90 + 10)}</span></div>`,
    music: 'lounge', finish: 'tv', size: [1280, 960],
  },
  // From a ministry that does not exist.
  notice: {
    css: `body{background:#f4f1e6;color:#20302c;font-family:C059,'Century Schoolbook',Georgia,serif}.top{position:absolute;left:0;right:0;top:0;height:110px;background:var(--a);color:#fff;font-size:30px;line-height:110px;letter-spacing:.25em}`,
    html: (ad, s) => `<div class="top">A PUBLIC NOTICE</div><div class="f" style="padding-top:130px;gap:24px"><div style="font-size:170px;animation:in 1s both .3s">${ad.art}</div><div style="font-size:${fit(ad.title, 78, 1000)}px;font-weight:700;animation:in 1s both 1s">${safe(ad.title)}</div>
      <div style="font-size:42px;max-width:1000px;line-height:1.35;animation:in 1s both ${s * 0.3}s">${safe(ad.line)}</div><div style="font-size:28px;font-style:italic;animation:in 1s both ${s * 0.6}s">${safe(ad.price)}</div><small style="font-size:19px;opacity:.7;animation:in 1s both ${s * 0.72}s">${safe(ad.small)}</small></div>`,
    music: 'hum', finish: 'film-colour',
  },
  // Somebody discovered neon.
  neon: {
    css: `body{background:#12062b;font-family:'URW Gothic','Century Gothic',sans-serif;font-weight:600}.grid{position:absolute;left:-50%;right:-50%;top:58%;height:80%;background:repeating-linear-gradient(90deg,var(--a) 0 3px,transparent 3px 80px),repeating-linear-gradient(0deg,var(--a) 0 3px,transparent 3px 60px);transform:perspective(300px) rotateX(58deg);opacity:.7;animation:slide 2s linear infinite}
      .sun{position:absolute;left:440px;top:120px;width:400px;height:400px;border-radius:50%;background:repeating-linear-gradient(0deg,#12062b 0 10px,transparent 10px 44px),linear-gradient(#ffd166,var(--b))}.n{text-shadow:0 0 8px #fff,0 0 26px var(--b),0 0 60px var(--b)}`,
    html: (ad, s) => `<div class="sun"></div><div class="grid"></div><div class="f"><div style="font-size:180px;animation:right 1s both .4s"><span style="display:inline-block;animation:bob 1.6s infinite">${ad.art}</span></div><div class="n" style="font-size:${fit(ad.title, 128)}px;font-style:italic;animation:in .1s both 1.4s,blink .3s 1.5s 3">${safe(ad.title)}</div>
      <div class="n" style="font-size:44px;animation:up .6s both 3s">${safe(ad.line)}</div><div style="font-size:40px;color:#ffd166;animation:in .5s both ${s * 0.55}s">${safe(ad.price)}</div><small style="font-size:20px;animation:in .5s both ${s * 0.65}s">${safe(ad.small)}</small></div>`,
    music: 'synth', finish: 'soft',
  },
};

/* ---- Music, made here so that nobody else's is needed ---- */

/** @param {number} note half tones above the A of 220 Hz */
const hz = (note) => 220 * 2 ** (note / 12);
const CHORDS = { happy: [[0, 4, 7], [5, 9, 12], [7, 11, 14], [0, 4, 7]], turn: [[0, 4, 7], [-3, 0, 4], [5, 9, 12], [7, 11, 14]], sad: [[-3, 0, 4], [-7, -3, 0], [0, 4, 7], [-5, -1, 2]] };

/**
 * @param {string} name @param {number} seconds @param {number} seed makes every ad's tune its own
 * @returns {Float32Array}
 */
function music(name, seconds, seed) {
  const out = new Float32Array(Math.ceil(seconds * RATE));
  let state = seed + 1;
  const random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
  const key = Math.floor(random() * 7) - 3;
  /** @param {number} at @param {number} note @param {number} length @param {number} loud @param {'sine' | 'square' | 'saw' | 'bell' | 'pad'} shape */
  const play = (at, note, length, loud, shape) => {
    const f = hz(note + key);
    const first = Math.floor(at * RATE);
    for (let i = 0; i < length * RATE && first + i < out.length; i++) {
      const t = i / RATE;
      const p = f * t;
      const attack = shape === 'pad' ? Math.min(1, t / 0.5) * Math.min(1, (length - t) / 0.6) : Math.min(1, t / 0.005) * Math.exp((-3.5 * t) / length);
      const wave = shape === 'square' ? Math.tanh(4 * Math.sin(2 * Math.PI * p)) * 0.6 : shape === 'saw' ? [1, 2, 3, 4, 5].reduce((v, k) => v + Math.sin(2 * Math.PI * p * k) / k, 0) * 0.5
        : shape === 'bell' ? Math.sin(2 * Math.PI * p + 1.5 * Math.exp(-6 * t) * Math.sin(2 * Math.PI * p * 3.5)) : shape === 'pad' ? (Math.sin(2 * Math.PI * p) + Math.sin(2 * Math.PI * p * 1.004) + 0.4 * Math.sin(4 * Math.PI * p)) / 2 : Math.sin(2 * Math.PI * p);
      out[first + i] += wave * attack * loud;
    }
  };
  /** A drum: low and falling, or a hiss. @param {number} at @param {boolean} low @param {number} loud @param {number} [length] */
  const hit = (at, low, loud, length = low ? 0.18 : 0.06) => {
    const first = Math.floor(at * RATE);
    for (let i = 0; i < length * 4 * RATE && first + i < out.length; i++) {
      const t = i / RATE;
      out[first + i] += loud * Math.exp(-t / (length / 2)) * (low ? Math.sin(2 * Math.PI * (48 * t + 6 * (1 - Math.exp(-t * 25)))) : random() * 2 - 1);
    }
  };
  const chordAt = (/** @type {number[][]} */ all, /** @type {number} */ bar) => all[bar % all.length];
  /** @type {Record<string, () => void>} */
  const pieces = {
    arcade() { const b = 60 / 150; for (let i = 0; i * b / 2 < seconds; i++) { const c = chordAt(CHORDS.turn, Math.floor(i / 8)); play(i * b / 2, c[i % 3] + 12, 0.2, 0.18, 'square'); if (i % 4 === 0) play(i * b / 2, c[0] - 12, 0.4, 0.3, 'square'); if (i % 2) hit(i * b / 2, false, 0.12); else if (i % 4 === 0) hit(i * b / 2, true, 0.6); } },
    march() { const b = 60 / 132; for (let i = 0; i * b < seconds; i++) { const c = chordAt(CHORDS.happy, Math.floor(i / 4)); hit(i * b, i % 2 === 0, i % 2 ? 0.35 : 0.8, i % 2 ? 0.1 : 0.2); for (const n of c) play(i * b + b / 2, n + 12, 0.16, 0.16, 'saw'); play(i * b, c[i % 2 ? 2 : 0] - 12, 0.3, 0.35, 'saw'); if (random() < 0.6) play(i * b, c[Math.floor(random() * 3)] + 24, 0.3, 0.14, 'saw'); } },
    strings() { for (let i = 0; i * 3 < seconds; i++) { const c = chordAt(CHORDS.sad, i); for (const n of [c[0] - 12, ...c, c[1] + 12]) play(i * 3, n, 3.6, 0.13, 'pad'); play(i * 3 + 1.5, c[2] + 24, 2, 0.1, 'bell'); } },
    waltz() { const b = 60 / 168; for (let i = 0; i * b < seconds; i++) { const c = chordAt(CHORDS.happy, Math.floor(i / 6)); if (i % 3 === 0) play(i * b, c[0] - 12, 0.4, 0.35, 'bell'); else for (const n of c) play(i * b, n, 0.18, 0.12, 'bell'); if (i % 3 !== 1 || random() < 0.5) play(i * b, c[Math.floor(random() * 3)] + 12, 0.45, 0.2, 'bell'); } },
    plucks() { const b = 60 / 112; for (let i = 0; i * b / 2 < seconds; i++) { const c = chordAt(CHORDS.turn, Math.floor(i / 8)); if (random() < 0.75) play(i * b / 2, c[Math.floor(random() * 3)] + 12, 0.35, 0.22, 'sine'); if (i % 8 === 0) for (const n of c) play(i * b / 2, n, 2.1, 0.08, 'pad'); if (i % 4 === 0) hit(i * b / 2, true, 0.5); if (i % 4 === 2) hit(i * b / 2, false, 0.16, 0.08); } },
    bounce() { const b = 60 / 176; for (let i = 0; i * b < seconds; i++) { const c = chordAt(CHORDS.happy, Math.floor(i / 8)); if (i % 2) for (const n of c) play(i * b, n + 12, 0.1, 0.13, 'square'); else play(i * b, c[i % 4 ? 2 : 0] - 12, 0.25, 0.4, 'sine'); if (random() < 0.7) play(i * b + b / 2 * (i % 2), c[Math.floor(random() * 3)] + 24, 0.15, 0.2, 'bell'); } },
    booms() { play(0, -24, seconds, 0.12, 'pad'); play(0, -17, seconds, 0.08, 'pad'); for (let at = 0.4; at < seconds; at += seconds * 0.55 / 3) hit(at, true, 1.4, 0.9); for (let at = seconds * 0.35; at < seconds * 0.55; at += 0.12) hit(at, false, 0.02 + 0.25 * (at / seconds) ** 2); hit(seconds * 0.56, true, 2, 1.4); },
    lounge() { const b = 60 / 104; for (let i = 0; i * b / 2 < seconds; i++) { const c = chordAt(CHORDS.turn, Math.floor(i / 8)); if (i % 2 === 0) play(i * b / 2, c[(i / 2) % 3] - 12, 0.5, 0.3, 'sine'); if (i % 8 === 0 || i % 8 === 3) for (const n of [...c, c[0] + 10]) play(i * b / 2, n, 0.5, 0.1, 'bell'); hit(i * b / 2, false, i % 2 ? 0.04 : 0.08); } },
    hum() { for (let i = 0; i * 4 < seconds; i++) { const c = chordAt(CHORDS.happy, i); for (const n of c) play(i * 4, n - 12, 4.4, 0.14, 'pad'); play(i * 4, c[0] + 12, 2.5, 0.12, 'bell'); } },
    synth() { const b = 60 / 118; for (let i = 0; i * b / 4 < seconds; i++) { const c = chordAt(CHORDS.sad, Math.floor(i / 16)); play(i * b / 4, c[0] - 12 + (i % 4 === 2 ? 12 : 0), 0.14, 0.24, 'saw'); if (i % 16 === 0) for (const n of c) play(i * b / 4, n, 2.2, 0.12, 'pad'); if (i % 4 === 0) hit(i * b / 4, true, 0.7); if (i % 8 === 4) hit(i * b / 4, false, 0.3, 0.12); if (i % 3 === 0) play(i * b / 4, c[i % 3] + 24, 0.2, 0.08, 'square'); } },
  };
  pieces[name]();
  return out;
}

/** What ffmpeg does to the picture at the end. @type {Record<string, string>} */
const FINISHES = {
  none: 'null',
  soft: 'gblur=sigma=0.6,vignette=PI/5,noise=alls=5:allf=t',
  tape: 'scale=640:480,chromashift=cbh=4:crh=-4,gblur=sigma=0.9:sigmaV=0.3,eq=saturation=1.35:contrast=1.08,noise=alls=14:allf=t,drawgrid=w=0:h=4:t=1:c=black@0.18',
  tv: 'scale=640:480,eq=saturation=1.2,gblur=sigma=0.5,noise=alls=6:allf=t',
  film: "scale=960:720,hue=s=0,eq=contrast=1.25:brightness='0.03*sin(23*t)+0.02*sin(61*t)':eval=frame,noise=alls=22:allf=t,vignette=PI/4",
  'film-colour': 'eq=saturation=0.75:contrast=0.95,noise=alls=9:allf=t,vignette=PI/6',
};

/** @param {Ad} ad @param {number} seconds */
function page(ad, seconds) {
  const style = STYLES[ad.style];
  return `<!doctype html><meta charset="utf-8"><style>${BASE}\n:root{--a:${ad.colors[0]};--b:${ad.colors[1]}}\n${style.css}</style><body>${style.html(ad, seconds)}</body>`;
}

module.exports = { FINISHES, RATE, STYLES, music, page };
