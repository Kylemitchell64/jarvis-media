'use strict';

// "Play in Plex" on a phone and in the TV app. The API is played by the test.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, openHome, startTestPreview, WAIT_MS } = require('./helpers');

const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8139 }); });
after(async () => { await browser.close(); await preview.close(); });

/**
 * The first movie of the Library, open, with `/api/plex/playable` answering
 * `link`, or not answering when it is null.
 * @param {{ userAgent?: string, link: object | null, setUp?: () => void }} options
 * @param {(page: import('playwright-core').Page) => Promise<void>} run
 */
async function onTitle({ userAgent, link, setUp }, run) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, userAgent });
  context.setDefaultTimeout(WAIT_MS);
  try {
    await markGuideSeen(context, preview.url);
    if (setUp) await context.addInitScript(setUp);
    const page = await context.newPage();
    await page.route((url) => url.pathname.startsWith('/api/plex/playable/'), (r) => (link ? r.fulfill({ json: link }) : r.abort()));
    await openHome(page, preview.url);
    await page.click('.nav-link:has-text("Library")');
    await page.click('.lib-card');
    await run(page);
  } finally {
    await context.close();
  }
}

describe('Play in Plex', () => {
  it('sends the phone app to the title the server names', () => onTitle(
    { userAgent: PHONE_UA, link: { key: '100', machineId: 'preview', watch: 'movie/some-film' } },
    async (page) => {
      const session = await page.context().newCDPSession(page);
      await session.send('Page.enable');
      const asked = new Promise((resolve) => session.on('Page.frameRequestedNavigation', (e) => resolve(e.url)));
      await page.click('button:has-text("Play in Plex")');
      assert.match(String(await asked), /^intent:\/\/watch\.plex\.tv\/movie\/some-film#Intent;scheme=https;package=com\.plexapp\.android;/);
    }));

  it('reaches the title in a browser without AbortSignal.timeout', () => onTitle(
    {
      userAgent: PHONE_UA,
      link: { key: '100', machineId: 'preview', watch: 'movie/some-film' },
      setUp: () => { delete (/** @type {any} */ (AbortSignal).timeout); },
    },
    async (page) => {
      const session = await page.context().newCDPSession(page);
      await session.send('Page.enable');
      const asked = new Promise((resolve) => session.on('Page.frameRequestedNavigation', (e) => resolve(e.url)));
      await page.click('button:has-text("Play in Plex")');
      assert.match(String(await asked), /^intent:\/\/watch\.plex\.tv\/movie\/some-film#/);
    }));

  it('says so and offers the web page when there is no link for the phone app', () => onTitle(
    { userAgent: PHONE_UA, link: { key: '100', machineId: 'preview', watch: '' } },
    async (page) => {
      await page.click('button:has-text("Play in Plex")');
      const web = page.locator('a:has-text("Open Plex\'s web page")');
      await web.waitFor();
      assert.match(String(await web.getAttribute('href')), /^https:\/\/app\.plex\.tv\/desktop\/#!\/server\/preview\/details/);
    }));

  it('asks the server to follow up on the TV, and says why it could not', () => onTitle(
    {
      link: { key: '100', machineId: 'preview', watch: '' },
      setUp: () => {
        const tv = /** @type {any} */ (window);
        tv.JarvisTVAddresses = ['192.0.2.20'];
        tv.JarvisTVBridge = { openPlex: (/** @type {string} */ id, /** @type {string} */ key) => { tv.opened = [id, key]; }, version: () => 'test' };
      },
    },
    async (page) => {
      let asked;
      await page.route((url) => url.pathname === '/api/plex/show', (r) => {
        asked = r.request().postDataJSON();
        return r.fulfill({ json: { opened: false, reason: 'not-found', message: 'Could not open that film in Plex' } });
      });
      await page.click('button:has-text("Play in Plex")');
      await page.waitForSelector('.toast:has-text("Could not open that film in Plex")');
      assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).opened), ['preview', '100']);
      assert.deepEqual(asked.addresses, ['192.0.2.20']);
      assert.match(asked.key, /^\d+$/);
    }));

  it('says Jarvis did not answer on the phone, not that the title has no link', () => onTitle(
    { userAgent: PHONE_UA, link: null },
    async (page) => {
      await page.click('button:has-text("Play in Plex")');
      await page.waitForSelector('.toast:has-text("Jarvis did not answer")');
      assert.equal(await page.locator('#plex-note-title').count(), 0);
    }));

  it('hands the TV nothing when Jarvis did not answer', () => onTitle(
    {
      link: null,
      setUp: () => {
        const tv = /** @type {any} */ (window);
        tv.JarvisTVBridge = { openPlex: () => { tv.opened = true; }, version: () => 'test' };
      },
    },
    async (page) => {
      let followedUp = false;
      await page.route((url) => url.pathname === '/api/plex/show', (r) => { followedUp = true; return r.abort(); });
      await page.click('button:has-text("Play in Plex")');
      await page.waitForSelector('.toast:has-text("Jarvis did not answer")');
      assert.equal(await page.evaluate(() => /** @type {any} */ (window).opened), undefined);
      assert.equal(followedUp, false);
    }));
});
