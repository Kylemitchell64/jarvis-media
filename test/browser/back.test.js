'use strict';

// Sequences that once went wrong: Back after a search, a delete under way, an
// answer that arrives for a title no longer open, a request that fails, and a
// button that disables itself under the TV remote.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

const PORT = 8137;
const CARD = '.row-scroll .card[role="button"]:not(.card-plex)';

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: PORT }); });
after(async () => { await browser.close(); await preview.close(); });

/** @param {(page: import('playwright-core').Page) => Promise<void>} run @param {string} [query] */
async function onPage(run, query = '') {
  const { context, page } = await newPage(browser, { width: 1280, height: 800 });
  try {
    await markGuideSeen(context, preview.url);
    await openHome(page, preview.url + query);
    await run(page);
  } finally {
    await context.close();
  }
}
const tab = (/** @type {import('playwright-core').Page} */ page) => page.textContent('.nav-link.active');
const json = (/** @type {unknown} */ body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

describe('Back', () => {
  it('closes the search and stays on the site', () => onPage(async (page) => {
    await page.click('.search-toggle');
    await page.fill('.search-box input', 'harbour');
    await page.waitForSelector('.search-grid .card');
    await page.goBack();
    await page.waitForSelector('.search-grid', { state: 'detached' });
    assert.equal(await page.inputValue('.search-box input'), '');
    assert.equal(new URL(page.url()).origin, new URL(preview.url).origin);
  }));

  it('returns home once after search and a tab, in any order', () => onPage(async (page) => {
    await page.click('.search-toggle');
    await page.fill('.search-box input', 'harbour');
    await page.click('.nav-link:has-text("Library")');
    assert.equal(await tab(page), 'Library');
    await page.click('.search-toggle');
    await page.click('.nav-link:has-text("My List")');
    assert.equal(await tab(page), 'My List');
    await page.waitForTimeout(200); // the search's entry is dropped in the background
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.nav-link.active')?.textContent === 'Home');
  }));

  it('Escape in the Library filter only clears it', () => onPage(async (page) => {
    await page.click('.nav-link:has-text("Library")');
    await page.fill('.lib-filter', 'har');
    await page.press('.lib-filter', 'Escape');
    assert.equal(await page.inputValue('.lib-filter'), '');
    await page.waitForTimeout(200);
    assert.equal(await tab(page), 'Library');
  }));

  it('while a delete is under way keeps the dialog and the count', () => onPage(async (page) => {
    /** @type {() => void} */
    let answer = () => undefined;
    const held = new Promise((resolve) => { answer = () => resolve(undefined); });
    // Answered here: nothing is deleted, not even made-up titles.
    await page.route('**/api/plex/delete', async (route) => { await held; await route.fulfill(json({ error: 'Wrong PIN. 4 tries left.' }, 403)); });
    await page.click('.nav-link:has-text("Library")');
    await page.click('.lib-grid [role="button"], .lib-card');
    await page.click('[data-layer] button:has-text("Delete")');
    await page.fill('[data-layer] input[type="password"], [data-layer] .pin-input', '0000');
    await page.keyboard.press('Enter');
    await page.goBack();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('text=Wrong PIN').count(), 0);
    answer();
    await page.waitForSelector('text=Wrong PIN');
    await page.goBack(); // the dialog
    await page.waitForSelector('text=Wrong PIN', { state: 'detached' });
    assert.equal(await page.locator('[data-layer]').count(), 1, 'the title is still open');
    await page.goBack(); // the title
    await page.waitForSelector('[data-layer]', { state: 'detached' });
    assert.equal(await tab(page), 'Library');
    await page.goBack(); // the tab: with the count one short, this left the site
    await page.waitForFunction(() => document.querySelector('.nav-link.active')?.textContent === 'Home');
  }));
});

describe('Back after a delete', () => {
  it('works while the library is still being read again', () => onPage(async (page) => {
    await page.route('**/api/plex/delete', (route) => route.fulfill(json({ success: true, title: 'x', freedBytes: 1 })));
    await page.click('.nav-link:has-text("Library")');
    await page.click('.lib-card');
    await page.click('[data-layer] button:has-text("Delete")');
    await page.route('**/api/plex/library*', () => undefined); // never answers
    await page.fill('[data-layer] input[type="password"], [data-layer] .pin-input', '0000');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-layer]', { state: 'detached' });
    await page.waitForTimeout(200);
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.nav-link.active')?.textContent === 'Home');
  }));
});

