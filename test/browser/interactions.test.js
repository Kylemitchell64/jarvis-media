'use strict';

// What a person does on the home screen: the welcome guide, the About panel,
// opening a title and closing it with Escape, and the hero dots.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  collectErrors, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview, waitForText,
} = require('./helpers');

const PORT = 8131;
const DESKTOP = { width: 1280, height: 800 };

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

/** The guide shows its steps; the owner gets more than a member. */
const GUIDE_STEPS = { owner: 5, member: 3 };

for (const role of ['owner', 'member']) {
  describe(`welcome guide, ${role}`, () => {
    /** @type {Awaited<ReturnType<typeof startTestPreview>>} */
    let preview;
    before(async () => { preview = await startTestPreview({ port: PORT, role }); });
    after(async () => { await preview.close(); });

    it('steps through once, then stays closed after a reload', async () => {
      const { context, page } = await newPage(browser, DESKTOP);
      try {
        // No markGuideSeen here: the guide must open on its own the first time.
        const errors = collectErrors(page);
        await openHome(page, preview.url);
        await page.waitForSelector('#guide-title');
        assert.equal(await page.textContent('#guide-title'), 'Welcome to Jarvis Media');

        const total = GUIDE_STEPS[role];
        await waitForText(page, '.guide-count', `1 of ${total}`);
        for (let step = 2; step <= total; step++) {
          await page.click('.guide-body .btn-white');
          await waitForText(page, '.guide-count', `${step} of ${total}`);
        }
        // Back returns one step, and Next goes forward again before Done.
        await page.click('.guide-body .btn-gray');
        await waitForText(page, '.guide-count', `${total - 1} of ${total}`);
        await page.click('.guide-body .btn-white');
        await waitForText(page, '.guide-count', `${total} of ${total}`);
        await saveShot(page, `guide-${role}-last-step.png`);

        await page.click('.guide-body .btn-white'); // Done
        await page.waitForSelector('#guide-title', { state: 'detached' });

        // The guide opens once the signed-in person is known. Waiting for that
        // request means the reload check cannot pass before the guide would open.
        const me = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/me');
        await openHome(page, preview.url);
        await me;
        await page.waitForSelector('.hero-title, .state');
        assert.equal(await page.locator('#guide-title').count(), 0, 'the guide opened again after a reload');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('treats Skip as seen', async () => {
      const { context, page } = await newPage(browser, DESKTOP);
      try {
        await openHome(page, preview.url);
        await page.waitForSelector('.guide-skip');
        await page.click('.guide-skip');
        await page.waitForSelector('#guide-title', { state: 'detached' });
        const me = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/me');
        await openHome(page, preview.url);
        await me;
        await page.waitForSelector('.hero-title, .state');
        assert.equal(await page.locator('#guide-title').count(), 0);
      } finally {
        await context.close();
      }
    });
  });
}

describe('about and detail, owner, desktop', () => {
  /** @type {Awaited<ReturnType<typeof startTestPreview>>} */
  let preview;
  before(async () => { preview = await startTestPreview({ port: PORT }); });
  after(async () => { await preview.close(); });

  it('opens About from the footer', async () => {
    const { context, page } = await newPage(browser, DESKTOP);
    try {
      await markGuideSeen(context, preview.url);
      const errors = collectErrors(page);
      await openHome(page, preview.url);
      await page.click('.home-foot button');
      await page.waitForSelector('#about-title');
      assert.equal(await page.textContent('#about-title'), 'About');
      assert.match(await page.textContent('.about-facts'), /Version/);
      await saveShot(page, 'about-owner-1280.png');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('returns focus to the title card when Escape closes its page', async () => {
    const { context, page } = await newPage(browser, DESKTOP);
    try {
      await markGuideSeen(context, preview.url);
      const errors = collectErrors(page);
      await openHome(page, preview.url);
      const card = page.locator('.row-scroll .card[role="button"]').first();
      const handle = await card.elementHandle();
      await card.click();
      await page.waitForSelector('.detail-modal[role="dialog"]');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.detail-modal', { state: 'detached' });
      await page.waitForFunction((el) => document.activeElement === el, handle);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  it('changes the hero title when a dot is pressed', async () => {
    const { context, page } = await newPage(browser, DESKTOP);
    try {
      await markGuideSeen(context, preview.url);
      const errors = collectErrors(page);
      await openHome(page, preview.url);
      const dots = page.locator('.hero-dot');
      assert.ok(await dots.count() > 1, 'the hero has more than one title');
      const target = (await dots.nth(1).getAttribute('aria-label')).replace(/^Show /, '');
      const shownBefore = (await page.textContent('.hero-title')).trim();
      await dots.nth(1).click();
      await page.waitForFunction((title) => document.querySelector('.hero-title')?.textContent?.trim() === title, target);
      assert.notEqual(target, shownBefore);
      await page.waitForFunction(() => document.querySelectorAll('.hero-dot')[1]?.getAttribute('aria-current') === 'true');
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
