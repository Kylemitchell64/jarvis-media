'use strict';

// Settings, Devices: a computer that was found is added, shows in the list, and is
// removed only on the second tap. Works at a phone's width.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  collectErrors, horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview,
} = require('./helpers');

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8134 }); });
after(async () => { await browser.close(); await preview.close(); });

it('adds a device from Settings, and removes it on the second tap', async () => {
  const { context, page } = await newPage(browser, { width: 360, height: 740 });
  try {
    await markGuideSeen(context, preview.url);
    // The page may ask for its downloads once more while it is being removed.
    const errors = collectErrors(page, { expected: /\/api\/computers\/desktop\/torrents$/ });
    await openHome(page, preview.url);
    await page.click('button[aria-label="Settings"]');

    const list = page.locator('.device-list');
    await list.getByText('Jarvis is not set up on it').waitFor();
    assert.equal(await list.getByRole('button').count(), 1, 'only a computer running Jarvis can be added');
    await list.getByRole('button', { name: 'Add' }).click();
    await page.getByText('Desktop was added').waitFor();
    assert.match(await list.innerText(), /Desktop\s+On/);
    await list.scrollIntoViewIfNeeded();
    await saveShot(page, 'devices-360.png');
    assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');

    await list.getByRole('button', { name: 'Remove' }).click();
    const sure = list.getByRole('button', { name: 'Remove Desktop?' });
    await sure.waitFor();
    assert.equal((await (await fetch(`${preview.url}/api/computers`)).json()).computers.length, 2, 'one tap changes nothing');
    await sure.click();
    await page.getByText('Desktop was removed. Its files are untouched.').waitFor();
    assert.deepEqual((await (await fetch(`${preview.url}/api/computers`)).json()).computers, []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
