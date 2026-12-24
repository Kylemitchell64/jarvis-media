'use strict';

// The home screen in every preview mode and role, at each width. Each page must
// load without errors, must not scroll sideways, and the owner's header must fit
// a phone. A screenshot of each page is saved for a person to look at.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  SIZES, collectErrors, horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview,
} = require('./helpers');

const PORT = 8130;
const MODES = ['normal', 'empty', 'error'];
const ROLES = ['owner', 'member'];

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

for (const mode of MODES) {
  for (const role of ROLES) {
    describe(`home, ${mode} mode, ${role}`, () => {
      /** @type {Awaited<ReturnType<typeof startTestPreview>>} */
      let preview;
      before(async () => { preview = await startTestPreview({ port: PORT, mode, role }); });
      after(async () => { await preview.close(); });

      for (const size of SIZES) {
        it(`renders at ${size.name}`, async () => {
          const { context, page } = await newPage(browser, size);
          try {
            await markGuideSeen(context, preview.url);
            const errors = collectErrors(page, { allowServerErrors: mode === 'error' });
            await openHome(page, `${preview.url}/${size.query}`);

            assert.deepEqual(errors, [], 'the page reported errors');
            assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');

            if (mode === 'error') {
              // The outage must actually show, or the mode proved nothing.
              await page.waitForSelector('.state-title:has-text("Home didn\'t load")');
            } else {
              await page.waitForSelector('.header');
            }

            if (role === 'owner' && size.name === '360') {
              // Every header button must be on screen at a phone width.
              const outside = await page.evaluate(() => [...document.querySelectorAll('.header button, .header a')]
                .filter((el) => el.getClientRects().length > 0)
                .map((el) => ({ label: el.getAttribute('aria-label') || el.textContent.trim(), rect: el.getBoundingClientRect() }))
                .filter(({ rect }) => rect.left < 0 || rect.right > window.innerWidth)
                .map(({ label, rect }) => `${label} (${Math.round(rect.left)}-${Math.round(rect.right)})`));
              assert.deepEqual(outside, [], 'header buttons outside the 360 px viewport');
            }

            await saveShot(page, `home-${mode}-${role}-${size.name}.png`);
          } finally {
            await context.close();
          }
        });
      }
    });
  }
}
