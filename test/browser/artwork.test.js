'use strict';

// Artwork behind the pages, at TV size. The screenshots are for a person to
// look at: CI keeps them.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

const PORT = 8139;

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

/** @param {import('playwright-core').Page} page @param {string} selector */
const pictureOf = (page, selector) => page.locator(selector).evaluate((el) => getComputedStyle(el).backgroundImage);

describe('artwork backgrounds', () => {
  it('fills the title page and the Library, other pages by choice, and OLED stays black', async () => {
    const preview = await startTestPreview({ port: PORT });
    const { context, page } = await newPage(browser, { width: 1920, height: 1080 });
    try {
      await markGuideSeen(context, preview.url);
      await openHome(page, `${preview.url}/?tv=1`);
      assert.equal(await page.locator('.art-page').count(), 0);
      await page.locator('.row-scroll .card').first().click();
      await page.locator('.art-title .art-img').waitFor();
      assert.match(await pictureOf(page, '.art-title .art-img'), /\/api\/img\//);
      assert.equal(await page.locator('.detail-hero').evaluate((el) => getComputedStyle(el).backgroundImage), 'none');
      await saveShot(page, 'artwork-title-tv.png');
      await page.keyboard.press('Escape');

      await page.click('.nav-link:has-text("Library")');
      const card = page.locator('.lib-card').nth(3);
      const own = String(await card.locator('img').getAttribute('src')).replace(/\?w=\d+/, '?w=60');
      assert.ok(!(await pictureOf(page, '.art-page .art-img:last-child')).includes(own));
      await card.focus();
      // The small copy of the selected title, once the selection rests on it.
      await page.waitForFunction((src) => document.querySelector('.art-page .art-img:last-child')?.getAttribute('style')?.includes(src), own);
      await saveShot(page, 'artwork-library-tv.png');

      await page.click('.nav-link:has-text("Home")');
      await page.locator('.art-page').waitFor({ state: 'detached' });
      await page.evaluate(() => /** @type {any} */ (window).JarvisAppearance.set({ artEverywhere: true }));
      await page.locator('.art-page .art-img').first().waitFor();

      await page.evaluate(() => /** @type {any} */ (window).JarvisAppearance.set({ theme: 'oled' }));
      assert.equal(await page.locator('.art-page').evaluate((el) => getComputedStyle(el).display), 'none');
    } finally {
      await context.close();
      await preview.close();
    }
  });
});