describe('answers', () => {
  it('a download search answered late does not land on the next title', () => onPage(async (page) => {
    /** @type {() => void} */
    let answer = () => undefined;
    const held = new Promise((resolve) => { answer = () => resolve(undefined); });
    await page.route('**/api/library/search', async (route) => { await held; await route.fulfill(json({ id: 7 })); });
    await page.route('**/api/library/search/7/**', (route) => route.fulfill(json(/status/.test(route.request().url()) ? [{ status: 'Stopped' }]
      : { results: [{ fileUrl: 'magnet:?xt=urn:btih:x', fileName: 'First.Title.1080p', nbSeeders: 5, quality: { sizeGB: 2, label: '1080p', score: 5 } }] })));
    await page.locator(CARD).nth(0).click();
    await page.click('button:has-text("Find Downloads")');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.detail-modal', { state: 'detached' });
    await page.locator(CARD).nth(1).click();
    await page.waitForSelector('.detail-modal');
    answer();
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('.quality-section').count(), 0);
  }));

  it('a list that could not be loaded does not claim to be empty', () => onPage(async (page) => {
    await page.route('**/api/watchlist', (route) => route.fulfill(json({ error: 'no' }, 503)));
    await page.click('.nav-link:has-text("My List")');
    await page.waitForSelector("text=My List didn't load");
  }));
});

it('the remote goes on from a button that disabled itself', () => onPage(async (page) => {
  await page.route('**/api/discover/**', () => undefined); // never answers, so Shuffle stays off
  await page.route('**/api/top-rated/**', () => undefined);
  const shuffle = page.locator('button:has-text("Shuffle")').first();
  await shuffle.focus();
  const top = () => page.evaluate(() => (document.activeElement?.getBoundingClientRect().top || 0) + window.scrollY);
  const button = await top();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.disabled && /Shuffl/.test(b.textContent || '')));
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(600);
  assert.ok(await top() > button, 'the next thing below the button, not the top of the page');
}, '?tv=1'));

