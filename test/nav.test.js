'use strict';

// public/nav.js in a stand-in page: the five rules for where the remote's
// selection goes, and the one steered scroll behind a held button.
// test/browser/remote.test.js walks the real page.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'nav.js'), 'utf8');

/** One simple selector: tag, .class, [attr], [attr="value"] and :not(.class). */
function matchesOne(el, selector) {
  const not = /:not\(\.([\w-]+)\)/.exec(selector);
  if (not && el.classes.includes(not[1])) return false;
  return [...selector.replace(/:not\([^)]*\)/, '').matchAll(/\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|^([a-z]+)/g)].every(([, cls, attr, value, tag]) => {
    if (cls) return el.classes.includes(cls);
    if (attr) return attr in el.attrs && (value === undefined || el.attrs[attr] === value);
    return el.tagName === tag.toUpperCase();
  });
}

/** @param {{ tv?: boolean, reducedMotion?: boolean }} [options] */
function page({ tv = true, reducedMotion = false } = {}) {
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  /** @type {Function[]} */
  let frames = [];
  let clock = 0;
  /** What the page calls when its content changes. */
  let changed = () => {};
  const document = /** @type {any} */ ({
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    querySelectorAll: (selector) => document.documentElement.querySelectorAll(selector),
    activeElement: null,
  });

  /** A box at [left, top, width, height], holding its children. */
  function el(tag, attrs = {}, box = [0, 0, 0, 0], children = []) {
    const { class: classes = '', id = '', ...rest } = attrs;
    const node = /** @type {any} */ ({
      id, tagName: tag.toUpperCase(), attrs: rest, classes: classes.split(' ').filter(Boolean), box, children: [], parentElement: null,
      disabled: false, scrollLeft: 0, scrollTop: 0, scrollWidth: box[2], scrollHeight: box[3], clientWidth: box[2], clientHeight: box[3],
      style: { overflowX: 'visible', overflowY: 'visible', position: 'static', visibility: 'visible' },
      intoView: 0,
      get isConnected() { return node === document.documentElement || Boolean(node.parentElement?.isConnected); },
      get dataset() { return Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v])); },
      classList: { contains: (c) => node.classes.includes(c), add: (c) => node.classes.push(c), toggle: (c, on) => { node.classes = [...node.classes.filter((x) => x !== c), ...(on ? [c] : [])]; } },
      getAttribute: (name) => rest[name] ?? null,
      matches: (selector) => selector.split(', ').some((s) => matchesOne(node, s)),
      closest: (selector) => { let n = node; while (n && !n.matches(selector)) n = n.parentElement; return n; },
      contains: (other) => { let n = other; while (n && n !== node) n = n.parentElement; return Boolean(n); },
      querySelectorAll: (selector) => node.children.flatMap((c) => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]),
      querySelector: (selector) => node.querySelectorAll(selector)[0] || null,
      // Its place on screen, moved by whatever scrolls around it.
      getBoundingClientRect() {
        let [left, top] = node.box;
        const [, , width, height] = node.box;
        for (let p = node.parentElement; p; p = p.parentElement) { left -= p.scrollLeft; top -= p.scrollTop; }
        return { left, top, width, height, right: left + width, bottom: top + height };
      },
      focus: () => { document.activeElement = node; for (const fn of listeners.focusin || []) fn({ target: node }); },
      scrollIntoView: () => { node.intoView += 1; },
      append(...more) { for (const child of more) { child.parentElement = node; node.children.push(child); } return node; },
      remove() { node.parentElement.children.splice(node.parentElement.children.indexOf(node), 1); node.parentElement = null; },
    });
    return node.append(...children);
  }

  document.body = el('body', {}, [0, 0, 1000, 600]);
  document.documentElement = el('html', {}, [0, 0, 1000, 600], [document.body]);
  document.activeElement = document.body;
  const window = /** @type {any} */ ({ matchMedia: () => ({ matches: reducedMotion }), innerHeight: 600 });
  vm.runInNewContext(SOURCE, {
    window, document, URLSearchParams, setTimeout, clearTimeout, location: { search: tv ? '?tv=1' : '' },
    navigator: { userAgent: '' }, sessionStorage: { setItem() {}, getItem: () => (tv ? '1' : null) },
    getComputedStyle: (node) => node.style,
    MutationObserver: class { constructor(fn) { changed = fn; } observe() {} },
    requestAnimationFrame: (fn) => frames.push(fn), cancelAnimationFrame: () => {},
  });

  const nav = window.JarvisNav;
  const here = () => document.activeElement.id;
  return {
    el, nav, document, here, body: document.body,
    key: (key) => { for (const fn of listeners.keydown) fn({ key, preventDefault() {} }); },
    change: () => changed(),
    press: (...directions) => { for (const d of directions) nav.move(d); return here(); },
    /** Run animation frames until nothing asks for another, or `most` of them. */
    run(most = 200) {
      let count = 0;
      for (; frames.length && count < most; count++) {
        clock += 16;
        const due = frames;
        frames = [];
        for (const fn of due) fn(clock);
      }
      return count;
    },
  };
}

