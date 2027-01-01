// Appearance: a few palette values per theme go in, every CSS custom property
// the stylesheet uses comes out. Loaded in <head> before the stylesheet's
// rules paint, so a saved theme never flashes the default first.
//
// Choices are saved per device (localStorage), so the TV and a phone can
// differ. window.JarvisAppearance is the page's way in:
//   JarvisAppearance.get()             current choices
//   JarvisAppearance.set({ theme: 'slate' })
//   JarvisAppearance.themes / .accents what the settings panel lists
(function () {
  'use strict';

  const STORAGE_KEY = 'jarvis.appearance';
  const DEFAULTS = { theme: 'cinema', accent: 'classic', glass: true, performance: false, textSize: 'normal', artwork: true, artEverywhere: false };

  // A theme is a backdrop palette. "line" is how strongly text colour shows
  // through for borders and tints; "link" is the accent when the accent is
  // Classic; "ok" is the colour of finished and owned states.
  const THEMES = {
    cinema: {
      label: 'Cinema', scheme: 'dark',
      bg: '#000000', surface: '#1c1c1e', raised: '#2c2c2e',
      text: '#f5f5f7', dim: '#a1a1a6', muted: '#8e8e93', line: 0.08,
      primary: '#f5f5f7', link: '#0a84ff', ok: '#f5f5f7', warn: '#ffd60a', bad: '#ff453a',
    },
    slate: {
      label: 'Slate', scheme: 'dark',
      bg: '#0f1218', surface: '#171c25', raised: '#212834',
      text: '#e6e9ef', dim: '#a6aebb', muted: '#8a93a3', line: 0.1,
      primary: '#e6e9ef', link: '#78a6ff', ok: '#4ac26b', warn: '#e3b341', bad: '#f47067',
    },
    midnight: {
      label: 'Midnight', scheme: 'dark',
      bg: '#08081a', surface: '#14142b', raised: '#1f1f3d',
      text: '#eceafd', dim: '#aeabd3', muted: '#8f8cb8', line: 0.1,
      primary: '#c4b5fd', link: '#a78bfa', ok: '#86efac', warn: '#fcd34d', bad: '#fb7185',
    },
    oled: {
      label: 'OLED', scheme: 'dark',
      bg: '#000000', surface: '#0b0b0c', raised: '#161618',
      text: '#f2f2f2', dim: '#9a9a9e', muted: '#86868b', line: 0.1,
      primary: '#f2f2f2', link: '#0a84ff', ok: '#f2f2f2', warn: '#ffd60a', bad: '#ff453a',
    },
    light: {
      label: 'Light', scheme: 'light',
      bg: '#f2f2f7', surface: '#ffffff', raised: '#e5e5ea',
      text: '#1c1c1e', dim: '#48484a', muted: '#6c6c70', line: 0.12,
      primary: '#1c1c1e', link: '#0060df', ok: '#1f7a35', warn: '#8a5a00', bad: '#c4161c',
    },
  };
  // "system" is not a palette: it picks light or cinema from the device setting.
  const THEME_ORDER = ['cinema', 'slate', 'midnight', 'oled', 'light', 'system'];

  // Classic keeps each theme's own primary (white buttons on Cinema).
  const ACCENTS = {
    classic: { label: 'Classic', color: null },
    indigo: { label: 'Indigo', color: '#6366f1' },
    blue: { label: 'Blue', color: '#0a84ff' },
    violet: { label: 'Violet', color: '#a855f7' },
    teal: { label: 'Teal', color: '#14b8a6' },
    rose: { label: 'Rose', color: '#f43f5e' },
    amber: { label: 'Amber', color: '#f59e0b' },
  };

  const GLASS_BLUR = 'saturate(180%) blur(30px)';
  const GLASS_ALPHA = 0.72;
  const TOAST_ALPHA = 0.85;
  const HEADER_ALPHA = 0.6;
  // How much of the background colour covers artwork: enough that text stays
  // readable over a white picture, or in the light theme over a black one.
  const VEIL = { dark: 0.85, light: 0.92 };
  const FONT_URL = '/fonts/inter.css'; // served by Jarvis: nothing is fetched from another site

  function rgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function channels(hex) { return rgb(hex).join(' '); }
  function alpha(hex, a) { return 'rgb(' + channels(hex) + ' / ' + a + ')'; }

  // WCAG relative luminance (0 for black, 1 for white).
  function luminance(hex) {
    const c = rgb(hex).map(function (v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  // Black or white text, whichever contrasts more with the colour behind it.
  function readableOn(hex) {
    const l = luminance(hex);
    return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? '#000000' : '#ffffff';
  }

  function load() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (e) { saved = {}; }
    const out = {};
    Object.keys(DEFAULTS).forEach(function (k) { out[k] = saved[k] === undefined ? DEFAULTS[k] : saved[k]; });
    if (THEME_ORDER.indexOf(out.theme) < 0) out.theme = DEFAULTS.theme;
    if (!ACCENTS[out.accent]) out.accent = DEFAULTS.accent;
    if (out.textSize !== 'large') out.textSize = 'normal';
    out.glass = out.glass !== false;
    out.performance = out.performance === true;
    out.artwork = out.artwork !== false;
    out.artEverywhere = out.artEverywhere === true;
    return out;
  }

  const prefersLight = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function resolveTheme(name) {
    if (name === 'system') return prefersLight && prefersLight.matches ? THEMES.light : THEMES.cinema;
    return THEMES[name] || THEMES.cinema;
  }

  /** Every custom property the stylesheet reads, for one set of choices. */
  function tokens(choice) {
    const t = resolveTheme(choice.theme);
    const accent = ACCENTS[choice.accent].color;
    const primary = accent || t.primary;
    const link = accent || t.link;
    const glass = choice.glass && !choice.performance;
    return {
      '--bg': t.bg,
      '--bg-card': t.surface,
      '--bg-hover': t.raised,
      '--text': t.text,
      '--text-dim': t.dim,
      '--text-muted': t.muted,
      '--accent': link,
      '--accent-glow': link,
      '--on-accent': readableOn(link),
      '--primary': primary,
      '--on-primary': readableOn(primary),
      '--focus': t.scheme === 'light' ? t.text : primary,
      '--on-focus': readableOn(t.scheme === 'light' ? t.text : primary),
      '--green': t.ok,
      '--yellow': t.warn,
      '--red': t.bad,
      '--fg-rgb': channels(t.text),
      '--bg-rgb': channels(t.bg),
      '--border': alpha(t.text, t.line),
      '--bg-glass': glass ? alpha(t.surface, GLASS_ALPHA) : t.surface,
      '--surface-glass': glass ? alpha(t.surface, GLASS_ALPHA) : t.surface,
      '--toast-bg': glass ? alpha(t.raised, TOAST_ALPHA) : t.raised,
      '--header-glass': glass ? alpha(t.bg, HEADER_ALPHA) : t.bg,
      '--glass': glass ? GLASS_BLUR : 'none',
      '--veil': String(VEIL[t.scheme]),
    };
  }

  function ensureFont(wanted) {
    let link = document.getElementById('jarvis-font');
    if (wanted && !link) {
      link = document.createElement('link');
      link.id = 'jarvis-font';
      link.rel = 'stylesheet';
      link.href = FONT_URL;
      document.head.appendChild(link);
    } else if (!wanted && link) {
      link.remove();
    }
  }

  let current = load();
  const listeners = [];

  function apply() {
    const root = document.documentElement;
    const map = tokens(current);
    Object.keys(map).forEach(function (k) { root.style.setProperty(k, map[k]); });
    const scheme = resolveTheme(current.theme).scheme;
    root.style.colorScheme = scheme;
    root.classList.toggle('theme-light', scheme === 'light');
    root.classList.toggle('perf', current.performance);
    // OLED is chosen for true black.
    root.classList.toggle('no-art', !current.artwork || current.theme === 'oled');
    root.classList.toggle('no-glass', !current.glass || current.performance);
    root.classList.toggle('text-large', current.textSize === 'large');
    // Performance mode uses the device's own font instead of downloading one.
    ensureFont(!current.performance);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', map['--bg']);
    listeners.forEach(function (fn) { fn(current); });
  }

  if (prefersLight && prefersLight.addEventListener) {
    prefersLight.addEventListener('change', function () { if (current.theme === 'system') apply(); });
  }

  window.JarvisAppearance = {
    themes: THEME_ORDER.map(function (id) {
      const t = id === 'system' ? null : THEMES[id];
      return { id: id, label: t ? t.label : 'System', swatch: t ? [t.bg, t.surface, t.primary] : ['#000000', '#f2f2f7', '#8e8e93'] };
    }),
    accents: Object.keys(ACCENTS).map(function (id) {
      return { id: id, label: ACCENTS[id].label, color: ACCENTS[id].color };
    }),
    defaults: DEFAULTS,
    get: function () { return Object.assign({}, current); },
    set: function (changes) {
      current = Object.assign({}, current, changes);
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch (e) { /* private mode: applies for this visit */ }
      apply();
    },
    reset: function () {
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
      current = load();
      apply();
    },
    onChange: function (fn) { listeners.push(fn); },
    tokens: tokens,
  };

  apply();
})();
