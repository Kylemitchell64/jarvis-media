'use strict';

// Live TV: the tab shows what is on, Watch opens the player over the page, and
// Back closes it and tells the server. The preview has no video to play, so the
// tests that need one put a clock in the place of the player's.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { horizontalOverflow, launchBrowser, markGuideSeen, newPage, openHome, saveShot, startTestPreview } = require('./helpers');

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let owner;
before(async () => {
  browser = await launchBrowser();
  [preview, owner] = await Promise.all([startTestPreview({ port: 8135, role: 'member' }), startTestPreview({ port: 8137 })]);
});
after(async () => { await browser.close(); await Promise.all([preview.close(), owner.close()]); });

/** Videos that play without a file: time passes while they are not paused. */
const fakeVideo = () => {
  const state = new WeakMap();
  const of = (/** @type {any} */ v) => { if (!state.has(v)) state.set(v, { at: 0, since: 0 }); return state.get(v); };
  const P = /** @type {any} */ (HTMLMediaElement.prototype);
  const time = (/** @type {any} */ v) => of(v).at + (of(v).since ? (performance.now() - of(v).since) / 1000 : 0);
  Object.defineProperty(P, 'currentTime', { get() { return time(this); }, set(t) { const s = of(this); s.at = t; if (s.since) s.since = performance.now(); } });
  Object.defineProperty(P, 'paused', { get() { return !of(this).since; } });
  Object.defineProperty(P, 'src', { get() { return this.getAttribute('data-src') || ''; }, set(v) { this.setAttribute('data-src', v); of(this).at = 0; } });
  const getAttribute = P.getAttribute;
  P.getAttribute = function (/** @type {string} */ name) { return getAttribute.call(this, name === 'src' ? 'data-src' : name); };
  P.load = function () {};
  P.play = async function () { of(this).since ||= performance.now(); setTimeout(() => this.dispatchEvent(new Event('playing'))); };
  P.pause = function () { const s = of(this); s.at = time(this); s.since = 0; };
};
/** Tune in to a made-up moment. @param {import('playwright-core').Page} page @param {{ pods: any[], moment: any }} what */
const tuneTo = (page, what) => page.route('**/api/livetv/tune', async (route) => {
  const answer = await (await route.fetch()).json();
  const length = 1300 + what.pods.reduce((sum, p) => sum + p.seconds, 0);
  const passed = what.moment.at + what.pods.filter((p) => p.at < what.moment.at).reduce((sum, p) => sum + p.seconds, 0) + what.moment.into;
  const start = answer.time - passed * 1000;
  await route.fulfill({ json: { ...answer, id: `jarvis-tv-${'0'.repeat(24)}`, src: '/nothing.m3u8', start: what.moment.at, ...what, now: { ...answer.now, start, end: start + length * 1000 } } });
});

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
    assert.equal(await page.locator('.live-snow').count(), 1, 'snow until there is a picture');
    assert.equal(await page.locator('.live-screen video:not([poster])').count(), 0, 'without a poster an Android TV draws its own play button');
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
    // Eight seconds before the end of the ads that follow an episode.
    await page.route('**/api/livetv/tune', async (route) => {
      tunes += 1;
      const answer = await (await route.fetch()).json();
      const pods = [{ at: 1300, seconds: 90, ads: [{ id: 'a'.repeat(12), seconds: 90 }] }];
      await route.fulfill({ json: tunes > 1 ? answer : { ...answer, id: '', src: '', pods, moment: { at: 1300, pod: 0, into: 82 } } });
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
    await page.unrouteAll({ behavior: 'wait' }); // a mocked answer may still be on its way
    await context.close();
  }
});

