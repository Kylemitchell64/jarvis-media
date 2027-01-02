'use strict';

// The Downloads page lists each show still being added, even with nothing
// downloading, and Cancel takes it off. At TV size the remote reaches Cancel.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

const PORT = 8138;

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

describe('a show being added', () => {
  for (const size of [{ name: 'phone', width: 360, height: 740, query: '' }, { name: 'tv', width: 1920, height: 1080, query: '?tv=1' }]) {
    it(`has a row on Downloads with Cancel (${size.name})`, async () => {
      const preview = await startTestPreview({ port: PORT, mode: 'empty' });
      const { context, page } = await newPage(browser, { width: size.width, height: size.height });
      try {
        await markGuideSeen(context, preview.url);
        let cancelled = false;
        await page.route('**/api/library/catchup', (route) => route.fulfill({
          json: cancelled ? [] : [{ tmdbId: 7, title: 'Paper Satellites', message: 'Finding season 2 (2 of 5)…', season: 2, seasons: 5 }],
        }));
        await page.route('**/api/library/catchup/7', (route) => {
          if (route.request().method() === 'DELETE') cancelled = true;
          return route.fulfill({ json: { success: true, cancelled: true, message: 'Cancelled. Nothing had been added.' } });
        });
        await openHome(page, `${preview.url}/${size.query}`);
        await page.locator('button:visible:has-text("Downloads")').first().click();
        const row = page.locator('.adding-row');
        await row.waitFor();
        assert.match(String(await row.textContent()), /Paper Satellites.*season 2 \(2 of 5\)/);
        await saveShot(page, `adding-a-show-${size.name}.png`);
        const cancel = row.locator('button:has-text("Cancel")');
        if (size.name === 'tv') {
          await cancel.focus();
          await page.keyboard.press('Enter');
        } else {
          await cancel.click();
        }
        await row.waitFor({ state: 'detached' });
        assert.equal(cancelled, true);
      } finally {
        await context.close();
        await preview.close();
      }
    });
  }
});
