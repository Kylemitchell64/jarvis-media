'use strict';

// Settings, Needs attention: quiet when all is well, and readable on a phone when it is not.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { collectErrors, horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8136 }); });
after(async () => { await browser.close(); await preview.close(); });

it('shows what is wrong in Settings, or says that nothing is', async () => {
  const { context, page } = await newPage(browser, { width: 360, height: 740 });
  try {
    await markGuideSeen(context, preview.url);
    const errors = collectErrors(page);
    await openHome(page, preview.url);
    await page.click('button[aria-label="Settings"]');
    await page.click('.nav-row:has-text("Server status")');
    const section = page.locator('.alert-section');
    await section.getByText(/^Nothing\. Jarvis watches \d+ things/).waitFor();

    await page.route('**/api/alerts', (route) => route.fulfill({ json: {
      alerts: [{ id: 'passed-on:desk:drive:drives', summary: 'Desktop: A drive may be failing', description: 'Windows reports a drive problem: NVMe SSD (Warning, Predictive Failure).', todo: '', from: 'Desktop', since: Date.now() - 7200000 }],
      checks: [],
    } }));
    await page.getByRole('button', { name: 'Refresh' }).click();
    await section.getByText('Desktop: A drive may be failing').waitFor();
    assert.match(await section.innerText(), /Since 2 h ago/);
    await section.scrollIntoViewIfNeeded();
    await saveShot(page, 'alerts-360.png');
    assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

it('draws the last 7 days, says what is under the pointer, and has the numbers as a table', async () => {
  for (const width of [360, 1280]) {
    const { context, page } = await newPage(browser, { width, height: 800 });
    try {
      await markGuideSeen(context, preview.url);
      const errors = collectErrors(page);
      const hour = Date.now() - (Date.now() % 3600000);
      // A night off each day, and a busy evening.
      const hours = Array.from({ length: 168 }, (_, i) => ({ at: hour - (167 - i) * 3600000, cpu: 12 + (i % 24 > 18 ? 55 : (i * 7) % 9), cpuMax: 90, memGB: 7 + ((i * 5) % 11) / 5, freeGB: 300 - i / 3 }))
        .filter((_h, i) => i % 24 > 5);
      await page.route('**/api/history', (route) => route.fulfill({ json: { hours, memoryTotalGB: 15.8, diskTotalGB: 459.5 } }));
      await openHome(page, preview.url);
      await page.click('button[aria-label="Settings"]');
      await page.click('.nav-row:has-text("Server status")');
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      const charts = page.locator('.week-plot');
      await charts.nth(2).waitFor();
      assert.equal(await charts.count(), 3);
      await charts.nth(1).scrollIntoViewIfNeeded();
      await charts.first().hover();
      assert.match(await page.locator('.week-head span').first().innerText(), /busiest minute 90%/);
      await saveShot(page, `week-${width}.png`);
      await page.getByText('Each day in numbers').click();
      assert.ok(await page.locator('.week-table tr').count() >= 8);
      assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});
