'use strict';

// Release names decide which download belongs to a title and which search results
// are the same release. A wrong match shows another title's download, with its
// remove button, or adds the wrong one.

const { it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser, markGuideSeen, newPage, openHome, startTestPreview } = require('./helpers');

/** @type {import('playwright-core').Browser} */
let browser;
/** @type {Awaited<ReturnType<typeof startTestPreview>>} */
let preview;
before(async () => { browser = await launchBrowser(); preview = await startTestPreview({ port: 8139 }); });
after(async () => { await browser.close(); await preview.close(); });

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
/** @param {string} name @param {number} n */
const download = (name, n) => ({
  hash: String(n).repeat(40), name, progress: 0.4, size: 1e9, dlspeed: 1e6, eta: 600, state: 'downloading', num_seeds: 5, added_on: 1700000000 + n, completion_on: -1,
});

/**
 * Open the first film or show on the home screen as if it were this one.
 * @param {{ title: string, type: 'movie' | 'tv', year: number, downloads: string[] }} setup
 * @param {(page: import('playwright-core').Page) => Promise<void>} run
 */
async function onTitle({ title, type, year, downloads }, run) {
  const { context, page } = await newPage(browser, { width: 1280, height: 800 });
  try {
    await markGuideSeen(context, preview.url);
    await page.route('**/api/qbt/torrents', (route) => route.fulfill(json(downloads.map(download))));
    await page.route('**/api/details/**', async (route) => {
      const real = await (await route.fetch()).json();
      const date = `${year}-04-05`;
      await route.fulfill(json({ ...real, media_type: type, ...(type === 'tv' ? { name: title, title: undefined, first_air_date: date } : { title, release_date: date }) }));
    });
    const answer = page.waitForResponse('**/api/details/**');
    await openHome(page, preview.url);
    const row = page.locator('.row-section').filter({ has: page.locator('.row-title', { hasText: type === 'tv' ? /TV|Shows/ : /Movies/ }) }).first();
    await row.locator('.card[role="button"]:not(.card-plex)').first().click();
    await answer;
    await page.locator('.detail-modal').getByText(title, { exact: true }).first().waitFor();
    await run(page);
  } finally {
    await context.close();
  }
}

it('a film shows its own download, not that of a show or a longer title', () => onTitle({
  title: 'Fargo', type: 'movie', year: 1996, downloads: ['Fargo.1996.1080p.BluRay', 'Fargo.S01.1080p.WEB', 'Fargo.2014.S02E01.720p'],
}, async (page) => {
  await page.waitForSelector('.dl-status');
  assert.equal(await page.locator('.dl-status').count(), 1);
}));

it('a show does not claim the download of a show whose name starts the same', () => onTitle({
  title: 'Dark', type: 'tv', year: 2017, downloads: ['Dark.S01.1080p.WEB', 'Dark.Matter.S01.1080p.WEB'],
}, async (page) => {
  await page.waitForSelector('.dl-status');
  assert.equal(await page.locator('.dl-status').count(), 1);
}));

it('releases in another alphabet are told apart', () => onTitle({
  title: 'Example', type: 'movie', year: 2020, downloads: ['Другой фильм 2020 1080p'],
}, async (page) => {
  const result = (/** @type {string} */ fileName, /** @type {string} */ id) => ({
    fileUrl: `https://${id}.example/1`, fileName, engineName: id, nbSeeders: 5, quality: { sizeGB: 2, resolution: '1080p', label: '1080p', score: 5 },
  });
  /** @type {string[]} */
  const asked = [];
  await page.route('**/api/library/search', (route) => route.fulfill(json({ id: 7 })));
  await page.route('**/api/library/search/7/**', (route) => route.fulfill(json(/status/.test(route.request().url()) ? [{ status: 'Stopped' }]
    : { results: [result('Первый фильм 2020 1080p', 'one'), result('Второй фильм 2020 1080p', 'two')] })));
  await page.route('**/api/library/add', async (route) => {
    asked.push(route.request().postDataJSON().releaseName);
    await route.fulfill(json({ error: 'That site did not hand over the torrent.' }, 422));
  });
  await page.click('button:has-text("Find Downloads")');
  const section = page.locator('.quality-section');
  await section.locator('.quality-row').nth(1).waitFor();
  assert.equal(await section.getByRole('button', { name: 'View download' }).count(), 0, 'neither is in Downloads');
  await section.getByRole('button', { name: /^Add/ }).first().click();
  await page.waitForTimeout(800);
  assert.equal(asked.length, 1, `the other film was tried instead: ${asked}`);
}));
