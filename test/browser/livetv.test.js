'use strict';

// Live TV: the tab shows what is on, Watch opens the player over the page, and
// Back closes it and tells the server. The preview has no video to play, so
// playing itself is not covered here.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8135, role: 'member' }); });
after(async () => { await browser.close(); await preview.close(); });

it('shows the channel, opens the player and closes it with Back', async () => {
  const { context, page } = await newPage(browser, { width: 360, height: 740 });
  try {
    await markGuideSeen(context, preview.url);
    /** @type {string[]} */
    const requests = [];
    page.on('request', (r) => requests.push(new URL(r.url()).pathname));
    await openHome(page, preview.url);
    assert.ok(!requests.includes('/livetv.js'), 'the home screen does not load the player');

    await page.locator('.tabbar').getByRole('button', { name: 'Live TV' }).click();
    await page.getByText('On now').waitFor();
    assert.equal(await page.locator('.live-next li').count(), 5);
    assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');
    await saveShot(page, 'livetv-360.png');

    await page.getByRole('button', { name: 'Watch' }).click();
    const player = page.getByRole('dialog', { name: 'Live TV' });
    await player.waitFor();
    await page.waitForFunction(() => document.querySelector('.live-screen video')?.getAttribute('src'));
    const stopped = page.waitForResponse((r) => r.url().endsWith('/api/livetv/stop') && r.ok());
    await page.goBack();
    await stopped;
    await player.waitFor({ state: 'detached' });
    await page.getByText('On now').waitFor();
  } finally {
    await context.close();
  }
});

it('fills an ad that does not play with a card, and goes on when its time is over', async () => {
  const { context, page } = await newPage(browser, { width: 1280, height: 720 });
  try {
    await markGuideSeen(context, preview.url);
    let tunes = 0;
    // Two seconds before the end of the ads that follow an episode.
    await page.route('**/api/livetv/tune', async (route) => {
      tunes += 1;
      const answer = await (await route.fetch()).json();
      const pods = [{ at: 1300, seconds: 90, ads: [{ id: 'a'.repeat(12), seconds: 90 }] }];
      await route.fulfill({ json: tunes > 1 ? answer : { ...answer, id: '', src: '', pods, moment: { at: 1300, pod: 0, into: 88 } } });
    });
    await openHome(page, preview.url);
    await page.locator('.nav-links').getByRole('button', { name: 'Live TV' }).click();
    await page.getByRole('button', { name: 'Watch' }).click();
    await page.getByText("We'll be right back").waitFor();
    await saveShot(page, 'livetv-card.png');
    await page.waitForFunction(() => document.querySelector('.live-screen > video')?.getAttribute('src'));
    assert.equal(tunes, 2);
    assert.equal(await page.locator('.live-ads').count(), 0);
  } finally {
    await context.close();
  }
});
