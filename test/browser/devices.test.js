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
    await page.click('.nav-row:has-text("Devices")');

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

it('shows what to run on a new computer, and notices when it has joined', async () => {
  const { context, page } = await newPage(browser, { width: 360, height: 740 });
  try {
    await markGuideSeen(context, preview.url);
    const errors = collectErrors(page);
    await openHome(page, preview.url);
    await page.click('button[aria-label="Settings"]');
    await page.click('.nav-row:has-text("Devices")');
    await page.getByRole('button', { name: 'Add a computer' }).click();
    const steps = page.locator('.setup-steps');
    await steps.getByText('sudo bash jarvis.sh https://jarvis.example.ts.net').waitFor();
    await steps.getByRole('button', { name: 'Copy' }).nth(1).click();
    await page.getByText('Command copied').waitFor();
    await steps.scrollIntoViewIfNeeded();
    await saveShot(page, 'add-computer-360.png');
    assert.ok(await horizontalOverflow(page) <= 0, 'the page scrolls sideways');

    // The new computer's setup script pairs it: the page is told nothing.
    const { found } = await (await fetch(`${preview.url}/api/computers/found`)).json();
    await fetch(`${preview.url}/api/computers/add`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: found.find((/** @type {any} */ f) => f.jarvis).host }) });
    await page.getByText('Desktop was added. You can send downloads to it now.').waitFor();
    assert.equal(await steps.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
