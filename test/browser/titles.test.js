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
  // By poster: the made-up names repeat, the posters do not.
  const src = String(await card.locator('img').getAttribute('src'));
  const inRow = trending(page).locator(`img[src="${src}"]`);
  await card.click();
  await page.click('.detail-modal button[aria-label="Thumbs down"]');
  await page.waitForSelector('.detail-modal button[aria-label="Thumbs down"][aria-pressed="true"]');
  await page.keyboard.press('Escape');
  await inRow.waitFor({ state: 'detached' });
  await openHome(page, `${preview.url}/?tv=1`);
  assert.equal(await inRow.count(), 0, 'still gone after a reload');
  assert.ok(await trending(page).locator('.card').count() > 5, 'the row is filled up');

  await page.route((url) => url.pathname === '/api/search', async (r) => {
    const { items } = await (await fetch(`${preview.url}/api/ratings`)).json();
    await r.fulfill({ json: { results: items.map((/** @type {any} */ x) => ({ ...x, title: x.title })) } });
  });
  await page.click('button.search-toggle');
  await page.fill('input[aria-label="Search titles, people and genres"]', 'anything');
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

it('holding OK asks what to do; a press still opens; Do not recommend keeps the selection in the row', () => onTv(async (page) => {
  const cards = trending(page).locator('.card');
  const first = String(await cards.nth(0).locator('img').getAttribute('src'));
  const second = String(await cards.nth(1).locator('img').getAttribute('src'));
  await cards.nth(0).focus();
  await page.keyboard.press('Enter');
  await page.locator('.detail-modal').waitFor();
  assert.equal(await page.locator('.hold-menu').count(), 0);
  await page.keyboard.press('Escape');
  await page.locator('.detail-modal').waitFor({ state: 'detached' });

  await cards.nth(0).focus();
  await page.keyboard.down('Enter');
  await page.locator('.hold-menu').waitFor();
  await page.waitForFunction(() => document.activeElement?.closest('.hold-menu'));
  await page.keyboard.down('Enter'); // the key still held repeats: it presses nothing
  await page.keyboard.up('Enter');
  assert.equal(await page.locator('.hold-menu').count(), 1);
  assert.equal(await page.locator('.detail-modal').count(), 0);
  await page.click('.hold-menu button:has-text("Do not recommend")');
  await trending(page).locator(`img[src="${first}"]`).waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.matches('.toast button'));
  await page.keyboard.press('Enter');
  await trending(page).locator(`img[src="${first}"]`).waitFor();
  await page.waitForFunction((src) => document.activeElement?.querySelector('img')?.getAttribute('src') === src, second);
}));

it('on a title page the remote reaches Undo, and Back or an arrow returns to the next card', () => onTv(async (page) => {
  // The preview's titles have no "More Like This" of their own.
  await page.route('**/api/details/**', async (r) => {
    const data = await (await r.fetch()).json();
    await r.fulfill({ json: { ...data, recommendations: data.similar } });
  });
  await trending(page).locator('.card').first().click();
  const similar = page.locator('.detail-modal [data-hold][data-out]');
  await similar.first().waitFor();
  for (const key of ['Escape', 'ArrowDown']) {
    const next = String(await similar.nth(1).locator('img').getAttribute('src'));
    await similar.first().focus();
    await similar.first().dispatchEvent('contextmenu');
    await page.click('.hold-menu button:has-text("Do not recommend")');
    await page.waitForFunction(() => document.activeElement?.matches('.toast button'));
    await page.keyboard.press(key);
    await page.locator('.toast').waitFor({ state: 'detached' });
    await page.waitForFunction((src) => document.activeElement?.querySelector('img')?.getAttribute('src') === src, next);
    assert.equal(await page.locator('.detail-modal').count(), 1);
  }
}));

it('a Library card held and added to My List is saved with its poster', () => onTv(async (page) => {
  // The preview has no Movies folder, which the import box would report as a failed request.
  await page.route('**/api/import', (r) => r.fulfill({ json: { folder: '', files: [] } }));
  await page.locator('.header button:has-text("Library")').first().click();
  await page.locator('.lib-card').first().dispatchEvent('contextmenu');
  await page.click('.hold-menu button:has-text("Add to My List")');
  await page.locator('.toast:has-text("Added to My List")').waitFor();
  const { items } = await (await fetch(`${preview.url}/api/watchlist`)).json();
  assert.match(items[0].poster_path, /^\/poster\d+\.jpg$/);
}));

it('a right click and a long press of a finger open the menu, and nothing else opens', async () => {
  const { context, page } = await newPage(browser, { width: 360, height: 740, hasTouch: true });
  try {
    await markGuideSeen(context, preview.url);
    await openHome(page, preview.url);
    const card = trending(page).locator('.card').first();
    await card.click({ button: 'right' });
    await page.click('.hold-menu button:has-text("Cancel")');
    await page.locator('.hold-menu').waitFor({ state: 'detached' });

    await card.scrollIntoViewIfNeeded();
    const box = /** @type {{ x: number, y: number, width: number, height: number }} */ (await card.boundingBox());
    const touch = await context.newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await page.locator('.hold-menu').waitFor();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.hold-menu').count(), 1, 'letting go does not close it');
    assert.equal(await page.locator('.detail-modal').count(), 0, 'nor open the title');
  } finally {
    await context.close();
  }
});
