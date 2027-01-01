'use strict';

// Thumbs on a title: out of the rows, still found, and back again.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { collectErrors, launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8139 }); });
after(async () => { await browser.close(); await preview.close(); });

/** @param {(page: import('playwright-core').Page) => Promise<void>} run */
async function onTv(run) {
  const { context, page } = await newPage(browser, { width: 1920, height: 1080 });
  try {
    await markGuideSeen(context, preview.url);
    await page.route(/\/(img\/|api\/plex\/thumb)/, (r) => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"/>' }));
    const errors = collectErrors(page);
    await openHome(page, `${preview.url}/?tv=1`);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
const trending = (/** @type {import('playwright-core').Page} */ page) => page.locator('.row-section').filter({ has: page.locator('.row-title', { hasText: 'Trending Movies' }) });

it('a thumb down takes the title out of Home, search still finds it, and Undo brings it back', () => onTv(async (page) => {
  const card = trending(page).locator('.card').first();
  const name = String(await card.locator('img').getAttribute('alt'));
  const inRow = trending(page).locator(`img[alt="${name}"]`);
  await card.click();
  await page.click('.detail-modal button[aria-label="Thumbs down"]');
  await page.waitForSelector('.detail-modal button[aria-label="Thumbs down"][aria-pressed="true"]');
  await page.keyboard.press('Escape');
  await inRow.waitFor({ state: 'detached' });
  await openHome(page, `${preview.url}/?tv=1`);
  assert.equal(await inRow.count(), 0, 'still gone after a reload');
  assert.ok(await trending(page).locator('.card').count() > 5, 'the row is filled up');

  await page.click('button.search-toggle');
  await page.fill('input[aria-label="Search titles, people and genres"]', name);
  await page.locator('.search-grid [aria-label="Thumbs down"]').first().waitFor();
  await page.keyboard.press('Escape');

  await page.click('button[aria-label="Settings"]');
  await page.click('.nav-row:has-text("Turned down")');
  await page.click(`button[aria-label^="Undo "]`);
  await page.locator('text=A thumb down on a title puts it here.').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await inRow.first().waitFor({ state: 'attached' });
}));
