'use strict';

// Sequences that once went wrong: Back after a search, a delete under way, an
// answer that arrives for a title no longer open, a request that fails, and a
// button that disables itself under the TV remote.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

const PORT = 8137;
const CARD = '.row-scroll .card[role="button"]:not(.card-plex)';

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: PORT }); });
after(async () => { await browser.close(); await preview.close(); });

/** @param {(page: import('playwright-core').Page) => Promise<void>} run @param {string} [query] */
async function onPage(run, query = '') {
  const { context, page } = await newPage(browser, { width: 1280, height: 800 });
  try {
    await markGuideSeen(context, preview.url);
    await openHome(page, preview.url + query);
    await run(page);
  } finally {
    await context.close();
  }
}
const tab = (/** @type {import('playwright-core').Page} */ page) => page.textContent('.nav-link.active');
const json = (/** @type {unknown} */ body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

describe('Back', () => {
  it('closes the search and stays on the site', () => onPage(async (page) => {
    await page.click('.search-toggle');
    await page.fill('.search-box input', 'harbour');
    await page.waitForSelector('.search-grid .card');
    await page.goBack();
    await page.waitForSelector('.search-grid', { state: 'detached' });
    assert.equal(await page.inputValue('.search-box input'), '');
    assert.equal(new URL(page.url()).origin, new URL(preview.url).origin);
  }));

  it('returns home once after search and a tab, in any order', () => onPage(async (page) => {
    await page.click('.search-toggle');
    await page.fill('.search-box input', 'harbour');
    await page.click('.nav-link:has-text("Library")');
    assert.equal(await tab(page), 'Library');
    await page.click('.search-toggle');
    await page.click('.nav-link:has-text("My List")');
    assert.equal(await tab(page), 'My List');
    await page.waitForTimeout(200); // the search's entry is dropped in the background
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.nav-link.active')?.textContent === 'Home');
  }));

  it('Escape in the Library filter only clears it', () => onPage(async (page) => {
    await page.click('.nav-link:has-text("Library")');
    await page.fill('.lib-filter', 'har');
    await page.press('.lib-filter', 'Escape');
    assert.equal(await page.inputValue('.lib-filter'), '');
    await page.waitForTimeout(200);
    assert.equal(await tab(page), 'Library');
  }));

  it('while a delete is under way keeps the dialog and the count', () => onPage(async (page) => {
    /** @type {() => void} */
    let answer = () => undefined;
    const held = new Promise((resolve) => { answer = () => resolve(undefined); });
    // Answered here: nothing is deleted, not even made-up titles.
    await page.route('**/api/plex/delete', async (route) => { await held; await route.fulfill(json({ error: 'Wrong PIN. 4 tries left.' }, 403)); });
    await page.click('.nav-link:has-text("Library")');
    await page.click('.lib-grid [role="button"], .lib-card');
    await page.click('[data-layer] button:has-text("Delete")');
    await page.fill('[data-layer] input[type="password"], [data-layer] .pin-input', '0000');
    await page.keyboard.press('Enter');
    await page.goBack();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('text=Wrong PIN').count(), 0);
    answer();
    await page.waitForSelector('text=Wrong PIN');
    await page.goBack(); // the dialog
    await page.waitForSelector('text=Wrong PIN', { state: 'detached' });
    assert.equal(await page.locator('[data-layer]').count(), 1, 'the title is still open');
    await page.goBack(); // the title
    await page.waitForSelector('[data-layer]', { state: 'detached' });
    assert.equal(await tab(page), 'Library');
    await page.goBack(); // the tab: with the count one short, this left the site
    await page.waitForFunction(() => document.querySelector('.nav-link.active')?.textContent === 'Home');
  }));
});

describe('Back after a delete', () => {
  it('works while the library is still being read again', () => onPage(async (page) => {
    await page.route('**/api/plex/delete', (route) => route.fulfill(json({ success: true, title: 'x', freedBytes: 1 })));
    await page.click('.nav-link:has-text("Library")');
    await page.click('.lib-card');
    await page.click('[data-layer] button:has-text("Delete")');
    await page.route('**/api/plex/library*', () => undefined); // never answers
    await page.fill('[data-layer] input[type="password"], [data-layer] .pin-input', '0000');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-layer]', { state: 'detached' });
    await page.waitForTimeout(200);
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.nav-link.active')?.textContent === 'Home');
  }));
});

describe('answers', () => {
  it('a download search answered late does not land on the next title', () => onPage(async (page) => {
    /** @type {() => void} */
    let answer = () => undefined;
    const held = new Promise((resolve) => { answer = () => resolve(undefined); });
    await page.route('**/api/library/search', async (route) => { await held; await route.fulfill(json({ id: 7 })); });
    await page.route('**/api/library/search/7/**', (route) => route.fulfill(json(/status/.test(route.request().url()) ? [{ status: 'Stopped' }]
      : { results: [{ fileUrl: 'magnet:?xt=urn:btih:x', fileName: 'First.Title.1080p', nbSeeders: 5, quality: { sizeGB: 2, label: '1080p', score: 5 } }] })));
    await page.locator(CARD).nth(0).click();
    await page.click('button:has-text("Find Downloads")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.detail-modal', { state: 'detached' });
    await page.locator(CARD).nth(1).click();
    await page.waitForSelector('.detail-modal');
    answer();
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('.quality-section').count(), 0);
  }));

  it('a list that could not be loaded does not claim to be empty', () => onPage(async (page) => {
    await page.route('**/api/watchlist', (route) => route.fulfill(json({ error: 'no' }, 503)));
    await page.click('.nav-link:has-text("My List")');
    await page.waitForSelector("text=My List didn't load");
  }));
});

it('the remote goes on from a button that disabled itself', () => onPage(async (page) => {
  await page.route('**/api/discover/**', () => undefined); // never answers, so Shuffle stays off
  await page.route('**/api/top-rated/**', () => undefined);
  const shuffle = page.locator('button:has-text("Shuffle")').first();
  await shuffle.focus();
  const top = () => page.evaluate(() => (document.activeElement?.getBoundingClientRect().top || 0) + window.scrollY);
  const button = await top();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.disabled && /Shuffl/.test(b.textContent || '')));
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(600);
  assert.ok(await top() > button, 'the next thing below the button, not the top of the page');
}, '?tv=1'));
