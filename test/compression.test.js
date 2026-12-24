'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');
const { startApp } = require('./helpers');
const { acceptedEncoding, jsonCompression } = require('../src/compression');
const { IMMUTABLE, REVALIDATE } = require('../src/staticAssets');

const BIG_JS = `console.log(${JSON.stringify('jarvis '.repeat(400))});\n`;
const PAGE = '<!doctype html><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/style.css"><script src="/app.js"></script><script src="/vendor/vue.js"></script><img src="/missing.png">';

/**
 * Raw GET (fetch would decompress and hide Content-Encoding's effect).
 * @param {string} url
 * @param {Record<string, string>} [headers]
 * @param {string} [method]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer }>}
 */
function raw(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** @param {{ headers: http.IncomingHttpHeaders, body: Buffer }} res */
function decoded(res) {
  if (res.headers['content-encoding'] === 'br') return zlib.brotliDecompressSync(res.body).toString();
  if (res.headers['content-encoding'] === 'gzip') return zlib.gunzipSync(res.body).toString();
  return res.body.toString();
}

async function withPage() {
  const app = await startApp();
  const pub = path.join(app.rootDir, 'public');
  fs.writeFileSync(path.join(pub, 'index.html'), PAGE);
  fs.writeFileSync(path.join(pub, 'app.js'), BIG_JS);
  fs.writeFileSync(path.join(pub, 'style.css'), 'body{color:red}');
  fs.writeFileSync(path.join(pub, 'manifest.webmanifest'), '{"name":"t"}');
  fs.writeFileSync(path.join(pub, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(pub, '.hidden.js'), 'nope');
  /** Version the page put on a link. @param {string} html @param {string} file */
  const versionIn = (html, file) => html.match(new RegExp(`${file.replace(/[.]/g, '\\.')}\\?v=([0-9a-f]+)`))?.[1];
  return { ...app, pub, versionIn };
}

test('acceptedEncoding prefers brotli, honours q=0 and *', () => {
  assert.equal(acceptedEncoding('gzip, deflate, br'), 'br');
  assert.equal(acceptedEncoding('gzip'), 'gzip');
  assert.equal(acceptedEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(acceptedEncoding('*'), 'br');
  assert.equal(acceptedEncoding('*, br;q=0'), 'gzip');
  assert.equal(acceptedEncoding('identity'), null);
  assert.equal(acceptedEncoding(undefined), null);
});

test('the page links each file by content hash; that URL is immutable, a stale one revalidates', async (t) => {
  const app = await withPage();
  t.after(() => app.close());

  const page = await raw(`${app.base}/`, { 'accept-encoding': 'br' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], REVALIDATE);
  const html = decoded(page);
  const v = app.versionIn(html, '/app.js');
  assert.ok(v, html);
  assert.ok(app.versionIn(html, '/style.css'));
  assert.ok(app.versionIn(html, '/vendor/vue.js'), 'Vue from node_modules is versioned too');
  assert.match(html, /src="\/missing\.png"/, 'images are left as they were');
  assert.match(html, /href="\/manifest\.webmanifest"/, 'the installed app keeps its manifest URL');
  assert.match(html, /href="\/icon\.svg"/, 'and its icon URL');

  const fixed = await raw(`${app.base}/app.js?v=${v}`, { 'accept-encoding': 'br' });
  assert.equal(fixed.headers['cache-control'], IMMUTABLE);
  assert.equal(fixed.headers['content-encoding'], 'br');
  assert.match(String(fixed.headers.vary), /Accept-Encoding/i);
  assert.ok(fixed.body.length < BIG_JS.length / 5, `brotli ${fixed.body.length} of ${BIG_JS.length}`);
  assert.equal(decoded(fixed), BIG_JS);

  const stale = await raw(`${app.base}/app.js?v=000000000000`);
  assert.equal(stale.headers['cache-control'], REVALIDATE);
  assert.equal(stale.body.toString(), BIG_JS);
});

test('gzip for clients without brotli; small files and no Accept-Encoding stay plain', async (t) => {
  const app = await withPage();
  t.after(() => app.close());

  const gz = await raw(`${app.base}/app.js`, { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(decoded(gz), BIG_JS);

  const plain = await raw(`${app.base}/app.js`);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body.toString(), BIG_JS);

  const small = await raw(`${app.base}/style.css`, { 'accept-encoding': 'br' });
  assert.equal(small.headers['content-encoding'], undefined, 'under 1 KB is not worth compressing');
  assert.match(String(small.headers['content-type']), /^text\/css/);
});

test('a matching ETag gets 304, per encoding; HEAD sends headers only', async (t) => {
  const app = await withPage();
  t.after(() => app.close());

  const first = await raw(`${app.base}/app.js`, { 'accept-encoding': 'br' });
  const etag = String(first.headers.etag);
  const again = await raw(`${app.base}/app.js`, { 'accept-encoding': 'br', 'if-none-match': etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);

  const otherEncoding = await raw(`${app.base}/app.js`, { 'accept-encoding': 'gzip', 'if-none-match': etag });
  assert.equal(otherEncoding.status, 200, 'a brotli ETag must not validate a gzip copy');

  const head = await raw(`${app.base}/app.js`, { 'accept-encoding': 'br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], first.headers['content-length']);
  assert.equal(head.body.length, 0);
});

test('editing a file in public/ shows at once, with a new version on the page', async (t) => {
  const app = await withPage();
  t.after(() => app.close());

  const before = app.versionIn(decoded(await raw(`${app.base}/`)), '/app.js');
  const changed = BIG_JS.replace('jarvis', 'JARVIS');
  const file = path.join(app.pub, 'app.js');
  fs.writeFileSync(file, changed);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later); // coarse file-system clocks: make the change visible

  const after = app.versionIn(decoded(await raw(`${app.base}/`)), '/app.js');
  assert.ok(after && after !== before);
  assert.equal(decoded(await raw(`${app.base}/app.js?v=${after}`, { 'accept-encoding': 'br' })), changed);
});

test('hidden files and paths outside public/ are not served', async (t) => {
  const app = await withPage();
  t.after(() => app.close());
  fs.writeFileSync(path.join(app.rootDir, 'outside.js'), 'OUTSIDE-CONTENT');

  for (const p of ['/.hidden.js', '/%2e%2e/outside.js', '/..%2Foutside.js', '/%E0%A4%A.js']) {
    const res = await raw(app.base + p);
    assert.notEqual(res.status, 200, p);
    assert.doesNotMatch(res.body.toString(), /OUTSIDE-CONTENT|nope/, p);
  }
  const post = await raw(`${app.base}/app.js`, {}, 'POST');
  assert.notEqual(post.status, 200);
});

test('JSON answers over 1 KB are compressed; small ones and binaries are not', async (t) => {
  const app = express();
  app.use(jsonCompression());
  const big = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, title: `Title ${i}` })) };
  app.get('/big', (_req, res) => { res.json(big); });
  app.get('/small', (_req, res) => { res.json({ ok: true }); });
  app.get('/image', (_req, res) => { res.type('image/jpeg').send(Buffer.alloc(4096, 1)); });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const br = await raw(`${base}/big`, { 'accept-encoding': 'gzip, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.deepEqual(JSON.parse(decoded(br)), big);
  assert.equal(Number(br.headers['content-length']), br.body.length);

  const cached = await raw(`${base}/big`, { 'accept-encoding': 'gzip, br', 'if-none-match': String(br.headers.etag) });
  assert.equal(cached.status, 304);

  const small = await raw(`${base}/small`, { 'accept-encoding': 'br' });
  assert.equal(small.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(small.body.toString()), { ok: true });

  const image = await raw(`${base}/image`, { 'accept-encoding': 'br' });
  assert.equal(image.headers['content-encoding'], undefined);
  assert.equal(image.body.length, 4096);
});

test('the real API compresses JSON through the app', async (t) => {
  const app = await startApp();
  t.after(() => app.close());
  const res = await raw(`${app.base}/api/health`, { 'accept-encoding': 'br' });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.vary), /Accept-Encoding/i);
  assert.equal(JSON.parse(decoded(res)).ok !== undefined, true);
});
