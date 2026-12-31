'use strict';

/**
 * Shared pieces for the browser tests: a Chrome or Edge that is already on the
 * machine, the preview server on a fixed port, and the checks each page gets.
 *
 * Nothing is downloaded. CI uses the Chrome on its Ubuntu image; on a Windows PC
 * the installed Chrome or Edge is used. Set JARVIS_BROWSER_CHANNEL to pick one.
 */

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { startPreview } = require('../../scripts/dev/preview');

/** Screenshots land here for a person to look at. CI keeps them for a week. */
const SCREENSHOT_DIR = path.join(__dirname, '..', '..', 'browser-screenshots');

/** Upper bound for any single wait. Waits end on a condition; this only stops a hang. */
const WAIT_MS = 15000;

/** The widths the home screen must work at. The TV is a 1080p screen in `?tv=1` mode. */
const SIZES = [
  { name: '360', width: 360, height: 740, query: '' },
  { name: '820', width: 820, height: 1180, query: '' },
  { name: '1280', width: 1280, height: 800, query: '' },
  { name: 'tv', width: 1920, height: 1080, query: '?tv=1' },
];

/**
 * Launches the first browser that is installed. The error lists what was tried
 * so a missing browser is easy to fix.
 *
 * @returns {Promise<import('playwright-core').Browser>}
 */
async function launchBrowser() {
  const channels = process.env.JARVIS_BROWSER_CHANNEL ? [process.env.JARVIS_BROWSER_CHANNEL] : ['chrome', 'msedge'];
  const failures = [];
  for (const channel of channels) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (err) {
      failures.push(`${channel}: ${String(err instanceof Error ? err.message : err).split('\n')[0]}`);
    }
  }
  throw new Error(`No browser to test with. Install Chrome or Edge, or set JARVIS_BROWSER_CHANNEL. ${failures.join(' | ')}`);
}

/**
 * Starts the preview on a fixed port from the 8130-8139 range, so it never
 * touches the live server on 8090 or the dev server on 8091.
 *
 * @param {{ port: number, mode?: string, role?: string }} options
 */
function startTestPreview({ port, mode = 'normal', role = 'owner' }) {
  return startPreview({ port, mode, role });
}

/**
 * The welcome guide opens by itself on a first visit. Most tests are not about
 * it, so they mark it as seen before the page loads. The guide tests do not
 * call this.
 *
 * @param {import('playwright-core').BrowserContext} context
 * @param {string} previewUrl
 */
async function markGuideSeen(context, previewUrl) {
  const me = await (await fetch(`${previewUrl}/api/me`)).json();
  // Same key the page writes (app.js, guideKey).
  await context.addInitScript((key) => {
    try { localStorage.setItem(key, '1'); } catch { /* storage blocked: the guide does not show anyway */ }
  }, `jarvis-guide-seen:${me.id}`);
}

/**
 * Collects what the page reports as errors. A failed request in error mode is
 * the outage the mode exists to show, so only 5xx resource messages are let
 * through, and only when the caller says the mode expects them.
 *
 * @param {import('playwright-core').Page} page
 * @param {{ allowServerErrors?: boolean, expected?: RegExp }} [options] `expected`: addresses whose failure is part of the test
 * @returns {string[]}
 */
function collectErrors(page, { allowServerErrors = false, expected } = {}) {
  /** @type {string[]} */
  const errors = [];
  page.on('pageerror', (err) => errors.push(`page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (allowServerErrors && /server responded with a status of 5\d\d/.test(msg.text())) return;
    if (expected?.test(msg.location().url)) return;
    errors.push(`console: ${msg.text()}`);
  });
  return errors;
}

/**
 * Opens a fresh page (own context, so storage is empty) at the given size.
 *
 * @param {import('playwright-core').Browser} browser
 * @param {{ width: number, height: number, hasTouch?: boolean }} size
 */
async function newPage(browser, { width, height, hasTouch }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch });
  context.setDefaultTimeout(WAIT_MS);
  const page = await context.newPage();
  page.setDefaultTimeout(WAIT_MS);
  return { context, page };
}

/**
 * Waits until the first home screen data has arrived and the skeletons are
 * gone. Waiting for the response first means the check cannot pass on the
 * initial empty frame.
 *
 * @param {import('playwright-core').Page} page
 * @param {string} url
 */
async function openHome(page, url) {
  const homeLoaded = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/home');
  await page.goto(url, { waitUntil: 'load' });
  await homeLoaded;
  await page.waitForFunction(() => !document.querySelector('.sk-card, .sk-hero'));
}

/**
 * Saves a viewport screenshot. These are for a person to look at, not for
 * pixel comparison: fonts differ between machines.
 *
 * @param {import('playwright-core').Page} page
 * @param {string} name file name without folder, e.g. home-normal-owner-360.png
 */
async function saveShot(page, name) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name) });
}

/**
 * Waits until an element's text equals the expected text.
 *
 * @param {import('playwright-core').Page} page
 * @param {string} selector
 * @param {string} text
 */
async function waitForText(page, selector, text) {
  await page.waitForFunction(([sel, value]) => document.querySelector(sel)?.textContent?.trim() === value, [selector, text]);
}

/**
 * Returns the page's horizontal overflow in pixels (0 or less means none).
 *
 * @param {import('playwright-core').Page} page
 */
function horizontalOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

module.exports = {
  SCREENSHOT_DIR,
  SIZES,
  WAIT_MS,
  collectErrors,
  horizontalOverflow,
  launchBrowser,
  markGuideSeen,
  newPage,
  openHome,
  saveShot,
  startTestPreview,
  waitForText,
};
