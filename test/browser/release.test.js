'use strict';

// A film that is not out yet, on the TV: the notice, My List first, a search
// that is still there but quieter, and what Now in Theaters says.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { collectErrors, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

const TV = { width: 1920, height: 1080 };

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8134 }); });
after(async () => { await preview.close(); await browser.close(); });

it('a film that is not out says so on its poster and page, and offers no download first', async () => {
  const { context, page } = await newPage(browser, TV);
  try {
    await markGuideSeen(context, preview.url);
    const errors = collectErrors(page);
    const future = `${new Date().getFullYear() + 2}-12-17`;
    await page.route('**/api/home', async (route) => {
      const real = await (await route.fetch()).json();
      for (const row of real.rows) if (row.key === 'popularMovies') for (const item of row.items) item.release_date = future;
      await route.fulfill({ json: real });
    });
    await page.route('**/api/details/movie/**', async (route) => {
      const real = await (await route.fetch()).json();
      await route.fulfill({ json: { ...real, release_date: future } });
    });
    await openHome(page, `${preview.url}/?tv=1`);
    const row = page.locator('.row-section').filter({ has: page.locator('.row-title', { hasText: 'Popular Movies' }) });
    const card = row.locator('.card[role="button"]').first();
    assert.equal(await card.locator('.card-owned', { hasText: /Not out yet|In library/ }).count(), 1);
    await row.locator('.card[role="button"]').filter({ hasText: 'Not out yet' }).first().click();

    const modal = page.locator('.detail-modal');
    await modal.locator('.release-banner', { hasText: /^Not out yet\. In theaters on 17 December \d{4}\.$/ }).waitFor();
    assert.match(await modal.locator('.detail-actions button').first().textContent(), /My List/);
    assert.equal(await modal.getByRole('button', { name: 'Search anyway' }).count(), 1);
    assert.equal(await modal.getByRole('button', { name: 'Find Downloads' }).count(), 0);
    await saveShot(page, 'release-not-out-tv.png');
    assert.deepEqual(errors, [], 'the page reported errors');
  } finally {
    await context.close();
  }
});

it('Now in Theaters says that nothing in it can be had yet', async () => {
  const { context, page } = await newPage(browser, TV);
  try {
    await markGuideSeen(context, preview.url);
    await openHome(page, `${preview.url}/?tv=1`);
    const row = page.locator('.row-section').filter({ has: page.locator('.row-title', { hasText: 'Now in Theaters' }) });
    await row.scrollIntoViewIfNeeded();
    assert.equal(await row.locator('.row-note').textContent(), 'In theaters now. Not available yet.');
    await row.locator('.card[role="button"]').first().click();
    await page.locator('.detail-modal .release-banner', { hasText: 'In theaters now. Not available yet.' }).waitFor();
    await saveShot(page, 'release-in-theaters-tv.png');
  } finally {
    await context.close();
  }
});
