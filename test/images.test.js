'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp } = require('./helpers');
const { createImageCache } = require('../src/images');

const FILE = 'qJ2tW6WMUDux911r6m7haRef0WH.jpg';
const WEBP = Buffer.from('RIFF....WEBPfake');
const JPEG = Buffer.from('\xff\xd8\xff fake jpeg', 'latin1');

/**
 * Fake Plex photo transcoder and TMDB image host.
 * @param {{ plexDown?: boolean }} [options]
 */
function imageUpstream({ plexDown = false } = {}) {
  return (/** @type {{ url: URL }} */ call) => {
    if (call.url.port === '32400' && call.url.pathname === '/photo/:/transcode') {
      if (plexDown) return new Response('down', { status: 503 });
      const webp = call.url.searchParams.get('format') === 'webp';
      return new Response(webp ? WEBP : JPEG, { headers: { 'content-type': webp ? 'image/webp' : 'image/jpeg' } });
    }
    if (call.url.host === 'image.tmdb.org') {
      if (call.url.pathname.endsWith('/missing0000.jpg')) return new Response('', { status: 404 });
      return new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } });
    }
    return undefined;
  };
}

/** @param {Awaited<ReturnType<typeof startApp>>} app @param {string} p @param {string} [accept] */
async function getImage(app, p, accept = 'image/avif,image/webp,*/*') {
  const res = await fetch(app.base + p, { headers: { accept } });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

test('posters come as WebP through Plex, are cached on disk, and are immutable', async (t) => {
  const app = await startApp({ upstream: imageUpstream() });
  t.after(() => app.close());

  const first = await getImage(app, `/api/img/poster/${FILE}`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/webp');
  assert.match(String(first.headers.get('cache-control')), /immutable/);
  assert.match(String(first.headers.get('vary')), /Accept/);
  assert.deepEqual(first.body, WEBP);

  const transcode = app.calls.find((c) => c.url.pathname === '/photo/:/transcode');
  assert.ok(transcode);
  assert.equal(transcode.url.searchParams.get('width'), '342');
  assert.equal(transcode.url.searchParams.get('format'), 'webp');
  assert.equal(transcode.url.searchParams.get('url'), `https://image.tmdb.org/t/p/w500/${FILE}`);

  const cached = path.join(app.rootDir, 'cache', 'images', 'poster', FILE.replace('.jpg', '.webp'));
  assert.ok(fs.existsSync(cached));

  const before = app.calls.length;
  const again = await getImage(app, `/api/img/poster/${FILE}`);
  assert.deepEqual(again.body, WEBP);
  assert.equal(app.calls.length, before, 'served from disk without asking Plex again');
});

test('clients without WebP get JPEG; backdrops use their own size', async (t) => {
  const app = await startApp({ upstream: imageUpstream() });
  t.after(() => app.close());

  const jpeg = await getImage(app, `/api/img/poster/${FILE}`, 'image/png,image/*');
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(jpeg.body, JPEG);

  await getImage(app, `/api/img/backdrop/${FILE}`);
  const call = app.calls.filter((c) => c.url.pathname === '/photo/:/transcode').at(-1);
  assert.equal(call?.url.searchParams.get('width'), '1280');
  assert.equal(call?.url.searchParams.get('url'), `https://image.tmdb.org/t/p/w1280/${FILE}`);
});

test('when Plex cannot resize, TMDB\'s JPEG is passed on with a short cache and not stored', async (t) => {
  const app = await startApp({ upstream: imageUpstream({ plexDown: true }) });
  t.after(() => app.close());

  const res = await getImage(app, `/api/img/poster/${FILE}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.doesNotMatch(String(res.headers.get('cache-control')), /immutable/);
  assert.ok(app.calls.some((c) => c.url.host === 'image.tmdb.org' && c.url.pathname === `/t/p/w342/${FILE}`));
  assert.equal(fs.existsSync(path.join(app.rootDir, 'cache', 'images', 'poster')), false);

  const missing = await getImage(app, '/api/img/poster/missing0000.jpg');
  assert.equal(missing.status, 404);
});

test('only known sizes and TMDB-style names are accepted; nothing reaches upstream otherwise', async (t) => {
  const app = await startApp({ upstream: imageUpstream() });
  t.after(() => app.close());

  for (const p of [
    `/api/img/original/${FILE}`,
    `/api/img/w9999/${FILE}`,
    '/api/img/poster/..%2F..%2Fsecret.jpg',
    '/api/img/poster/abc.gif',
    '/api/img/poster/short.jpg',
    '/api/img/poster/has-dash-in-it.jpg',
  ]) {
    const res = await getImage(app, p);
    assert.ok(res.status === 400 || res.status === 404, `${p} -> ${res.status}`);
  }
  assert.equal(app.calls.length, 0);
});

test('page CSP allows images from this server only', async (t) => {
  const app = await startApp({ upstream: imageUpstream() });
  t.after(() => app.close());
  const res = await fetch(`${app.base}/`);
  const csp = String(res.headers.get('content-security-policy'));
  assert.match(csp, /img-src 'self' data:(;|$)/);
  assert.doesNotMatch(csp, /tmdb/);
});

test('requests for one image at the same time share a single fetch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-img-'));
  let fetches = 0;
  /** @type {(value?: unknown) => void} */
  let release = () => undefined;
  const gate = new Promise((resolve) => { release = resolve; });
  const images = createImageCache({
    dir,
    plex: { raw: async () => { fetches++; await gate; return new Response(WEBP, { headers: { 'content-type': 'image/webp' } }); } },
    request: async () => new Response('', { status: 500 }),
  });
  try {
    const all = Promise.all([images.get('poster', FILE, true), images.get('poster', FILE, true), images.get('poster', FILE, true)]);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const results = await all;
    assert.equal(fetches, 1);
    for (const r of results) assert.deepEqual(r.body, WEBP);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the cache trims its oldest files when it grows past the cap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-img-'));
  const body = Buffer.alloc(400, 7);
  const images = createImageCache({
    dir,
    maxBytes: 1000,
    plex: { raw: async () => new Response(body, { headers: { 'content-type': 'image/webp' } }) },
    request: async () => new Response('', { status: 500 }),
  });
  try {
    const names = ['aaaaaaaa01.jpg', 'aaaaaaaa02.jpg', 'aaaaaaaa03.jpg'];
    for (const [i, name] of names.entries()) {
      await images.get('poster', name, true);
      await images.idle();
      const file = path.join(dir, 'poster', name.replace('.jpg', '.webp'));
      const when = new Date(Date.now() - (10 - i) * 60_000); // older files first
      fs.utimesSync(file, when, when);
    }
    // 3 x 400 = 1200 > 1000: trimmed to <= 800, the oldest going first.
    const left = fs.readdirSync(path.join(dir, 'poster')).sort();
    assert.deepEqual(left, ['aaaaaaaa02.webp', 'aaaaaaaa03.webp']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Plex library posters come as WebP when the browser takes it', async (t) => {
  const app = await startApp({ upstream: imageUpstream() });
  t.after(() => app.close());
  const res = await getImage(app, '/api/plex/thumb?w=240&path=%2Flibrary%2Fmetadata%2F10%2Fthumb%2F1');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  const old = await getImage(app, '/api/plex/thumb?w=240&path=%2Flibrary%2Fmetadata%2F10%2Fthumb%2F1', 'image/*');
  assert.equal(old.headers.get('content-type'), 'image/jpeg');
});

test('a burst of posters reaches Plex a few at a time, and a Plex that stops answering is left alone for a while', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-images-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 1000;
  let running = 0;
  let most = 0;
  let asked = 0;
  let hung = false;
  const images = createImageCache({
    dir,
    now: () => time,
    plex: {
      raw: async () => {
        asked++;
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        if (hung) throw new Error('Plex did not answer in time');
        return new Response(WEBP, { headers: { 'content-type': 'image/webp' } });
      },
    },
    request: async () => new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }),
  });
  const burst = (/** @type {string} */ prefix) => Promise.all(Array.from({ length: 40 }, (_, i) => images.get('poster', `${prefix}${String(i).padStart(4, '0')}.jpg`, true)));

  const good = await burst('good');
  assert.ok(good.every((image) => image.type === 'image/webp'));
  assert.equal(asked, 40);
  assert.equal(most, 4);

  hung = true;
  asked = 0;
  const fallback = await burst('hung');
  assert.ok(fallback.every((image) => image.type === 'image/jpeg' && !image.cacheable), 'every poster still arrives, from TMDB');
  assert.ok(asked <= 4, `asked a stuck Plex ${asked} times`);

  hung = false;
  time += 31 * 1000;
  assert.equal((await images.get('poster', 'later0000.jpg', true)).type, 'image/webp', 'Plex is tried again afterwards');
  await images.idle();
});
