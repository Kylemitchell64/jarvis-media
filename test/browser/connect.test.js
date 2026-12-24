'use strict';

// The Connect panel at a phone's width: the two QR codes (Tailscale, then Jarvis)
// load, fit the screen, carry alt text, and the panel closes with Escape. The
// address stays as text with its copy button.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  collectErrors, horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview,
} = require('./helpers');

const PORT = 8133;
const PHONE = { width: 360, height: 740 };
const ADDRESS = 'https://jarvis.example.ts.net';
const ALTS = ['QR code for the Tailscale download page', 'QR code for the Jarvis address'];

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

for (const role of ['owner', 'member']) {
  describe(`Connect panel at 360 px, ${role}`, () => {
    /** @type {Awaited<ReturnType<typeof startTestPreview>>} */
    let preview;
    before(async () => { preview = await startTestPreview({ port: PORT, role }); });
    after(async () => { await preview.close(); });

    it('shows both codes inside the screen, and closes with Escape', async () => {
      const { context, page } = await newPage(browser, PHONE);
      try {
        await markGuideSeen(context, preview.url);
        const errors = collectErrors(page);
        await openHome(page, preview.url);

        await page.click('button[aria-label="Connect apps"]');
        await page.waitForSelector('#connect-title');
        await page.waitForFunction(() => {
          const codes = [...document.querySelectorAll('img.connect-qr')];
          return codes.length === 2 && codes.every((img) => img.complete && img.naturalWidth > 0);
        });

        assert.deepEqual(await page.$$eval('img.connect-qr', (imgs) => imgs.map((img) => img.alt)), ALTS);
        const inside = await page.$$eval('img.connect-qr', (imgs) => imgs.every((img) => {
          const box = img.getBoundingClientRect();
          return box.left >= 0 && box.right <= window.innerWidth;
        }));
        assert.ok(inside, 'a code is wider than the screen');
        assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');

        const addresses = await page.$$eval('code.connect-address', (els) => els.map((el) => el.textContent.trim()));
        assert.ok(addresses.includes(ADDRESS), 'the Jarvis address is also shown as text');
        assert.ok(await page.$('.connect-card button:has-text("Copy address")'), 'the address has its copy button');

        const type = await page.evaluate(async () => (await fetch('/api/connect/qr/jarvis')).headers.get('content-type'));
        assert.equal(type, 'image/svg+xml; charset=utf-8');

        await saveShot(page, `connect-360-${role}.png`);
        await page.keyboard.press('Escape');
        await page.waitForSelector('#connect-title', { state: 'detached' });
        assert.deepEqual(errors, [], 'the page reported errors');
      } finally {
        await context.close();
      }
    });
  });
}
