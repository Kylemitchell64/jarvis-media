'use strict';

// The line about something that is down: it says what still works, closes, and
// stays closed after a reload. At TV size it can be reached with the remote.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

const PORT = 8139;

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

describe('something is down', () => {
  it('shows one line, which stays closed', async () => {
    const preview = await startTestPreview({ port: PORT });
    const { context, page } = await newPage(browser, { width: 1920, height: 1080 });
    try {
      await markGuideSeen(context, preview.url);
      await page.route('**/api/health', async (route) => {
        const health = await (await route.fetch()).json();
        await route.fulfill({ json: { ...health, services: { ...health.services, plex: 'down' } } });
      });
      await openHome(page, `${preview.url}/?tv=1`);
      const line = page.locator('.notice.down');
      await line.waitFor();
      assert.match(String(await line.textContent()), /Down: .*Plex.*Still working: /);
      await saveShot(page, 'something-down-tv.png');
      await line.locator('button:has-text("Close")').click();
      await line.waitFor({ state: 'detached' });
      await openHome(page, `${preview.url}/?tv=1`);
      assert.equal(await page.locator('.notice.down').count(), 0);
    } finally {
      await context.close();
      await preview.close();
    }
  });
});
