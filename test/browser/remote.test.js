'use strict';

// The TV remote over every tab and sheet: Up and Down never stop on a side
// button (Clear, See all and the like), search and the header lead to the first
// item, a sheet gives its card back, and a held button leaves one ring.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

const PORT = 8139;
const TV = { width: 1920, height: 1080 };
/** More presses than any page has lines. */
const MOST_PRESSES = 60;

/** @typedef {import('playwright-core').Page} Page */

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: PORT }); });
after(async () => { await browser.close(); await preview.close(); });

/** @param {(page: Page) => Promise<void>} run */
async function onTv(run) {
  const { context, page } = await newPage(browser, TV);
  try {
    await markGuideSeen(context, preview.url);
    // Something in My List, so its row and "See all" are on Home.
    await page.route('**/api/watchlist', (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ items: [1, 2, 3].map((n) => ({ id: 1000 + n, media_type: 'movie', title: `Saved ${n}`, poster_path: '/abcdefgh1.jpg' })) }),
    }));
    await openHome(page, `${preview.url}?tv=1`);
    await run(page);
  } finally {
    await context.close();
  }
}

const settled = (/** @type {Page} */ page) => page.waitForTimeout(400);
const key = async (/** @type {Page} */ page, /** @type {string} */ name) => { await page.keyboard.press(name); await page.waitForTimeout(40); };
/** Remembers the focused element, to be asked about later. */
const mark = (/** @type {Page} */ page) => page.evaluateHandle(() => document.activeElement);
const isFocused = (/** @type {Page} */ page, /** @type {any} */ handle) => page.evaluate((el) => document.activeElement === el, handle);

/**
 * Presses one way until focus stops moving, failing on a side button.
 * @param {Page} page @param {'Up' | 'Down'} way @param {string} where for the message
 */
async function walk(page, way, where) {
  for (let i = 0; i < MOST_PRESSES; i++) {
    const held = await mark(page);
    await key(page, `Arrow${way}`);
    const at = await page.evaluate((was) => {
      const el = /** @type {HTMLElement} */ (document.activeElement);
      const text = el.textContent?.trim() || '';
      return { moved: el !== was, side: el.matches('[data-nav-side]') || /^(Clear|See all)$/.test(text), text };
    }, held);
    assert.ok(!at.side, `${where}: ${way} landed on "${at.text}"`);
    if (!at.moved) return;
  }
}

/** Down and back up, from the left and from the far right of the first line. */
async function walkBoth(/** @type {Page} */ page, /** @type {string} */ where) {
  await walk(page, 'Down', where);
  await walk(page, 'Up', where);
  await key(page, 'ArrowDown');
  for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowRight');
  await walk(page, 'Down', where);
  await walk(page, 'Up', where);
}

const openTab = async (/** @type {Page} */ page, /** @type {string} */ name) => {
  await page.locator(`.nav-link:text-is("${name}")`).focus();
  await key(page, 'Enter');
  await settled(page);
  await page.locator(`.nav-link:text-is("${name}")`).focus();
};