const card = (p, id, left, top) => p.el('div', { id, tabindex: '0' }, [left, top, 100, 150]);
const button = (p, id, left, top, attrs = {}, width = 80) => p.el('button', { id, ...attrs }, [left, top, width, 30]);

/** A header, and a section per row: its side button on the right, cards from the left. */
function home(p, rows) {
  const header = p.el('header', { 'data-nav-bar': 'top' }, [0, 0, 1000, 60], [button(p, 'logo', 20, 15), button(p, 'search', 900, 15)]);
  p.body.append(header);
  const sections = rows.map(({ name, side, count = 6 }, r) => {
    const top = 100 + r * 220;
    const cards = Array.from({ length: count }, (_, i) => card(p, `${name}${i}`, 40 + i * 120, top + 40));
    const row = p.el('div', { 'data-nav-row': '' }, [0, top + 40, 1000, 150], cards);
    const head = side ? [button(p, side, 880, top, { 'data-nav-side': '' })] : [];
    const section = p.el('div', { 'data-nav-group': '' }, [0, top, 1000, 200], [...head, row]);
    p.body.append(section);
    return { section, row, cards };
  });
  return { header, sections };
}

test('from the search box, Down goes to the first card of the first result row', () => {
  const p = page();
  const { header } = home(p, [{ name: 'library', count: 2 }, { name: 'result', side: 'clear' }]);
  const input = p.el('input', { id: 'box' }, [700, 15, 180, 30]);
  header.append(input);
  input.focus();
  assert.equal(p.press('down'), 'library0');
});

test('from any header item, Down goes to the first item of the page, not the one under it', () => {
  const p = page();
  home(p, [{ name: 'a' }, { name: 'b' }]);
  p.document.documentElement.querySelectorAll('button').find((b) => b.id === 'search').focus();
  assert.equal(p.press('down'), 'a0');
  assert.equal(p.press('up'), 'logo', 'and Up goes back to the header');
});

test('a header that content has scrolled under is still the last place Up goes', () => {
  const p = page();
  const { sections } = home(p, [{ name: 'a' }, { name: 'b' }]);
  // Mid-scroll: the row above is off the top of the screen, further away than the header.
  sections[0].row.children.forEach((c) => { c.box = [c.box[0], -260, 100, 150]; });
  sections[1].cards[0].box = [40, 70, 100, 150];
  sections[1].cards[0].focus();
  assert.equal(p.press('up'), 'a0');
});

test('Up and Down land on posters, and pass Clear and See all by', () => {
  const p = page();
  home(p, [{ name: 'a' }, { name: 'b', side: 'seeall' }, { name: 'c', side: 'clear' }]);
  p.document.documentElement.querySelectorAll('[tabindex="0"]').find((c) => c.id === 'a5').focus();
  assert.equal(p.press('down'), 'b5');
  assert.equal(p.press('down'), 'c5');
  assert.equal(p.press('up'), 'b5');
});

test('Right from the end of a row reaches its side button, and Left goes back to the card', () => {
  const p = page();
  const { sections } = home(p, [{ name: 'a', side: 'seeall', count: 3 }, { name: 'b' }]);
  sections[0].cards[0].focus();
  assert.equal(p.press('right', 'right'), 'a2');
  assert.equal(p.press('right'), 'seeall');
  assert.equal(p.press('right'), 'seeall', 'nothing further');
  assert.equal(p.press('left'), 'a2');
  assert.equal(p.press('right', 'down'), 'a2', 'Down from it returns to its own row');
});

test('a side button with nothing else in its section is an ordinary stop', () => {
  const p = page();
  const { sections } = home(p, [{ name: 'a' }, { name: 'hot', side: 'shuffle', count: 0 }]);
  sections[0].cards[0].focus();
  assert.equal(p.press('down'), 'shuffle');
});

test('coming back to a row returns to the card left there, until the row changes', () => {
  const p = page();
  const { sections } = home(p, [{ name: 'a' }, { name: 'b' }]);
  sections[0].cards[0].focus();
  assert.equal(p.press('right', 'right', 'right', 'down'), 'b3');
  assert.equal(p.press('left', 'left', 'left', 'up'), 'a3', 'the card left, not the one above');
  assert.equal(p.press('down'), 'b0');
  sections[0].row.append(card(p, 'a6', 760, 140));
  assert.equal(p.press('up'), 'a0', 'the row has other content now');
});

test('a grid is not entered past the line being moved into', () => {
  const p = page();
  const top = button(p, 'filter', 40, 40);
  const cards = [card(p, 'g0', 40, 100), card(p, 'g1', 160, 100), card(p, 'g2', 40, 270), card(p, 'g3', 160, 270)];
  p.body.append(top, p.el('div', { 'data-nav-row': '' }, [0, 100, 1000, 320], cards));
  cards[3].focus();
  top.focus();
  assert.equal(p.press('down'), 'g0');
});

