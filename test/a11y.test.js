'use strict';

// The page markup keeps the accessibility rules. The checks read
// public/index.html with a small tag scanner, so no HTML library is needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const NAMED = /\s:?(aria-label|aria-labelledby|title)=/;
// A click on the backdrop itself (click.self) only dismisses a layer; Escape does the same, so it is not an action.
const CLICK = /\s(@|v-on:)click(\.(?!self)[\w.]+)?=/;

/**
 * Every element in the markup, with the markup between its opening and closing
 * tags. Comments are dropped first so their words are not read as markup.
 * @param {string} html
 * @returns {{ name: string, attrs: string, inner: string }[]}
 */
function elementsOf(html) {
  const src = html.replace(/<!--[\s\S]*?-->/g, '');
  /** @type {{ name: string, attrs: string, inner: string }[]} */
  const elements = [];
  /** @type {{ el: { name: string, attrs: string, inner: string }, end: number }[]} */
  const open = [];
  for (const m of src.matchAll(TAG)) {
    const [, closing, name, attrs] = m;
    if (closing) {
      for (let i = open.length - 1; i >= 0; i--) {
        if (open[i].el.name === name) {
          open[i].el.inner = src.slice(open[i].end, m.index);
          open.length = i;
          break;
        }
      }
      continue;
    }
    const el = { name, attrs, inner: '' };
    elements.push(el);
    if (!VOID.has(name) && !/\/\s*$/.test(attrs)) open.push({ el, end: m.index + m[0].length });
  }
  return elements;
}

/**
 * What the markup gets wrong: a button with no text and no name, an overlay
 * (data-layer) with no labelled modal dialog inside, and a clickable element
 * that is not a button and cannot be reached or announced.
 * @param {string} html
 * @returns {string[]}
 */
function problemsIn(html) {
  /** @type {string[]} */
  const problems = [];
  for (const el of elementsOf(html)) {
    const attrs = ` ${el.attrs}`;
    const text = el.inner.replace(/<[^>]*>/g, '').trim();
    if (el.name === 'button' && !text && !NAMED.test(attrs)) {
      problems.push(`button with no text and no aria-label or title: <button${attrs.slice(0, 70)}>`);
    }
    if (/\sdata-layer=/.test(attrs)) {
      const dialogs = [el, ...elementsOf(el.inner)].filter((d) => {
        const a = ` ${d.attrs}`;
        return /\srole="dialog"/.test(a) && /\saria-modal="true"/.test(a) && /\s:?aria-label(ledby)?=/.test(a);
      });
      if (!dialogs.length) problems.push(`overlay with data-layer has no dialog with aria-modal and a label: <${el.name}${attrs.slice(0, 70)}>`);
    }
    if (CLICK.test(attrs) && !['button', 'a', 'input', 'select', 'textarea'].includes(el.name)) {
      if (!/\stabindex="0"/.test(attrs) || !/\s:?role=/.test(attrs)) {
        problems.push(`clickable <${el.name}> needs tabindex="0" and a role: <${el.name}${attrs.slice(0, 70)}>`);
      }
    }
  }
  return problems;
}

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('a11y: every button is named, every overlay is a labelled dialog', () => {
  const found = elementsOf(html);
  assert.ok(found.filter((el) => el.name === 'button').length > 50, 'the scanner reads the buttons');
  assert.ok(found.filter((el) => /\sdata-layer=/.test(` ${el.attrs}`)).length >= 9, 'the scanner reads the overlays');
  assert.deepEqual(problemsIn(html), []);
});

test('a11y: the checks catch the failures they are for', () => {
  assert.equal(problemsIn('<button class="x"><svg></svg></button>').length, 1, 'icon-only button without a name');
  assert.deepEqual(problemsIn('<button aria-label="Close"><svg></svg></button>'), []);
  assert.deepEqual(problemsIn('<button :title="label"><svg></svg></button>'), []);
  assert.deepEqual(problemsIn('<button>Play</button>'), []);
  assert.equal(problemsIn('<div data-layer="2"><div>Sheet</div></div>').length, 1, 'overlay without a dialog');
  assert.equal(problemsIn('<div data-layer="2"><div role="dialog" aria-modal="true">Sheet</div></div>').length, 1, 'dialog without a label');
  assert.deepEqual(problemsIn('<div data-layer="2"><div role="dialog" aria-modal="true" :aria-labelledby="id">Sheet</div></div>'), []);
  assert.equal(problemsIn('<div class="card" @click="open()"></div>').length, 1, 'clickable div without tabindex and role');
  assert.deepEqual(problemsIn('<div class="card" tabindex="0" role="button" @click="open()"></div>'), []);
});
