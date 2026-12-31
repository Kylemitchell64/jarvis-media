'use strict';

// The loading screen (public/index.html, boot.js), checked without a browser.
// test/browser/reload.test.js looks at it on screen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (/** @type {string} */ name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

test('boot: the raw template is hidden until Vue has rendered', () => {
  assert.match(read('index.html'), /<div id="app" v-cloak>/);
  assert.match(read('style.css'), /\[v-cloak\] > :not\(\.boot\) \{ display: none !important; \}/);
});

test('boot: the loading screen holds no template text and leaves with the first render', () => {
  const html = read('index.html');
  const boot = html.slice(html.indexOf('<div class="boot"'), html.indexOf('<a class="skip-link"'));
  assert.match(boot, /^<div class="boot" v-if="false">/);
  assert.doesNotMatch(boot, /\{\{|v-for|@click|\s:[a-z]+=/);
});

/**
 * Runs boot.js as the page would and fires "load".
 * @param {boolean} cloaked whether the app is still waiting for Vue at that point
 */
function load(cloaked) {
  const seen = { failed: false, focused: false, reloads: 0, click: () => {} };
  const retry = { addEventListener: (/** @type {string} */ _, /** @type {() => void} */ fn) => { seen.click = fn; }, focus: () => { seen.focused = true; } };
  const boot = { classList: { add: (/** @type {string} */ name) => { seen.failed = name === 'failed'; } }, querySelector: () => retry };
  let onLoad = () => {};
  vm.runInNewContext(read('boot.js'), {
    window: { addEventListener: (/** @type {string} */ type, /** @type {() => void} */ fn) => { if (type === 'load') onLoad = fn; } },
    document: { querySelector: () => (cloaked ? boot : null) },
    location: { reload: () => { seen.reloads += 1; } },
  });
  onLoad();
  return seen;
}

test('boot: an app that never started offers another try, ready for a remote', () => {
  const seen = load(true);
  assert.deepEqual([seen.failed, seen.focused], [true, true]);
  seen.click();
  assert.equal(seen.reloads, 1);
});

test('boot: an app that started is left alone', () => {
  const seen = load(false);
  assert.deepEqual([seen.failed, seen.focused], [false, false]);
});