test('closing a sheet returns to the card it was opened from, or the one now in its place', () => {
  const p = page();
  const { sections } = home(p, [{ name: 'a' }]);
  const { cards } = sections[0];
  cards[2].focus();
  const back = p.nav.bookmark();
  const sheet = p.el('div', { 'data-layer': '1' }, [0, 0, 1000, 600], [button(p, 'close', 900, 10)]);
  p.body.append(sheet);
  sheet.children[0].focus();
  sheet.remove();
  back();
  assert.equal(p.here(), 'a2');
  cards[2].remove();
  back();
  assert.equal(p.here(), 'a3');
});

/** Downloads: a grid of cards, each able to open and show its own buttons. */
function downloads(p) {
  const cards = ['a', 'b', 'c', 'd'].map((id, i) => card(p, id, 40, 100 + i * 200));
  p.body.append(p.el('div', { 'data-nav-row': '' }, [0, 100, 1000, 800], cards));
  const open = (i) => {
    const buttons = ['pause', 'stop', 'delete'].map((name, n) => button(p, `${cards[i].id}-${name}`, 40 + n * 90, 210 + i * 200));
    cards[i].append(...buttons);
    return buttons;
  };
  return { cards, open };
}

test('a button inside a card comes back to that card, or to the one in its place', () => {
  const p = page();
  const { cards, open } = downloads(p);
  const buttons = open(1);
  buttons[2].focus();
  const back = p.nav.bookmark();
  back();
  assert.equal(p.here(), 'b-delete', 'a dialog closed with nothing done');
  buttons.forEach((b) => b.remove());
  back();
  assert.equal(p.here(), 'b', 'the card closed, and is still there');
  cards[1].remove();
  back();
  assert.equal(p.here(), 'c', 'the card is gone');
});

test('a card removed after its dialog closed hands focus to the one that takes its place', () => {
  const p = page();
  const { cards, open } = downloads(p);
  const remove = open(1)[2];
  remove.focus();
  const back = p.nav.bookmark();
  // The dialog sits low on the screen, nearer the third card's place than the second's.
  const confirm = button(p, 'confirm', 40, 560);
  const dialog = p.el('div', { 'data-layer': '1' }, [0, 0, 1000, 600], [confirm]);
  p.body.append(dialog);
  confirm.focus();
  p.key('Enter');
  dialog.remove();
  back();
  cards[1].remove();
  cards.slice(2).forEach((c) => { c.box = [c.box[0], c.box[1] - 200, 100, 150]; });
  p.change();
  p.run();
  assert.equal(p.here(), 'c');
});

test('opening a card does not make its row forget where it was left', () => {
  const p = page();
  p.body.append(button(p, 'refresh', 40, 20));
  const { cards, open } = downloads(p);
  cards[0].focus();
  p.press('up');
  open(0);
  const below = button(p, 'below', 40, 1000);
  p.body.append(below);
  cards[3].focus();
  assert.equal(p.press('down'), 'below');
  open(1);
  assert.equal(p.press('up'), 'd');
});

test('a notice under the header is passed by going down, and reached going up', () => {
  const p = page();
  const { header } = home(p, [{ name: 'result' }]);
  const link = p.el('a', { id: 'main', href: '/' }, [450, 65, 100, 20]);
  p.body.append(p.el('div', { 'data-nav-bar': '' }, [0, 60, 1000, 30], [link]));
  const input = p.el('input', { id: 'box' }, [700, 15, 180, 30]);
  header.append(input);
  input.focus();
  assert.equal(p.press('down'), 'result0');
  assert.equal(p.press('up'), 'main');
  assert.equal(p.press('down'), 'result0');
});

/** A row wider than the screen. */
function wideRow(p) {
  const { sections } = home(p, [{ name: 'a', count: 30 }]);
  const { row, cards } = sections[0];
  row.scrollWidth = 3700;
  row.style.overflowX = 'auto';
  cards[0].focus();
  return row;
}

test('held Right: one scroll that moves evenly to the newest target', () => {
  const p = page();
  const row = wideRow(p);
  const seen = [0];
  for (let i = 0; i < 20; i++) {
    p.press('right');
    p.run(3); // a key repeat about every 50 ms
    seen.push(row.scrollLeft);
  }
  const steps = seen.slice(1).map((x, i) => x - seen[i]);
  assert.ok(steps.every((s) => s >= 0), `never back: ${steps}`);
  const cruising = steps.slice(10);
  assert.ok(Math.min(...cruising) > 0.7 * Math.max(...cruising), `no stop and start: ${cruising}`);
  p.run();
  assert.equal(row.scrollLeft, 40 + 20 * 120 + 50 - 500, 'and ends on the card in the middle');
});

test('one press eases there, and other scrolling takes over', () => {
  const p = page();
  const row = wideRow(p);
  for (let i = 0; i < 8; i++) p.press('right');
  p.run(2);
  assert.ok(row.scrollLeft > 0 && row.scrollLeft < 100, 'starts gently');
  row.scrollLeft = 900;
  p.run();
  assert.equal(row.scrollLeft, 900);
});

test('reduced motion, and a screen that is not a TV, leave scrolling to the browser', () => {
  for (const options of [{ reducedMotion: true }, { tv: false }]) {
    const p = page(options);
    wideRow(p);
    p.press('right');
    assert.equal(p.document.activeElement.intoView, 1);
    assert.equal(p.run(), 0);
  }
});
