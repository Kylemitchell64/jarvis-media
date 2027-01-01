'use strict';

// Runs public/theme.js in a stand-in browser and checks what every theme and
// accent produce: readable text, and settings that survive a reload.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'theme.js'), 'utf8');
const AA_BODY = 4.5; // WCAG AA for normal text
const AA_LARGE = 3; // WCAG AA for large text and UI parts (buttons)

/** @param {{ stored?: Record<string, unknown>, prefersLight?: boolean }} [options] */
function loadTheme({ stored, prefersLight = false } = {}) {
  /** @type {Map<string, string>} */
  const storage = new Map(stored ? [['jarvis.appearance', JSON.stringify(stored)]] : []);
  /** @type {Record<string, string>} */
  const props = {};
  const classes = new Set();
  const root = {
    style: { colorScheme: '', setProperty: (/** @type {string} */ k, /** @type {string} */ v) => { props[k] = v; } },
    classList: { toggle: (/** @type {string} */ c, /** @type {boolean} */ on) => (on ? classes.add(c) : classes.delete(c)) },
  };
  /** @type {any[]} */
  const appended = [];
  const window = {
    matchMedia: () => ({ matches: prefersLight, addEventListener() {} }),
  };
  const context = {
    window,
    localStorage: {
      getItem: (/** @type {string} */ k) => storage.get(k) ?? null,
      setItem: (/** @type {string} */ k, /** @type {string} */ v) => storage.set(k, v),
      removeItem: (/** @type {string} */ k) => storage.delete(k),
    },
    document: {
      documentElement: root,
      head: { appendChild: (/** @type {any} */ el) => appended.push(el) },
      getElementById: (/** @type {string} */ id) => appended.find((el) => el.id === id) || null,
      createElement: () => ({ remove() { appended.splice(appended.indexOf(this), 1); } }),
      querySelector: () => null,
    },
  };
  vm.runInNewContext(SOURCE, context);
  return { api: /** @type {any} */ (window).JarvisAppearance, props, classes, storage, appended };
}

/** @param {string} color "#rrggbb" or "rgb(r g b / a)" (alpha ignored: only solid colours are compared) */
function luminance(color) {
  const parts = color.startsWith('#')
    ? [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16))
    : color.match(/\d+/g).slice(0, 3).map(Number);
  const [r, g, b] = parts.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** @param {string} a @param {string} b */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('theme: every theme and accent keeps text readable', () => {
  const { api } = loadTheme();
  for (const theme of api.themes.map((/** @type {{ id: string }} */ t) => t.id)) {
    for (const accent of api.accents.map((/** @type {{ id: string }} */ a) => a.id)) {
      const t = api.tokens({ ...api.defaults, theme, accent });
      const where = `${theme}/${accent}`;
      for (const surface of [t['--bg'], t['--bg-card']]) {
        assert.ok(contrast(t['--text'], surface) >= AA_BODY, `${where}: text`);
        assert.ok(contrast(t['--text-dim'], surface) >= AA_BODY, `${where}: dim text`);
        assert.ok(contrast(t['--text-muted'], surface) >= AA_BODY, `${where}: muted text`);
      }
      assert.ok(contrast(t['--on-primary'], t['--primary']) >= AA_LARGE, `${where}: button label`);
      assert.ok(contrast(t['--on-accent'], t['--accent']) >= AA_LARGE, `${where}: accent label`);
      assert.ok(contrast(t['--focus'], t['--bg']) >= AA_LARGE, `${where}: focus ring`);
    }
  }
});

/** The veil over one picture colour. @param {string} bg @param {number} veil @param {number} picture 0 or 255 */
function over(bg, veil, picture) {
  const channel = (/** @type {number} */ i) => Math.round(parseInt(bg.slice(i, i + 2), 16) * veil + picture * (1 - veil));
  return `#${[1, 3, 5].map((i) => channel(i).toString(16).padStart(2, '0')).join('')}`;
}

test('theme: text over artwork stays readable, over a white picture and a black one', () => {
  const { api } = loadTheme();
  for (const theme of api.themes.map((/** @type {{ id: string }} */ t) => t.id)) {
    const t = api.tokens({ ...api.defaults, theme });
    for (const picture of [0, 255]) {
      const surface = over(t['--bg'], Number(t['--veil']), picture);
      assert.ok(contrast(t['--text'], surface) >= AA_BODY, `${theme} over ${picture}: text`);
      // Muted text is drawn as dim over artwork (style.css).
      assert.ok(contrast(t['--text-dim'], surface) >= AA_BODY, `${theme} over ${picture}: dim text`);
    }
  }
});

test('theme: artwork is off for OLED and when switched off', () => {
  const { api, classes } = loadTheme();
  assert.ok(!classes.has('no-art'));
  api.set({ theme: 'oled' });
  assert.ok(classes.has('no-art'));
  api.set({ theme: 'cinema', artwork: false });
  assert.ok(classes.has('no-art'));
});

test('theme: defaults to Cinema, which matches the stylesheet fallback', () => {
  const { api, props, classes } = loadTheme();
  assert.deepEqual({ ...api.get() }, { theme: 'cinema', accent: 'classic', glass: true, performance: false, textSize: 'normal', artwork: true, artEverywhere: false });
  assert.equal(props['--bg'], '#000000');
  assert.equal(props['--primary'], '#f5f5f7');
  assert.equal(props['--glass'], 'saturate(180%) blur(30px)');
  assert.ok(!classes.has('perf') && !classes.has('no-glass') && !classes.has('theme-light'));
});

test('theme: choices are saved, and bad saved values fall back to defaults', () => {
  const first = loadTheme();
  first.api.set({ theme: 'slate', accent: 'teal', textSize: 'large' });
  const saved = JSON.parse(first.storage.get('jarvis.appearance') || '{}');
  const again = loadTheme({ stored: saved });
  assert.equal(again.api.get().theme, 'slate');
  assert.equal(again.props['--accent'], '#14b8a6');
  assert.ok(again.classes.has('text-large'));

  const junk = loadTheme({ stored: { theme: 'neon', accent: 'plaid', textSize: 'huge', glass: 'yes' } });
  assert.deepEqual({ ...junk.api.get() }, { theme: 'cinema', accent: 'classic', glass: true, performance: false, textSize: 'normal', artwork: true, artEverywhere: false });
});

test('theme: performance mode drops blur and the web font; System follows the device', () => {
  const { api, props, classes, appended } = loadTheme();
  assert.equal(appended.length, 1, 'web font requested');
  api.set({ performance: true });
  assert.equal(props['--glass'], 'none');
  assert.ok(classes.has('perf') && classes.has('no-glass'));
  assert.equal(appended.length, 0, 'web font removed');

  const light = loadTheme({ stored: { theme: 'system' }, prefersLight: true });
  assert.ok(light.classes.has('theme-light'));
  const dark = loadTheme({ stored: { theme: 'system' }, prefersLight: false });
  assert.ok(!dark.classes.has('theme-light'));
  assert.equal(dark.props['--bg'], '#000000');
});