describe('the remote on a TV', () => {
  it('walks Home and every tab without stopping on a side button', () => onTv(async (page) => {
    await page.locator('.logo').focus();
    await walkBoth(page, 'Home');
    for (const name of ['Library', 'Live TV', 'My List', 'Downloads']) {
      await openTab(page, name);
      await walkBoth(page, name);
    }
  }));

  it('goes from the search box to the first result', () => onTv(async (page) => {
    await openTab(page, 'Library');
    await page.locator('.search-toggle').focus();
    await key(page, 'Enter');
    await page.waitForFunction(() => document.activeElement?.matches('.search-box input'));
    await page.keyboard.type('harbour');
    await page.waitForSelector('.search-grid .card');
    await settled(page);
    await key(page, 'ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('main .row-section [data-nav-row] [role="button"]')), true);
    await walk(page, 'Down', 'search');
    await walk(page, 'Up', 'search');
  }));

  it('passes the main server notice by going down from search, and reaches it going up', () => onTv(async (page) => {
    await page.route('**/api/health', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), mainServer: 'http://main.invalid' } });
    });
    await page.reload();
    await page.waitForSelector('.notice a');
    await page.locator('.search-toggle').focus();
    await key(page, 'Enter');
    await page.waitForFunction(() => document.activeElement?.matches('.search-box input'));
    await page.keyboard.type('harbour');
    await page.waitForSelector('.search-grid .card');
    await settled(page);
    await key(page, 'ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('main .row-section [data-nav-row] [role="button"]')), true);
    await key(page, 'ArrowUp');
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.notice a')), true);
  }));

  it('drops a download card\'s ring at once, and still fades its highlight', () => onTv(async (page) => {
    await openTab(page, 'Downloads');
    const cards = page.locator('.dl-card');
    await cards.nth(0).focus();
    await settled(page);
    await cards.nth(1).focus();
    assert.deepEqual(await cards.nth(0).evaluate((el) => [getComputedStyle(el).outlineStyle, getComputedStyle(el).boxShadow]), ['none', 'none']);
    await cards.nth(0).evaluate((el) => el.classList.add('highlight'));
    await settled(page);
    assert.notEqual(await cards.nth(0).evaluate((el) => {
      el.classList.remove('highlight');
      return getComputedStyle(el).boxShadow;
    }), 'none');
  }));

  it('goes from the far side of the header to the first item of the page', () => onTv(async (page) => {
    await page.locator('[aria-label="Settings"]').focus();
    await key(page, 'ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.hero-actions .btn')), true);
  }));

  it('reaches See all with Right, and comes back to the card it left', () => onTv(async (page) => {
    const row = page.locator('.row-section:has-text("See all")');
    await row.locator('.card').first().focus();
    for (let i = 0; i < 3; i++) await key(page, 'ArrowRight');
    assert.match(String(await page.evaluate(() => document.activeElement?.textContent)), /See all/);
    await key(page, 'ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.card')), true);
    await key(page, 'ArrowLeft');
    const left = await mark(page);
    await key(page, 'ArrowUp');
    await key(page, 'ArrowDown');
    assert.equal(await isFocused(page, left), true);
  }));

  it('returns from a title and a library sheet to the card, after walking them', () => onTv(async (page) => {
    for (const [name, card] of [['Home', '.row-scroll .card[role="button"] >> nth=2'], ['Library', '.lib-card >> nth=2']]) {
      if (name !== 'Home') await openTab(page, name);
      await page.locator(card).focus();
      const opener = await mark(page);
      await key(page, 'Enter');
      await page.waitForSelector('[data-layer]');
      await settled(page);
      await walk(page, 'Down', `${name} sheet`);
      await walk(page, 'Up', `${name} sheet`);
      await key(page, 'Escape');
      await page.waitForSelector('[data-layer]', { state: 'detached' });
      await settled(page);
      assert.equal(await isFocused(page, opener), true, name);
    }
  }));

  it('walks Settings, its pages and the notifications', () => onTv(async (page) => {
    await page.locator('[aria-label="Settings"]').focus();
    await key(page, 'Enter');
    await page.waitForSelector('.nav-row');
    await settled(page);
    await walk(page, 'Down', 'Settings');
    await walk(page, 'Up', 'Settings');
    const pages = await page.locator('.nav-row').count();
    for (let i = 0; i < pages; i++) {
      await page.locator('.nav-row').nth(i).focus();
      await key(page, 'Enter');
      await settled(page);
      await walk(page, 'Down', `Settings page ${i}`);
      await walk(page, 'Up', `Settings page ${i}`);
      await key(page, 'Escape');
      await page.locator('.nav-row').first().waitFor();
      await settled(page);
    }
    await key(page, 'Escape');
    await page.waitForSelector('[data-layer]', { state: 'detached' });
    await page.locator('.notif-bell').focus();
    await key(page, 'Enter');
    await page.waitForSelector('#notif-title');
    await settled(page);
    await walk(page, 'Down', 'notifications');
    await walk(page, 'Up', 'notifications');
  }));

  it('keeps exactly one card ringed while Right is held', () => onTv(async (page) => {
    const row = page.locator('.row-section:has-text("Hot Picks") .row-scroll');
    await row.locator('.card').first().focus();
    await settled(page);
    const ringed = () => page.evaluate(() => [...document.querySelectorAll('.card')].filter((c) => getComputedStyle(c).boxShadow !== 'none').length);
    // Few enough that the card reached can still be brought to the middle of the 20 in the row.
    for (let i = 0; i < 12; i++) {
      await page.keyboard.down('ArrowRight'); // down again without up is a repeat
      assert.equal(await ringed(), 1, `after press ${i + 1}`);
      await page.waitForTimeout(30);
    }
    await page.keyboard.up('ArrowRight');
    await page.waitForFunction(() => {
      const box = document.activeElement?.getBoundingClientRect();
      return Boolean(box) && Math.abs((box?.left || 0) + (box?.width || 0) / 2 - window.innerWidth / 2) < 20;
    });
  }));

  it('rings a card at full strength at once under a held button, and fades it in for one press', () => onTv(async (page) => {
    await page.locator('.row-section:has-text("Hot Picks") .row-scroll .card').first().focus();
    await settled(page);
    // Read straight after the press: a ring still fading in is not yet 3px wide.
    const full = () => page.evaluate(() => getComputedStyle(/** @type {Element} */ (document.activeElement)).boxShadow.includes('0px 0px 0px 3px'));
    await page.keyboard.down('ArrowRight');
    assert.equal(await full(), false, 'first press');
    await page.keyboard.down('ArrowRight'); // down again without up is a repeat
    assert.equal(await full(), true, 'repeat');
    await page.keyboard.up('ArrowRight');
    await page.keyboard.down('ArrowRight');
    assert.equal(await full(), false, 'one press after holding');
    await page.keyboard.up('ArrowRight');
  }));
});
