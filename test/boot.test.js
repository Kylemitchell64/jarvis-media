'use strict';

// The failed-load screen's script (boot.js), run without a browser.
// test/browser/reload.test.js looks at the loading screen itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (/** @type {string} */ name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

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