describe('the remote keeps its place', () => {
  const GB = 1024 ** 3;
  const here = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => {
    const el = /** @type {HTMLElement | null} */ (document.activeElement);
    return el?.dataset.id || el?.getAttribute('aria-label') || el?.textContent?.trim() || '';
  });
  const settled = (/** @type {import('playwright-core').Page} */ page) => page.waitForTimeout(250);

  it('in Settings: on what was pressed, through the pop-up, and when it is redrawn', () => onPage(async (page) => {
    const drive = (/** @type {any} */ d) => ({ how: 'direct', problem: '', busy: false, freeBytes: 50 * GB, totalBytes: 100 * GB, keepBytes: GB, promisedBytes: 0, full: false, test: null, testing: '', ...d });
    /** @type {any} */
    const data = { backupDrive: '', auto: false, freeUp: false, canFreeUp: true, left: 0, leftBytes: 0, waiting: false, copying: '', drives: [drive({ id: 'this', name: 'Den (internal)' }), drive({ id: 'drive', name: 'Den (external)' })] };
    await page.route(/\/api\/storage(\/|$)/, async (r) => {
      if (r.request().method() === 'POST') {
        const body = r.request().postDataJSON();
        if (body.to) data.backupDrive = body.to;
        else if (body.id) data.drives[1].testing = 'writing';
        else Object.assign(data, body);
        await new Promise((resolve) => { setTimeout(resolve, 150); }); // long enough to be off meanwhile
      }
      await r.fulfill(json(data));
    });
    await page.locator('[aria-label="Settings"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.nav-row');
    await settled(page);
    assert.match(await here(page), /^Storage/, 'the first page');
    if (process.env.STORAGE_SHOT) await page.screenshot({ path: `${process.env.STORAGE_SHOT}5.png` });
    await page.keyboard.press('Enter');
    await page.locator('[data-id="pick"]').waitFor();
    await settled(page);
    assert.equal(await here(page), 'pick');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.st-pop');
    await settled(page);
    assert.equal(await here(page), 'this', 'the first drive');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[aria-label="Change backup drive"]');
    await settled(page);
    assert.equal(await here(page), 'pick');
    for (const id of ['auto', 'free', 'test-drive']) {
      await page.locator(`[data-id="${id}"]`).focus();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(60);
      assert.equal(await here(page), id, 'while it is saved');
      await page.waitForTimeout(400);
      assert.equal(await here(page), id, 'after that');
    }
    assert.deepEqual([data.auto, data.freeUp], [true, true]);
    await page.waitForTimeout(2300); // it asks again during a test
    assert.equal(await here(page), 'test-drive');
    // The TV's browser puts it on the logo, under the sheet.
    await page.evaluate(() => /** @type {HTMLElement} */ (document.querySelector('.logo')).focus());
    await settled(page);
    assert.equal(await here(page), 'test-drive');
    // Any other button that is off while it works.
    const save = page.locator('[data-layer] button:text-is("Save")');
    await page.route('**/api/settings', async (r) => {
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      await r.fulfill(json({ lowDiskGB: 10, seedRemoveMinutes: 30, saved: true }));
    });
    await save.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-layer]'))), true, 'beside it meanwhile');
    await page.waitForTimeout(700);
    assert.equal(await here(page), 'Save');
    await page.locator('[data-id="auto"]').focus();
    if (process.env.STORAGE_SHOT) { await settled(page); await page.screenshot({ path: `${process.env.STORAGE_SHOT}6.png` }); }
    // Back: to the list of pages, on the one it came from, and then out.
    await page.keyboard.press('Escape');
    await settled(page);
    assert.match(await here(page), /^Storage/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-layer]', { state: 'detached' });
    await settled(page);
    assert.equal(await here(page), 'Settings');
  }, '?tv=1'));

  it('restarts on the second press, and says who that would stop', () => onPage(async (page) => {
    /** @type {any[]} */
    const asked = [];
    await page.route('**/api/restart', async (r) => {
      if (r.request().method() === 'POST') asked.push(r.request().postDataJSON());
      await r.fulfill(json({ name: 'Den', jarvis: true, computer: true, watching: true, needsSignIn: false }));
    });
    await page.locator('[aria-label="Settings"]').focus();
    await page.keyboard.press('Enter');
    const row = page.locator('.setting-row:has-text("Restart Den (whole computer)")');
    await row.waitFor();
    await page.getByText('Restart Jarvis on Den').waitFor();
    await settled(page);
    await row.locator('button').focus();
    await page.keyboard.press('Enter');
    await row.getByText('Somebody is watching now').waitFor();
    assert.deepEqual([asked, await here(page)], [[], 'Restart Den?']);
    await page.keyboard.press('Enter');
    await page.getByText('Restarting. This page comes back by itself.').waitFor();
    assert.deepEqual(asked, [{ what: 'computer' }]);
    // Down and up again: the page starts over.
    await page.route('**/api/health', (r) => r.fulfill(json({}, 502)));
    await page.waitForTimeout(1500);
    const again = page.waitForEvent('load');
    await page.unroute('**/api/health');
    await again;
  }, '?tv=1'));

  it('Settings has the theme on a page of its own, and Back returns to its row', () => onPage(async (page) => {
    assert.equal(await page.locator('[aria-label="Appearance"]').count(), 0, 'no button of its own in the bar');
    await page.locator('[aria-label="Settings"]').focus();
    await page.keyboard.press('Enter');
    const row = page.locator('.nav-row:has-text("Theme")');
    await row.waitFor();
    if (process.env.THEME_SHOT) await page.screenshot({ path: `${process.env.THEME_SHOT}1.png` });
    await settled(page);
    await row.focus();
    await page.keyboard.press('Enter');
    await page.getByText('Saved on this device').waitFor();
    await settled(page);
    assert.match(await here(page), /Cinema/, 'on the theme in use');
    await page.locator('.theme-option:has-text("Slate")').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.theme-option.active:has-text("Slate")');
    assert.match(await here(page), /Slate/);
    assert.match(String(await page.evaluate(() => localStorage.getItem('jarvis.appearance'))), /"theme":"slate"/);
    if (process.env.THEME_SHOT) await page.screenshot({ path: `${process.env.THEME_SHOT}2.png` });
    await page.keyboard.press('Escape');
    await row.waitFor();
    await settled(page);
    assert.match(await here(page), /^Theme/);
  }, '?tv=1'));

  it('Settings says that updates are done by hand where there is no updater', () => onPage(async (page) => {
    await page.route((url) => url.pathname === '/api/update', (r) => r.fulfill(json({ state: 'unsupported', reason: 'no-updater', titles: [], canStart: false })));
    await page.locator('[aria-label="Settings"]').click();
    await page.waitForSelector('.panel-sub:has-text("done by hand")');
    assert.equal(await page.locator('button:text-is("Update now")').count(), 0);
  }));

  it('Settings is the theme and their own holidays for somebody who is not the owner', () => onPage(async (page) => {
    /** @type {string[]} */
    const asked = [];
    page.on('request', (r) => { if (/\/api\/(settings|restart|computers|update)$/.test(r.url())) asked.push(r.url()); });
    await page.route((url) => url.pathname === '/api/me', async (r) => {
      const me = await (await r.fetch()).json();
      Object.assign(me, { role: 'member', can: { ...me.can, manage: false } });
      await r.fulfill(json(me));
    });
    const known = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/me');
    await page.reload();
    await known;
    await settled(page);
    asked.length = 0;
    await page.locator('[aria-label="Settings"]').click();
    await page.waitForSelector('.theme-option.active');
    assert.equal(await page.locator('#settings-title').innerText(), 'Theme');
    assert.deepEqual([await page.locator('.nav-row:visible > span:first-child').evaluateAll((rows) => rows.map((r) => r.firstChild?.textContent)), await page.locator('.setting-row:visible').count(), asked], [['Holidays'], 0, []]);
    if (process.env.THEME_SHOT) await page.screenshot({ path: `${process.env.THEME_SHOT}3.png` });
    await page.click('button:text-is("Done")');
    await page.waitForSelector('[data-layer]', { state: 'detached' });
  }));

  it('beside a button that is gone', () => onPage(async (page) => {
    await page.locator('[aria-label="Settings"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.nav-row');
    await settled(page);
    await page.evaluate(() => {
      const box = document.createElement('div');
      box.innerHTML = '<button>One</button><br><button>Two</button><br><button>Three</button>';
      document.querySelector('[data-layer] .notif-list')?.prepend(box);
    });
    await page.locator('button:text-is("Three")').focus();
    await page.keyboard.press('Shift');
    await page.evaluate(() => document.activeElement?.remove());
    await settled(page);
    assert.equal(await here(page), 'Two');
  }, '?tv=1'));
});
