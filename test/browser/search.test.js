'use strict';

// The search box: one press opens it with the text box focused, and every box
// that searches or filters follows the typing, also while an on-screen keyboard
// is still composing the word.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { SIZES, collectErrors, launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

const TV = /** @type {(typeof SIZES)[number]} */ (SIZES.find((s) => s.name === 'tv'));
const DESKTOP = { width: 1280, height: 800, query: '' };
const PHONE = { width: 360, height: 740, query: '', hasTouch: true };
const BOX = '.search-box input';
const GB = 1024 ** 3;

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8139 }); });
after(async () => { await browser.close(); await preview.close(); });

/** @typedef {import('playwright-core').Page} Page */

/** @param {{ width: number, height: number, query: string, hasTouch?: boolean }} size @param {(page: Page) => Promise<void>} run */
async function onHome(size, run) {
  const { context, page } = await newPage(browser, size);
  try {
    await markGuideSeen(context, preview.url);
    await page.route(/\/(img\/|api\/plex\/thumb)/, (r) => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"/>' }));
    const errors = collectErrors(page);
    await openHome(page, preview.url + size.query);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

/**
 * Notes every element focus lands on, and how wide it was at that moment, and
 * each property of the search box that starts to animate.
 *
 * @param {Page} page
 */
const watchFocus = (page) => page.evaluate(() => {
  const log = /** @type {{ name: string, width: number }[]} */ ([]);
  const animated = /** @type {string[]} */ ([]);
  Object.assign(window, { focusLog: log, animated });
  document.addEventListener('transitionrun', (event) => {
    if (/** @type {HTMLElement} */ (event.target).matches('.search-box')) animated.push(event.propertyName);
  });
  document.addEventListener('focusin', (event) => {
    const el = /** @type {HTMLElement} */ (event.target);
    log.push({ name: el.closest('.search-box') ? 'search' : el.className, width: el.getBoundingClientRect().width });
  });
});
/** @returns {Promise<{ name: string, width: number }[]>} */
const focusLog = (page) => page.evaluate(() => /** @type {any} */ (window).focusLog.splice(0));
const hasFocus = (/** @type {Page} */ page, /** @type {string} */ selector) => page.waitForFunction((s) => document.activeElement?.matches(s), selector);
const boxClosed = (/** @type {Page} */ page) => page.waitForFunction(() => (document.querySelector('.search-box')?.getBoundingClientRect().width ?? 999) < 30);

describe('opening the search box', () => {
  it('on a TV takes one press, ten times over, and never selects the logo', () => onHome(TV, async (page) => {
    await watchFocus(page);
    for (let i = 0; i < 10; i += 1) {
      await page.focus('.search-toggle');
      await focusLog(page);
      await page.evaluate(() => /** @type {any} */ (window).animated.splice(0));
      await page.keyboard.press('Enter');
      await hasFocus(page, BOX);
      await page.waitForTimeout(450); // past the animation: focus has to stay
      await hasFocus(page, BOX);
      // The opening is still animated. Read from the events: asking for running
      // animations races a slow machine, which may only ask once it is over.
      assert.ok(await page.evaluate(() => /** @type {any} */ (window).animated.includes('clip-path')), 'no opening animation');
      await page.keyboard.type('a');
      assert.equal(await page.inputValue(BOX), 'a');
      const seen = await focusLog(page);
      assert.deepEqual(seen.map((f) => f.name), ['search']);
      assert.ok(seen[0].width > 150, `the box was ${seen[0].width}px wide when it got focus`);
      await page.keyboard.press('Escape');
      await hasFocus(page, '.search-toggle');
      await boxClosed(page);
      assert.ok(!(await focusLog(page)).some((f) => f.name === 'logo'));
    }
  }));

  for (const [name, size] of /** @type {const} */ ([['phone', PHONE], ['computer', DESKTOP]])) {
    it(`on a ${name} focuses a full-width box and closes again`, () => onHome(size, async (page) => {
      await watchFocus(page);
      await page.click('.search-toggle');
      await hasFocus(page, BOX);
      const opened = (await focusLog(page)).find((f) => f.name === 'search');
      assert.ok(opened && opened.width > 90, `the box was ${opened?.width}px wide when it got focus`);
      await page.goBack();
      await boxClosed(page);
    }));
  }
});

/**
 * Types as an Android keyboard does: the word stays "composing", and only the
 * input events tell the page what is in the box.
 *
 * @param {Page} page @param {string} word @param {(typed: string) => Promise<unknown>} check after each letter
 */
async function compose(page, word, check) {
  const keyboard = await page.context().newCDPSession(page);
  for (let end = 1; end <= word.length; end += 1) {
    const text = word.slice(0, end);
    await keyboard.send('Input.imeSetComposition', { text, selectionStart: end, selectionEnd: end });
    await check(text);
  }
}

/** Answers every title search with one movie named after what was asked. @param {Page} page */
const playSearch = (page) => page.route((url) => url.pathname === '/api/search', (r) => {
  const q = new URL(r.request().url()).searchParams.get('q');
  return r.fulfill({ json: { results: [{ id: 1, media_type: 'movie', title: `Found ${q}`, release_date: '2001-01-01', poster_path: '/p.jpg' }] } });
});

describe('searching while the keyboard is still composing', () => {
  for (const [name, size] of /** @type {const} */ ([['TV', TV], ['phone', PHONE]])) {
    it(`follows each letter on a ${name}, and empties with the box`, () => onHome(size, async (page) => {
      await playSearch(page);
      await page.click('.search-toggle');
      await hasFocus(page, BOX);
      await compose(page, 'spid', (typed) => page.waitForSelector(`.row-title:text-is('Results for "${typed}"')`));
      await page.waitForSelector('.search-grid img[alt="Found spid"]');
      await page.fill(BOX, '');
      await page.waitForSelector('.search-grid', { state: 'detached' });
    }));
  }

  it('filters "Search your library" letter by letter', () => onHome(DESKTOP, async (page) => {
    const movie = (/** @type {string} */ key, /** @type {string} */ title) => ({ key, title, year: 2000, sizeBytes: GB, files: 1, addedAt: 1 });
    await page.route((url) => url.pathname === '/api/import', (r) => r.fulfill({ json: { folder: '', files: [] } }));
    await page.route((url) => url.pathname === '/api/plex/library', (r) => r.fulfill({ json: { movies: [movie('1', 'Spider Tale'), movie('2', 'Spare Key')], shows: [], canDelete: true } }));
    await page.click('.nav-link:has-text("Library")');
    await page.waitForSelector('text=Spare Key');
    await page.focus('.lib-filter');
    await compose(page, 'spid', async () => undefined);
    await page.waitForSelector('text=Spare Key', { state: 'detached' });
    await page.waitForSelector('text=Spider Tale');
  }));

  it('searches for an import file’s title as it is typed', () => onHome(DESKTOP, async (page) => {
    await playSearch(page);
    await page.route((url) => url.pathname === '/api/import', (r) => r.fulfill({ json: { folder: 'C:\\Import', files: [{ name: 'Alpha.mkv', size: GB }] } }));
    await page.click('.nav-link:has-text("Library")');
    await page.click('.import-box button:has-text("Which movie?")');
    await page.waitForSelector('text=Found Alpha');
    await page.fill('.import-box input', '');
    await page.waitForSelector('text=Found Alpha', { state: 'detached' });
    await compose(page, 'spid', async () => undefined);
    await page.waitForSelector('text=Found spid');
  }));
});
