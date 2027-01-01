'use strict';

// Answers that arrive late or out of order, in the Library, the import folder,
// the download search and Settings. The API is played by the test.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { collectErrors, launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

const DESKTOP = { width: 1280, height: 800 };
const GB = 1024 ** 3;

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8138 }); });
after(async () => { await browser.close(); await preview.close(); });

/** @param {(page: import('playwright-core').Page) => Promise<void>} run */
async function onHome(run) {
  const { context, page } = await newPage(browser, DESKTOP);
  try {
    await markGuideSeen(context, preview.url);
    // Nine pages in one minute, about ninety posters each: more than one person's allowance.
    await page.route(/\/(img\/|api\/plex\/thumb)/, (r) => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"/>' }));
    const errors = collectErrors(page);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
/** Answers a path from the test. @param {import('playwright-core').Page} page @param {string} pathname @param {(url: URL) => any} answer */
const play = (page, pathname, answer) => page.route((url) => url.pathname === pathname, async (r) => {
  const body = await answer(new URL(r.request().url()));
  await r.fulfill({ json: body });
});
const openLibrary = (/** @type {import('playwright-core').Page} */ page) => page.click('.nav-link:has-text("Library")');
/** A promise and the function that keeps it. */
function gate() {
  /** @type {(value?: unknown) => void} */
  let open = () => undefined;
  const opened = new Promise((resolve) => { open = resolve; });
  return { open, opened };
}

describe('late and missing answers', () => {
  it('does not offer other titles when nothing matches', () => onHome(async (page) => {
    await play(page, '/api/library/search', () => ({ id: 1 }));
    await play(page, '/api/library/search/1/status', () => [{ status: 'Stopped' }]);
    await play(page, '/api/library/search/1/processed', () => ({ results: [] }));
    await play(page, '/api/library/search/1/results', () => ({ results: [{ fileName: 'Another Show S01', fileSize: GB, nbSeeders: 9, fileUrl: 'magnet:?xt=urn:btih:a' }] }));
    await openHome(page, preview.url);
    await page.locator('.row-scroll .card[role="button"]').nth(5).click();
    await page.click('.detail-modal button:has-text("Find Downloads")');
    await page.waitForSelector('text=No downloads found for this title.');
    assert.equal(await page.locator('text=Another Show S01').count(), 0);
  }));

  it('keeps the movies found for one import file away from another', () => onHome(async (page) => {
    const slow = gate();
    await play(page, '/api/import', () => ({ folder: 'C:\\Import', files: [{ name: 'Alpha.mkv', size: GB }, { name: 'Beta.mkv', size: GB }] }));
    await play(page, '/api/search', async (url) => {
      const q = String(url.searchParams.get('q'));
      if (q === 'Alpha') await slow.opened;
      return { results: [{ id: q === 'Alpha' ? 1 : 2, media_type: 'movie', title: `Movie for ${q}`, release_date: '2001-01-01' }] };
    });
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.locator('.import-box button:has-text("Which movie?")').first().click();
    await page.locator('.import-box button:has-text("Which movie?")').first().click(); // Alpha is open, so this is Beta
    await page.waitForSelector('text=Movie for Beta');
    const late = page.waitForResponse((r) => r.url().includes('q=Alpha'));
    slow.open();
    await late;
    await page.waitForTimeout(100);
    assert.equal(await page.locator('text=Movie for Alpha').count(), 0);
    assert.equal(await page.locator('text=Movie for Beta').count(), 1);
  }));

  it('does not bring back a title from an older answer, and frees the next delete at once', () => onHome(async (page) => {
    const movie = (/** @type {string} */ key) => ({ key, title: `Film ${key}`, year: 2000, sizeBytes: GB, files: 1, addedAt: 1 });
    let movies = [movie('1'), movie('2')];
    const old = gate();
    const slowDisk = gate();
    let deletes = 0;
    await play(page, '/api/import', () => ({ folder: '', files: [] })); // the preview has no import folder
    await page.route(/\/api\/storage\//, (r) => r.fulfill({ json: { where: '' } })); // nor these films in Plex
    await play(page, '/api/plex/scan', () => ({ success: true }));
    await play(page, '/api/plex/library', async (url) => {
      const now = { movies: [...movies], shows: [], canDelete: true };
      if (url.searchParams.has('fresh')) await old.opened;
      return now;
    });
    await play(page, '/api/plex/delete', () => {
      deletes += 1;
      movies = movies.slice(1);
      return { success: true, title: `Film ${deletes}`, freedBytes: GB };
    });
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.waitForSelector('text=Film 1');
    await page.click('button:has-text("Refresh")'); // its answer is late, and lists both
    const remove = async (/** @type {string} */ title) => {
      await page.locator(`[role="button"]:has-text("${title}")`).first().click();
      await page.locator('[role="dialog"] button:has-text("Delete")').first().click();
      await page.fill('.confirm-box input', '1234');
    };
    await remove('Film 1');
    await page.route((url) => url.pathname === '/api/disk', async (r) => { await slowDisk.opened; await r.continue(); });
    await page.click('.confirm-box button[type="submit"]');
    await page.waitForSelector('.confirm-box', { state: 'detached' });
    await page.waitForFunction(() => !document.body.innerText.includes('Film 1 '));
    const late = page.waitForResponse((r) => r.url().includes('fresh=1'));
    old.open();
    await late;
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[role="button"]:has-text("Film 1")').count(), 0, 'the deleted film came back');
    await remove('Film 2');
    assert.equal(await page.locator('.confirm-box button[type="submit"]').textContent().then((x) => x?.trim()), 'Delete');
    slowDisk.open();
  }));

  it('lets the import search go on after its title was edited', () => onHome(async (page) => {
    const slow = gate();
    await play(page, '/api/import', () => ({ folder: 'C:\\Import', files: [{ name: 'Alpha.mkv', size: GB }] }));
    await play(page, '/api/search', async () => { await slow.opened; return { results: [] }; });
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.click('.import-box button:has-text("Which movie?")');
    await page.fill('.import-box input', 'Alph');
    slow.open();
    await page.waitForSelector('.import-box button:has-text("Search"):not([disabled])');
  }));

  it('says nothing about a search whose text was changed since', () => onHome(async (page) => {
    const first = gate();
    await play(page, '/api/search', async (url) => {
      await (url.searchParams.get('q') === 'dun' ? first.opened : new Promise(() => undefined)); // "dune" gets no answer
      return { results: [] };
    });
    await openHome(page, preview.url);
    await page.click('button.search-toggle');
    const box = page.locator('input[aria-label="Search titles, people and genres"]');
    const asked = page.waitForRequest((r) => r.url().includes('q=dun'));
    await box.fill('dun');
    await asked;
    await box.fill('dune');
    const late = page.waitForResponse((r) => r.url().includes('q=dun'));
    first.open();
    await late;
    await page.waitForTimeout(50);
    assert.equal(await page.locator('.empty:has-text("Searching")').count(), 1);
  }));

  it('keeps the Library on the page when an older refresh fails', () => onHome(async (page) => {
    const old = gate();
    await play(page, '/api/import', () => ({ folder: '', files: [] }));
    await play(page, '/api/plex/scan', () => ({ success: true }));
    await page.route((url) => url.pathname === '/api/plex/library', async (r) => {
      if (!r.request().url().includes('fresh')) {
        await r.fulfill({ json: { movies: [{ key: '1', title: 'Film 1', year: 2000, sizeBytes: GB, files: 1, addedAt: 1 }], shows: [], canDelete: true } });
        return;
      }
      await old.opened;
      await r.fulfill({ body: 'not json' });
    });
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.waitForSelector('text=Film 1');
    const asked = page.waitForRequest((r) => r.url().includes('fresh=1'));
    await page.click('button:has-text("Refresh")');
    await asked;
    await page.click('.nav-link:has-text("Home")');
    const newer = page.waitForResponse((r) => r.url().endsWith('/api/plex/library'));
    await openLibrary(page);
    await newer;
    const late = page.waitForResponse((r) => r.url().includes('fresh=1'));
    old.open();
    await late;
    await page.waitForTimeout(50);
    assert.equal(await page.locator('[role="button"]:has-text("Film 1")').count(), 1);
  }));

  it('asks again who is there when the first answer failed', () => onHome(async (page) => {
    let asked = 0;
    await page.route((url) => url.pathname === '/api/me', async (r) => {
      asked += 1;
      if (asked === 1) await r.abort();
      else await r.continue();
    });
    page.removeAllListeners('console'); // the aborted request is reported there
    await openHome(page, preview.url);
    await page.waitForFunction(() => document.querySelector('.hero-title, .state'));
    for (let i = 0; i < 100 && asked < 2; i++) await page.waitForTimeout(100);
    assert.ok(asked >= 2);
  }));

  it('reaches a summary with the arrows, and scrolls the log before leaving it', () => onHome(async (page) => {
    await openHome(page, preview.url);
    const at = await page.evaluate(() => {
      const box = document.createElement('div');
      box.dataset.layer = '99';
      box.style.cssText = 'position:fixed;inset:0;z-index:999';
      box.innerHTML = '<button id="t1">a</button><details><summary id="t2">b</summary></details><pre id="t3" class="log-view" tabindex="0"></pre><button id="t4">c</button>';
      document.body.append(box);
      const log = /** @type {HTMLElement} */ (document.getElementById('t3'));
      log.textContent = 'line\n'.repeat(40);
      document.getElementById('t1')?.focus();
      const seen = [];
      for (let i = 0; i < 8; i++) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        seen.push(document.activeElement?.id);
      }
      return { seen, end: log.scrollTop + log.clientHeight >= log.scrollHeight - 1 };
    });
    assert.deepEqual([...new Set(at.seen)], ['t2', 't3', 't4']);
    assert.equal(at.end, true);
  }));

  it('does not save an empty number as 0', () => onHome(async (page) => {
    let saves = 0;
    await page.route((url) => url.pathname === '/api/settings', async (r) => {
      if (r.request().method() === 'PUT') saves += 1;
      await r.continue();
    });
    await openHome(page, preview.url);
    await page.click('button[aria-label="Settings"]');
    await page.click('.nav-row:has-text("Downloads")');
    const minutes = page.locator('input[aria-label="Minutes"]');
    await minutes.fill('');
    await page.click('button:text-is("Save")');
    await page.waitForSelector('text=Fill in both numbers.');
    assert.equal(saves, 0);
  }));

  it('Storage: where a show is, which drives can take it, and backing it up', () => onHome(async (page) => {
    const drive = (/** @type {any} */ d) => ({ how: 'direct', problem: '', on: false, here: 0, hereBytes: 0, freeBytes: 50 * GB, needBytes: 4 * GB, keepBytes: 5 * GB, copying: '', waiting: false, left: 3, ...d });
    const data = {
      title: 'Show 7', kind: 'tv', where: 'Desk', backupDrive: '', total: 3, watched: 3,
      drives: [drive({ id: 'this', name: 'Den (internal)', problem: 'room', freeBytes: 6 * GB }), drive({ id: 'drive', name: 'Den (external)' }), drive({ id: 'desk', name: 'Desk', how: 'network', problem: 'here', here: 3, hereBytes: 4 * GB, totalBytes: 500 * GB })],
    };
    /** @type {any} */
    let sent = null;
    await play(page, '/api/import', () => ({ files: [] }));
    await play(page, '/api/plex/library', () => ({ movies: [], shows: [{ key: '7', title: 'Show 7', year: 2000, size: GB, episodeCount: 3, seasons: [], addedAt: 1 }], canDelete: true }));
    await page.route((url) => url.pathname === '/api/storage/backup-drive', async (r) => {
      data.backupDrive = r.request().postDataJSON().to;
      await r.fulfill({ json: { success: true } });
    });
    await page.route((url) => url.pathname === '/api/storage/7', async (r) => {
      if (r.request().method() === 'POST') {
        sent = r.request().postDataJSON();
        Object.assign(data, { all: sent.on });
        Object.assign(data.drives[1], { on: sent.on, here: 1, left: 0 });
      }
      await r.fulfill({ json: data });
    });
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.click('.seg-btn:has-text("TV Shows")');
    await page.locator('[role="button"]:has-text("Show 7")').first().click();
    await page.click('button:text-is("Storage: Desk")');
    const act = page.locator('.st-act');
    const pop = page.locator('[role="dialog"][aria-label="Choose backup drive"]');
    const shot = async (/** @type {string} */ n) => { if (process.env.STORAGE_SHOT) await page.screenshot({ path: `${process.env.STORAGE_SHOT}${n}.png` }); };
    await act.waitFor();
    assert.equal(await act.innerText(), 'Choose backup drive');
    assert.match(await page.locator('.st-row').innerText(), /Desk\s+3 of 3 episodes · 4\.0 GB \/ 500 GB/);
    assert.equal(await page.locator('.st-drive').count(), 0, 'the drives to choose from are only in the pop-up');
    await act.click();
    await pop.waitFor();
    const full = pop.locator('.st-drive:has-text("Den (internal)")');
    assert.equal(await full.isDisabled(), true);
    assert.match(await full.innerText(), /would leave 2\.0 GB/);
    await page.waitForFunction(() => getComputedStyle(/** @type {Element} */ (document.querySelector('.st-full .st-name'))).textDecorationLine === 'line-through');
    // Desk has it already, so nothing is left over the network.
    assert.deepEqual([await pop.locator('.st-sub').allInnerTexts(), await pop.locator('.st-drive').count()], [['Connected to this computer'], 2]);
    await shot('1');
    // Back closes the pop-up only.
    await page.keyboard.press('Escape');
    await pop.waitFor({ state: 'detached' });
    assert.equal(await act.isVisible(), true);
    await act.click();
    await pop.locator('.st-drive:has-text("Den (external)")').click();
    await page.waitForSelector('.st-act:text-is("Back up to Den (external)")');
    assert.deepEqual([data.backupDrive, sent, await pop.count()], ['drive', null, 0], 'choosing copies nothing yet');
    await shot('2');
    await act.click();
    await page.waitForSelector('.st-act:text-is("Backing up to Den (external)")');
    assert.deepEqual(sent, { to: 'drive', on: true });
    await page.waitForSelector('text=1 of 3 episodes are there.');
    await page.click('.st-link:text-is("Stop")');
    await page.waitForSelector('.st-act:text-is("Back up to Den (external)")');
    // The backup drive, in every state it can be in when the panel is opened.
    const reopen = async (/** @type {any} */ state, all = false) => {
      await page.click('[aria-label="Storage"] button:text-is("Done")');
      Object.assign(data, { all });
      Object.assign(data.drives[1], { on: false, problem: '', here: 0, left: 0, busy: false, full: false, onlyCopy: false, ...state });
      await page.click('button:text-is("Storage: Desk")');
      await page.waitForSelector('.st-act');
      return [await act.innerText(), await act.isDisabled(), String(await page.locator('.st-note').allInnerTexts())];
    };
    const name = 'Den (external)';
    const [text, off, notes] = await reopen({ problem: 'room', full: true, freeBytes: 3 * GB, promisedBytes: 2 * GB });
    assert.deepEqual([text, off], [`Back up to ${name}`, true]);
    assert.match(String(notes), /is full\. 3\.0 GB is free, this needs 4\.0 GB, and 5\.0 GB stays free\. 2\.0 GB is promised/);
    await shot('3');
    assert.match(String((await reopen({ problem: 'room', freeBytes: 8 * GB, promisedBytes: 0 }))[2]), /Not enough space for this/);
    assert.deepEqual(await reopen({ problem: 'off', freeBytes: null }), [`Back up to ${name}`, true, `${name} is not connected. Plug it in, or change the backup drive.`]);
    assert.deepEqual(await reopen({ problem: 'here', here: 3, freeBytes: 50 * GB }), [`Backed up to ${name}`, true, '']);
    assert.match(String((await reopen({ problem: 'here', here: 3, onlyCopy: true }))[2]), /the only copy/);
    assert.match(String((await reopen({ on: true, here: 1, full: true, problem: 'room' }, true))[2]), /The drive is full\. It goes on when there is room/);
    const some = await reopen({ here: 1, left: 1 });
    assert.deepEqual([some[1], /by itself/.test(String(some[2]))], [false, true], 'the rest can be asked for too');
    await page.click('[aria-label="Storage"] button:text-is("Done")');
    await page.waitForSelector('button:text-is("Storage: Desk")');
  }));

  it('Settings: the drives with their health, a test, the backup drive, and backing up after watching', () => onHome(async (page) => {
    const drive = (/** @type {any} */ d) => ({ how: 'direct', problem: '', busy: false, freeBytes: 50 * GB, totalBytes: 100 * GB, keepBytes: 5 * GB, promisedBytes: 0, full: false, test: null, testing: '', ...d });
    /** @type {any} */
    const data = {
      backupDrive: '', auto: false, freeUp: false, canFreeUp: true, left: 0, leftBytes: 0, waiting: false, copying: '',
      drives: [drive({ id: 'this', name: 'Den (internal)' }), drive({ id: 'drive', name: 'Den (external)' }), drive({ id: 'desk', name: 'Desk', how: 'network', totalBytes: null, failing: true })],
    };
    /** @type {any[]} */
    const sent = [];
    await page.route(/\/api\/drives$/, (r) => r.fulfill({ json: { ok: true, disks: [{ name: 'Disk', health: 'Healthy', status: '', tempC: 29, hoursOn: 1059, badSectors: 0 }, { name: 'Stick', external: true, health: 'Unknown', status: '' }] } }));
    await page.route(/\/api\/storage(\/|$)/, async (r) => {
      if (r.request().method() === 'POST') {
        const body = r.request().postDataJSON();
        sent.push(body);
        if (body.to) data.backupDrive = body.to;
        else if (body.id) data.drives[1].testing = 'writing';
        else Object.assign(data, body);
      }
      await r.fulfill({ json: data });
    });
    await openHome(page, preview.url);
    await page.click('[aria-label="Settings"]');
    await page.click('.nav-row:has-text("Storage")');
    const auto = page.locator('.toggle-row:has-text("after you\'ve finished watching")');
    await auto.waitFor();
    assert.equal(await auto.isDisabled(), true, 'there is no drive yet');
    assert.match(await page.locator('.st-card').first().innerText(), /50 GB free of 100 GB[^]*Healthy · 29°C · 1,059 hours on · 0 bad sectors/);
    assert.match(await page.locator('.st-card').nth(1).innerText(), /Reports no health itself/);
    assert.equal(await page.getByText('Stick').isVisible(), false, 'it is the external drive above');
    await page.click('[aria-label="Choose backup drive"]');
    // One that may fail soon can be chosen, but not without being told.
    assert.deepEqual(await page.locator('.st-pop .st-drive:has-text("May fail soon") .st-name').allInnerTexts(), ['Desk\nMay fail soon']);
    if (process.env.STORAGE_SHOT) await page.screenshot({ path: `${process.env.STORAGE_SHOT}5.png` });
    await page.click('.st-pop .st-drive:has-text("Desk")');
    const warned = page.locator('[role="alert"]:has-text("A drive in Desk reports that it may fail soon")');
    await warned.waitFor();
    if (process.env.STORAGE_SHOT) await page.screenshot({ path: `${process.env.STORAGE_SHOT}6.png` });
    await page.click('[aria-label="Change backup drive"]');
    await page.click('.st-pop .st-drive:has-text("Den (external)")');
    await page.waitForSelector('text=To Den (external), from when you turn this on.');
    const free = page.locator('.toggle-row:has-text("Free up the internal drive after automatic backups")');
    assert.equal(await free.getAttribute('aria-disabled'), 'true', 'nothing is backed up by itself yet');
    await auto.click();
    await page.waitForSelector('.toggle-row[aria-checked="true"]:has-text("after you\'ve finished watching")');
    assert.equal(await free.getAttribute('aria-disabled'), null);
    await page.click('[aria-label="Test Den (external)"]');
    await page.waitForSelector('text=Test: writing…');
    Object.assign(data.drives[1], { testing: '', test: { at: '2026-01-02T12:00:00Z', ok: true, writeMBs: 12.5, readMBs: 30 } });
    await page.waitForSelector('text=Test passed Jan 2 · writes 12.5 MB/s · reads 30 MB/s');
    assert.equal(await warned.count(), 0);
    assert.deepEqual(sent, [{ to: 'desk' }, { to: 'drive' }, { auto: true }, { id: 'drive' }]);
    if (process.env.STORAGE_SHOT) await page.screenshot({ path: `${process.env.STORAGE_SHOT}4.png` });
  }));

  it('adds up every connected drive, and leaves out a computer that is off', () => onHome(async (page) => {
    const den = { id: 'den', name: 'Den', online: true, freeGB: '400.0', totalGB: '500.0', low: false, downloads: true };
    let computers = [{ id: 'this', name: 'Hall', online: true, freeGB: '40.0', totalGB: '100.0', extraGB: '60.0', extraTotalGB: '200.0', low: false, downloads: true }, den];
    await play(page, '/api/disk', () => ({ freeGB: '40.0', usedGB: '60.0', totalGB: '100.0', percentUsed: '60', low: false, extraGB: '60.0', extraTotalGB: '200.0' }));
    await play(page, '/api/computers', () => ({ computers }));
    await play(page, '/api/computers/den/torrents', () => []);
    await play(page, '/api/import', () => ({ folder: '', files: [] }));
    await play(page, '/api/plex/scan', () => ({ success: true }));
    await openHome(page, preview.url);
    await openLibrary(page);
    const card = page.locator('.lib-storage');
    await card.getByText('500.0 GB free', { exact: true }).waitFor();
    assert.match(await card.innerText(), /of 800\.0 GB\s+Hall\s+40\.0 of 100\.0 GB free\s+Hall, extra drive\s+60\.0 of 200\.0 GB free\s+Den\s+400\.0 of 500\.0 GB free/);
    if (process.env.STORAGE_SHOT) { await page.setViewportSize({ width: 390, height: 844 }); await page.screenshot({ path: `${process.env.STORAGE_SHOT}7.png` }); }
    computers = [computers[0], { ...den, online: false }];
    await page.click('button:has-text("Refresh")');
    await card.getByText('100.0 GB free', { exact: true }).waitFor();
    assert.match(await card.innerText(), /of 300\.0 GB[^]*Den\s+off/);
    computers = [];
    await play(page, '/api/disk', () => ({ freeGB: '40.0', usedGB: '60.0', totalGB: '100.0', percentUsed: '60', low: false }));
    await page.click('button:has-text("Refresh")');
    await card.getByText('of 100.0 GB', { exact: true }).waitFor();
    assert.equal(await card.locator('.lib-storage-drive').count(), 0, 'one drive needs no list');
  }));
});

describe('the place filter', () => {
  const movie = (/** @type {string} */ key) => ({ key, title: `Film ${key}`, year: 2000, size: GB, addedAt: Number(key) });
  const library = async (/** @type {import('playwright-core').Page} */ page, /** @type {any} */ places) => {
    await play(page, '/api/import', () => ({ folder: '', files: [] }));
    await play(page, '/api/plex/library', () => ({ movies: [movie('1'), movie('2')], shows: [], canDelete: true }));
    await play(page, '/api/places', () => places);
    await openHome(page, `${preview.url}/?tv=1`);
    await openLibrary(page);
    await page.waitForSelector('text=Film 2');
  };

  it('narrows the Library to one computer or drive, and keeps the choice', () => onHome(async (page) => {
    await library(page, {
      choices: [{ value: 'this', label: 'Den', part: false, off: false }, { value: 'desk', label: 'Desk', part: false, off: true }],
      titles: { 1: { this: 1 }, 2: { desk: 1 } },
    });
    const filter = page.locator('select.lib-place');
    await filter.waitFor();
    assert.deepEqual(await filter.locator('option').allInnerTexts(), ['All', 'Den \u00b7 1', 'Desk (off) \u00b7 1']);
    await filter.selectOption('desk');
    assert.deepEqual(await page.locator('.lib-name').allInnerTexts(), ['Film 2']);
    await page.click('.nav-link:has-text("Home")');
    await openLibrary(page);
    assert.equal(await filter.inputValue(), 'desk');
  }));

  it('is not there when there is only one place', () => onHome(async (page) => {
    await library(page, { choices: [{ value: 'this', label: 'Den', part: false, off: false }], titles: {} });
    assert.equal(await page.locator('select.lib-place').count(), 0);
  }));
});

describe('one page for a downloaded title', () => {
  const film = (/** @type {Record<string, any>} */ more) => ({ key: '100', title: 'Harbour Lights', year: 1990, tmdbId: 1000, size: 2 * GB, resolution: '1080', addedAt: 1700000000, lastViewedAt: 0, thumb: '', ...more });
  const stub = async (/** @type {import('playwright-core').Page} */ page, /** @type {any} */ movie) => {
    await play(page, '/api/import', () => ({ folder: '', files: [] }));
    await play(page, '/api/plex/library', () => ({ movies: [movie], shows: [], canDelete: true }));
    await play(page, '/api/plex/info/100', () => ({ summary: 'From Plex itself.', video: 'HEVC', audio: 'AC3 6ch', subtitles: ['English'] }));
    await play(page, '/api/places', () => ({ choices: [{ value: 'drive', label: 'Den (external)', part: true, off: false }], titles: { 100: { drive: 1 } } }));
    await page.route(/\/api\/storage\//, (r) => r.fulfill({ json: { where: '' } }));
  };

  it('is the searched title page with the copy on disk, and Delete is not the first button', () => onHome(async (page) => {
    await stub(page, film({}));
    await openHome(page, `${preview.url}/?tv=1`);
    await openLibrary(page);
    await page.click('.lib-card');
    const sheet = page.locator('.detail-modal');
    await sheet.locator('text=On Den (external)').waitFor();
    await sheet.locator('.detail-cast').waitFor(); // TMDB's own
    for (const text of ['Video: HEVC', 'Audio: AC3 6ch', 'Subtitles: English', 'Delete movie', '+ My List']) assert.equal(await sheet.locator(`text=${text}`).count(), 1, text);
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('Play in Plex'));
  }));

  it('shows what Plex says about a title that is not matched', () => onHome(async (page) => {
    await stub(page, film({ tmdbId: null }));
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.click('.lib-card');
    await page.locator('.detail-modal >> text=From Plex itself.').waitFor();
    assert.equal(await page.locator('.detail-modal button:has-text("My List")').count(), 0);
  }));

  it('shows a member where it is, without a delete button', () => onHome(async (page) => {
    await stub(page, film({}));
    // Someone new to this browser would get the welcome guide over the page.
    await page.addInitScript(() => localStorage.setItem('jarvis-guide-seen:ts:m', '1'));
    await play(page, '/api/me', () => ({ id: 'ts:m', name: 'Member', login: 'm', role: 'member', can: { download: false, delete: false, manage: false, watchlist: true, libraryChoice: true, request: true }, library: 'plex', access: { mode: 'tailscale' } }));
    await openHome(page, preview.url);
    await openLibrary(page);
    await page.click('.lib-card');
    await page.locator('.detail-modal >> text=On Den (external)').waitFor();
    assert.equal(await page.locator('.detail-modal button:has-text("Delete")').count(), 0);
  }));
});
