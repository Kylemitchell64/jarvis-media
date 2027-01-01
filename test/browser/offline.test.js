'use strict';

// The offline banner: it appears when the server stops answering, and goes away
// on its own once the server is back. The preview is stopped and started here,
// on the same port, so the page keeps the same address.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  WAIT_MS, collectErrors, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview,
} = require('./helpers');

const PORT = 8132;
/** Console messages that a stopped server causes. */
const OUTAGE_MESSAGES = ['net::ERR_', 'TypeError: Failed to fetch'];

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

describe('offline banner', () => {
  it('appears when the server stops and goes away when it is back', async () => {
    let preview = await startTestPreview({ port: PORT });
    const { context, page } = await newPage(browser, { width: 1280, height: 800 });
    try {
      await markGuideSeen(context, preview.url);
      const errors = collectErrors(page);
      await openHome(page, preview.url);
      assert.equal(await page.locator('.offline').count(), 0, 'banner shown while the server is up');

      await preview.close();
      preview = null;

      // Any request that gets no answer marks the page offline, so a tab
      // change is enough to trigger one without waiting for a timer.
      await page.click('.nav-link:has-text("Library")');
      await page.waitForSelector('.offline', { timeout: WAIT_MS });
      await saveShot(page, 'offline-banner-1280.png');

      preview = await startTestPreview({ port: PORT });
      // The page retries every five seconds, so this wait is about one retry.
      await page.waitForSelector('.offline', { state: 'detached', timeout: WAIT_MS });

      // The page is still the same app, not an error page.
      await page.waitForSelector('.header');
      // While the server is away, the browser logs each refused connection and the
      // page logs the request it could not make. Those are the outage itself;
      // anything else is a real error.
      const unexpected = errors.filter((message) => !OUTAGE_MESSAGES.some((text) => message.includes(text)));
      assert.deepEqual(unexpected, []);
    } finally {
      await context.close();
      if (preview) await preview.close();
    }
  });
});

describe('the installed app without its server', () => {
  it('shows the offline page with a button for Tailscale on Android', async () => {
    let preview = await startTestPreview({ port: PORT });
    const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile' });
    const page = await context.newPage();
    try {
      await markGuideSeen(context, preview.url);
      await openHome(page, preview.url);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await preview.close();
      preview = null;
      await page.reload();
      await page.waitForSelector('#action:has-text("Open Tailscale")', { timeout: WAIT_MS });
      assert.match(String(await page.locator('p').textContent()), /Check that Tailscale is on/);
    } finally {
      await context.close();
      if (preview) await preview.close();
    }
  });
});
