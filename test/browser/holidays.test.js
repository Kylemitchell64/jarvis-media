'use strict';

// Holiday episodes on the TV, with the date set: the question once, the page,
// the buttons on a show, and the Home row's icon at phone width.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { collectErrors, horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot } = require('./helpers');
const { startPreview } = require('../../scripts/dev/preview');

const TV = { width: 1920, height: 1080 };

/** @type {import('playwright-core').Browser} */
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser.close(); });

/** A site on that date whose My List has one show. Each test has its own, as a question is asked only once. */
async function siteOn(today) {
  const preview = await startPreview({ port: 8138, today });
  const res = await fetch(`${preview.url}/api/watchlist/tv/1001`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'jarvis' }, body: JSON.stringify({ title: 'The Long Orchard' }),
  });
  assert.equal(res.status, 200);
  return preview;
}

/** @param {string} today @param {(page: import('playwright-core').Page, url: string) => Promise<void>} run @param {{ width: number, height: number }} [size] */
async function on(today, run, size = TV) {
  const preview = await siteOn(today);
  const { context, page } = await newPage(browser, size);
  try {
    await markGuideSeen(context, preview.url);
    const errors = collectErrors(page);
    await run(page, preview.url);
    assert.deepEqual(errors, [], 'the page reported errors');
  } finally {
    await context.close();
    await preview.close();
  }
}

it('a week before, the question comes once and the remote can answer it', () => on('2026-12-18', async (page, url) => {
  await openHome(page, `${url}/?tv=1`);
  const ask = page.locator('.holiday-ask');
  await ask.waitFor();
  assert.equal(await ask.locator('.confirm-title').textContent(), 'Christmas is next week.');
  assert.deepEqual(await ask.locator('button').allTextContents().then((all) => all.map((t) => t.trim())), ['Add all', 'Choose', 'Not now']);
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Add all');
  await saveShot(page, 'holiday-question-tv.png');
  await page.keyboard.press('Escape');
  await ask.waitFor({ state: 'detached' });

  const home = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/holidays');
  await page.reload();
  await home;
  await page.locator('.holiday-btn').waitFor();
  // Longer than the page waits after a dialog before it asks.
  await page.waitForTimeout(1500);
  assert.equal(await ask.count(), 0, 'Not now is remembered');
}));

it('Choose opens the page: sure ones ticked, likely ones not, and the size before adding', () => on('2026-12-18', async (page, url) => {
  await openHome(page, `${url}/?tv=1`);
  await page.locator('.holiday-ask').getByRole('button', { name: 'Choose' }).click();
  const panel = page.locator('.holiday-panel');
  const episodes = panel.locator('.holiday-ep');
  await episodes.first().waitFor();
  const ticks = await panel.locator('.holiday-tick[role="checkbox"]').evaluateAll((all) => all.map((b) => b.getAttribute('aria-checked')));
  assert.deepEqual(ticks, ['true', 'false', 'true', 'false'], 'two seasons: the title match ticked, the description match not');
  assert.equal(await panel.getByText('Likely: named only in the description').count(), 2);
  await saveShot(page, 'holiday-page-tv.png');
  // The preview has no download search, so the finished plan is stood in here.
  const ready = { id: 'p1', state: 'ready', done: 2, total: 2, downloads: 2, found: 2, episodes: 2, bytes: 2 * 1024 ** 3, message: '', ids: [], added: [] };
  await page.route(/\/api\/holidays\/(christmas\/plan|plan\/p1)$/, (route) => route.fulfill({ json: ready }));
  await panel.getByRole('button', { name: 'Add 2 episodes' }).click();
  await panel.getByText(/^About 2\.0 GB for 2 of 2 episodes\. [\d.]+ GB free\./).waitFor();
  await panel.getByRole('button', { name: 'Done' }).click();
  await panel.waitFor({ state: 'detached' });
}));

it('on the day it asks again, and a show has its holiday buttons', () => on('2026-12-25', async (page, url) => {
  await openHome(page, `${url}/?tv=1`);
  const ask = page.locator('.holiday-ask');
  await ask.waitFor();
  assert.equal(await ask.locator('.confirm-title').textContent(), 'It is Christmas today.');
  await ask.getByRole('button', { name: 'Not now' }).click();
  await ask.waitFor({ state: 'detached' });

  await page.locator('.row-section').filter({ has: page.locator('.row-title', { hasText: 'Trending TV' }) }).locator('.card[role="button"]').first().click();
  const modal = page.locator('.detail-modal');
  await modal.getByRole('button', { name: 'Add Christmas episodes' }).waitFor();
  assert.equal(await modal.getByRole('button', { name: 'Add Halloween episodes' }).count(), 0, 'out of season is behind the menu');
  await modal.getByRole('button', { name: /^Holiday episodes/ }).click();
  await modal.getByRole('button', { name: 'Add Halloween episodes' }).waitFor();
  await saveShot(page, 'holiday-show-tv.png');
}));

it('the icon fits the header of a narrow phone', () => on('2026-12-10', async (page, url) => {
  await openHome(page, url);
  await page.locator('.holiday-btn').waitFor();
  assert.ok(await horizontalOverflow(page) <= 0);
  await saveShot(page, 'holiday-icon-360.png');
}, { width: 360, height: 740 }));

it('outside a season there is no icon and no question', () => on('2026-06-10', async (page, url) => {
  const answered = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/holidays');
  await openHome(page, `${url}/?tv=1`);
  await answered;
  assert.equal(await page.locator('.holiday-btn').count(), 0);
  assert.equal(await page.locator('.holiday-ask').count(), 0);
}));

it('a holiday request card shows the whole of who asked and for what', () => on('2026-12-18', async (page, url) => {
  const askers = [{ id: 'sam', name: 'Sam', at: 1, holidays: { halloween: 1, christmas: 1 } }];
  await page.route(/\/api\/requests$/, (route) => route.fulfill({ json: { items: [{ id: 1001, media_type: 'tv', title: 'The Long Orchard', year: '2019', poster_path: '', status: 'pending', askers }] } }));
  await openHome(page, url);
  const badge = page.locator('.card-owned', { hasText: 'Sam · incl. Halloween, Christmas episodes' });
  await badge.waitFor();
  const outside = await badge.evaluate((b) => {
    const card = /** @type {Element} */ (b.closest('.card')).getBoundingClientRect(), box = b.getBoundingClientRect();
    return Math.max(card.left - box.left, box.right - card.right, box.bottom - card.bottom);
  });
  assert.ok(outside <= 0, `the badge is clipped by ${outside}px`);
}, { width: 360, height: 740 }));
