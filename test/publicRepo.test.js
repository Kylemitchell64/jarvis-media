'use strict';

// This repository is public. What belongs to one install stays out of it:
// search sources (docs/SOURCES.md), notes about a PC, and personal addresses.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const BINARY = /\.(png|jar|ico|woff2?)$/i;
const PRIVATE_FILES = /(^|\/)(HANDOFF\.md|jarvis-config\.json|stack\.json|sources\.json|jackett-sites\.json|\.env)$|^search-sources\//;
/** @type {Array<[string, RegExp]>} */
const PRIVATE_TEXT = [
  ['a real tailnet name', /\btail(?!1234\b)[0-9a-f]{4,6}\.ts\.net/i],
  ['a personal mail address', /[\w.+-]+@(gmail|outlook|hotmail|icloud|yahoo|proton)\.\w+/i],
  ['a Windows account id', /S-1-5-21-\d+-\d+/],
];

/** @returns {string[] | null} null outside a git checkout ("Download ZIP") */
function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

test('public repo: no search sources, private notes or personal addresses are tracked', (t) => {
  const files = trackedFiles();
  if (!files) return t.skip('not a git checkout');
  assert.deepEqual(files.filter((f) => PRIVATE_FILES.test(f)), []);
  /** @type {string[]} */
  const found = [];
  for (const file of files) {
    const full = path.join(ROOT, file);
    if (BINARY.test(file) || !fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    // The file and the kind only: the match itself is what must not be printed.
    for (const [what, pattern] of PRIVATE_TEXT) if (pattern.test(text)) found.push(`${file}: ${what}`);
    if (/\.py$/.test(file) && /supported_categories/.test(text)) found.push(`${file}: a search plugin`);
  }
  assert.deepEqual(found, []);
});
