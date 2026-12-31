'use strict';

// Loading and reloading with slow or missing scripts: the raw template and its
// dialogs never show, the placeholders sit where the page's own will, and a
// script that does not arrive ends in a message rather than an empty page.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  SIZES, collectErrors, horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview,
} = require('./helpers');

const APP_JS = '**/app.js*';
const PLACEHOLDERS = ['.logo', '.sk-hero .sk-h1', '.row-section .sk-card'];

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 0 }); });
after(async () => { await browser.close(); await preview.close(); });

/**
 * Keeps a request waiting until the returned function is called.
 *
 * @param {import('playwright-core').Page} page
 * @param {string} pattern
 */
async function hold(page, pattern) {
  let release = () => {};
  const released = new Promise((resolve) => { release = () => resolve(undefined); });
  await page.route(pattern, async (route) => {
    await released;
    await route.continue();
  });
  return release;
}

/** Where the first of each placeholder, and any text in it, is on screen. @param {import('playwright-core').Page} page */
function places(page) {
  return page.evaluate((selectors) => selectors.map((selector) => {
    const found = [...document.querySelectorAll(selector)].find((el) => el.getClientRects().length > 0);
    if (!found) return `${selector}: not on screen`;
    const text = document.createRange();
    text.selectNodeContents(found);
    const boxes = [found.getBoundingClientRect(), text.getBoundingClientRect()];
    return `${selector}: ${boxes.flatMap((r) => [r.left, r.top, r.width, r.height]).map(Math.round).join(' ')}`;
  }), PLACEHOLDERS);
}

/** Only the loading screen is visible. @param {import('playwright-core').Page} page */
async function assertOnlyLoading(page) {
  await page.waitForSelector('.boot .sk-card');
  const seen = await page.evaluate(() => document.body.innerText);
  assert.ok(!seen.includes('{{'), `the raw template shows: ${seen.slice(0, 300)}`);
  assert.equal(await page.locator('[role="dialog"]:visible, .confirm-box:visible, input:visible').count(), 0, 'a dialog or field shows');
  assert.equal(await page.locator('.boot-retry').isVisible(), false, 'a slow script was taken for a missing one');
}

describe('reload with a slow app.js', () => {
  for (const size of [...SIZES, { name: '820-touch', width: 820, height: 1180, query: '', hasTouch: true }]) {
    it(`goes from placeholders to the page at ${size.name}`, async () => {
      const { context, page } = await newPage(browser, size);
      try {
        await markGuideSeen(context, preview.url);
        const errors = collectErrors(page);
        await openHome(page, `${preview.url}/${size.query}`);

        const runApp = await hold(page, APP_JS);
        // Every answer waits, not only /api/home: a row that arrives first (Continue
        // Watching) pushes the placeholders down, which is not the handover.
        const answerData = await hold(page, '**/api/**');
        await page.reload({ waitUntil: 'commit' });
        await assertOnlyLoading(page);
        const loading = await places(page);
        await saveShot(page, `reload-${size.name}.png`);
        assert.ok(await horizontalOverflow(page) <= 0, 'the loading screen scrolls sideways');

        runApp();
        await page.waitForSelector('.boot', { state: 'detached' });
        await page.waitForSelector('#app:not([v-cloak])');
        assert.deepEqual(await places(page), loading, 'something moved when the page took over');
        answerData();
        await page.waitForFunction(() => !document.querySelector('.sk-card, .sk-hero'));
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });
  }

  it('uses the saved theme, also with performance mode and reduced motion', async () => {
    for (const theme of ['cinema', 'slate', 'midnight', 'oled', 'light']) {
      const { context, page } = await newPage(browser, { width: 360, height: 740 });
      try {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await context.addInitScript((value) => localStorage.setItem('jarvis.appearance', value), JSON.stringify({ theme, performance: true }));
        const runApp = await hold(page, APP_JS);
        await page.goto(preview.url, { waitUntil: 'commit' });
        await assertOnlyLoading(page);
        const look = await page.evaluate(() => ({
          page: getComputedStyle(document.body).backgroundColor,
          theme: getComputedStyle(document.documentElement).getPropertyValue('--bg-rgb').trim().split(' ').join(', '),
          shimmer: getComputedStyle(document.querySelector('.boot .sk-card'), '::after').animationName,
        }));
        assert.equal(look.page, `rgb(${look.theme})`, theme);
        assert.equal(look.shimmer, 'none', 'the placeholders move with reduced motion');
        await saveShot(page, `reload-${theme}-360.png`);
        runApp();
      } finally {
        await context.close();
      }
    }
  });
});

describe('a script that does not arrive', () => {
  for (const [name, pattern] of [['app.js', APP_JS], ['Vue', '**/vendor/vue.js*']]) {
    it(`says so and tries again: ${name}`, async () => {
      const { context, page } = await newPage(browser, { width: 1280, height: 800 });
      try {
        await markGuideSeen(context, preview.url);
        await page.route(pattern, (route) => route.abort());
        await page.goto(preview.url);
        const retry = page.getByRole('button', { name: 'Try again' });
        await retry.waitFor();
        assert.equal(await page.locator('.sk:visible').count(), 0, 'placeholders left shimmering');
        assert.ok(!(await page.evaluate(() => document.body.innerText)).includes('{{'));
        await saveShot(page, `reload-failed-${name}.png`);

        await page.unroute(pattern);
        await retry.click();
        await page.waitForSelector('#app:not([v-cloak])');
        await page.waitForFunction(() => !document.querySelector('.sk-card, .sk-hero'));
      } finally {
        await context.close();
      }
    });
  }
});