it('the banner: opened by the remote, never by the stream, with the ads on the line', async () => {
  const { context, page } = await newPage(browser, { width: 1280, height: 720 });
  try {
    await markGuideSeen(context, preview.url);
    await page.addInitScript(fakeVideo);
    const two = (/** @type {number} */ at) => ({ at, seconds: 30, ads: ['a', 'b'].map((c) => ({ id: c.repeat(12), seconds: 15 })) });
    await tuneTo(page, { pods: [two(400), two(900)], moment: { at: 600, pod: -1, into: 0 } });
    await openHome(page, preview.url);
    await page.locator('.nav-links').getByRole('button', { name: 'Live TV' }).click();
    await page.getByRole('button', { name: 'Watch' }).click();
    const screen = page.locator('.live-screen');
    await page.locator('.live-screen > video.shown').waitFor();
    const quiet = () => screen.evaluate((e) => e.classList.contains('quiet'));
    assert.ok(await quiet(), 'closed at first');
    await page.locator('.live-screen > video').evaluate((v) => { v.dispatchEvent(new Event('waiting')); v.dispatchEvent(new Event('playing')); });
    assert.ok(await quiet(), 'a stall does not open it');

    await page.keyboard.press('ArrowDown');
    assert.ok(!await quiet());
    assert.equal(await page.locator('.live-track i').count(), 2);
    assert.equal(await page.locator('.live-track i.past').count(), 1);
    assert.equal(await page.locator('.live-coming li').count(), 4);
    assert.match(await page.locator('.live-key').innerText(), /Next ads in (5:00|4:5\d)/);
    const greyed = await page.locator('.live-keys [aria-disabled="true"]').allInnerTexts();
    assert.deepEqual(greyed.filter((t) => t !== 'Rewind'), ['Forward', 'Go to live'], 'nothing is ahead of live');
    assert.ok(await horizontalOverflow(page) <= 0);
    await saveShot(page, 'livetv-banner.png');

    const position = () => page.locator('.live-screen > video').evaluate((v) => /** @type {HTMLVideoElement} */ (v).currentTime);
    await page.keyboard.press('Enter');
    await screen.getByRole('button', { name: 'Play' }).waitFor();
    const at = await position();
    await page.waitForTimeout(1200);
    assert.equal(await position(), at, 'paused');
    await page.keyboard.press('Enter');
    await screen.getByRole('button', { name: 'Pause' }).waitFor();
    await screen.getByRole('button', { name: 'Rewind' }).click();
    assert.ok(await position() < 0.6, 'back to where this screen began, not further');

    const skipped = page.waitForRequest((r) => r.url().endsWith('/api/livetv/skip'));
    await screen.getByRole('button', { name: 'Skip this episode' }).click();
    await page.locator('.live-snow').waitFor();
    await skipped;
  } finally {
    await page.unrouteAll({ behavior: 'wait' }); // a mocked answer may still be on its way
    await context.close();
  }
});

it('the owner chooses what the channel shows, and what is under a switch that is off is greyed out', async () => {
  const { context, page } = await newPage(browser, { width: 360, height: 740 });
  try {
    await markGuideSeen(context, owner.url);
    await openHome(page, owner.url);
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await page.locator('.notif-panel').getByRole('button', { name: /^Live TV/ }).click();
    const row = (/** @type {RegExp} */ name) => page.locator('#livetv-settings').getByRole('switch', { name });
    await row(/^Show movies too/).waitFor();
    assert.equal(await row(/^All movies/).getAttribute('aria-disabled'), 'true');
    assert.equal(await page.getByRole('button', { name: 'More movies a day' }).getAttribute('aria-disabled'), 'true');
    const saved = () => page.waitForResponse((r) => r.url().endsWith('/api/livetv/settings') && r.request().method() === 'PUT' && r.ok());
    let wait = saved();
    await row(/^Show movies too/).click();
    await wait;
    assert.equal(await row(/^All movies/).getAttribute('aria-disabled'), null);
    wait = saved();
    await page.getByRole('button', { name: 'More movies a day' }).click();
    await wait;
    wait = saved();
    await row(/^Paper Satellites|^Harbour Lights/).first().click();
    const { settings } = await (await wait).json();
    assert.equal(settings.moviesPerDay, 3);
    assert.equal(settings.movies, true);
    assert.equal(settings.off.length, 1);
    assert.ok(await horizontalOverflow(page) <= 0);
    await saveShot(page, 'livetv-settings.png');
  } finally {
    await context.close();
  }
});
