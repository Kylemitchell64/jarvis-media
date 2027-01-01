'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { silentLogger } = require('../src/logger');
const jsQR = require('jsqr');

const realFetch = globalThis.fetch;

/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [headers] */
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** @param {string} body @param {number} [status] @param {Record<string, string>} [headers] */
const text = (body, status = 200, headers = {}) => new Response(body, { status, headers });

/**
 * A fake of the outside world. `routes` maps "METHOD host/path-prefix" style
 * matchers to handlers; every call is recorded in `calls`.
 *
 * @param {(call: { method: string, url: URL, headers: Record<string, string>, body: string, form?: FormData, redirect?: string }) => Response | Promise<Response> | undefined} handler
 */
function fakeUpstream(handler) {
  /** @type {{ method: string, url: URL, headers: Record<string, string>, body: string, form?: FormData, redirect?: string }[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init = {}) => {
    const call = {
      method: (init.method || 'GET').toUpperCase(),
      url: new URL(String(input)),
      headers: /** @type {Record<string, string>} */ (init.headers || {}),
      body: typeof init.body === 'string' ? init.body : '',
      form: init.body instanceof FormData ? init.body : undefined,
      redirect: init.redirect,
    };
    calls.push(call);
    const res = await handler(call);
    if (!res) throw new TypeError(`fetch failed (no fake for ${call.method} ${call.url.host}${call.url.pathname})`);
    return res;
  };
  return { fetchImpl, calls };
}

/**
 * Start the real app on a random local port against a fake upstream.
 *
 * @param {object} [options]
 * @param {Parameters<typeof fakeUpstream>[0]} [options.upstream]
 * @param {Record<string, string>} [options.env]
 * @param {() => number} [options.now]
 * @param {(file: string) => Promise<boolean>} [options.fileExists]
 * @param {string} [options.rootDir]
 * @param {Parameters<typeof createApp>[0]['updateOptions']} [options.updateOptions] fake git, gh and deploy script
 * @param {(host: string) => Promise<string[]>} [options.lookup] fake name lookup
 * @param {ReturnType<typeof import('../src/tailnet').createTailnet>} [options.tailnet] fake Tailscale status
 * @param {string} [options.plexDir] a folder with Plex's databases
 * @param {(dir: string) => Promise<{ bsize: number, blocks: number, bavail: number }>} [options.statfs] fake room on the disks
 * @param {Record<string, any>} [options.stackOptions] fakes for the stack (launch, listProcesses)
 */
async function startApp({ upstream = () => undefined, env = {}, now, fileExists, rootDir: reuseRoot, updateOptions, driveHealthRun, restartOptions, stackOptions, lookup, tailnet, plexDir, statfs } = {}) {
  // Pass the rootDir of an earlier app to simulate a restart of the same install.
  const rootDir = reuseRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-test-'));
  fs.mkdirSync(path.join(rootDir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'public', 'index.html'), '<!doctype html><title>test</title>');
  const config = loadConfig(
    { TMDB_API_KEY: 'test-key', DELETE_PIN: '4321', PLEX_TOKEN: 'plex-secret-token', ...env },
    { rootDir, version: 'test' }
  );
  const fake = fakeUpstream(upstream);
  const { app, services } = createApp({
    config,
    logger: silentLogger,
    updateOptions,
    driveHealthRun, restartOptions,
    lookup,
    tailnet,
    // Never this computer's own Plex.
    plexDir: plexDir ?? path.join(rootDir, 'no-plex'),
    fetchImpl: fake.fetchImpl,
    sleep: async () => undefined,
    now,
    fileExists: fileExists ?? (async () => false),
    stackOptions,
    statfs: statfs ?? (async () => ({ bsize: 4096, blocks: 250000000, bavail: 6000000 })),
    machineName: 'TEST-PC',
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  /**
   * @param {string} urlPath
   * @param {{ method?: string, body?: unknown, headers?: Record<string, string> }} [options]
   */
  const api = async (urlPath, { method = 'GET', body, headers = {} } = {}) => {
    const res = await realFetch(base + urlPath, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
    return { status: res.status, data, headers: res.headers };
  };

  /** @param {{ keepFiles?: boolean }} [options] keepFiles: stop only, so a new app can reuse rootDir */
  const close = async ({ keepFiles = false } = {}) => {
    await new Promise((resolve) => server.close(resolve));
    // A write landing mid-delete would recreate the folder (ENOTEMPTY): the
    // audit log writes after the response is sent, notifications on a timer,
    // and a token's last use is saved without holding up its request.
    await services.audit.idle();
    await services.access.idle();
    await services.notifier.close();
    if (!keepFiles) fs.rmSync(rootDir, { recursive: true, force: true });
  };

  return { api, close, calls: fake.calls, rootDir, base, config, services };
}

/** A small but complete Plex library: 2 movies (one unmatched), 1 show with specials. */
function plexFixture() {
  const part = (/** @type {string} */ file, /** @type {number} */ size) => [{ videoResolution: '1080', Part: [{ file, size }] }];
  return {
    '/library/sections': { Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'show' }, { key: '3', type: 'artist' }] },
    '/library/sections/1/all?includeGuids=1': {
      Metadata: [
        { ratingKey: '10', title: 'Heat', year: 1995, thumb: '/library/metadata/10/thumb/1', addedAt: 100, viewCount: 2, lastViewedAt: 500,
          Guid: [{ id: 'imdb://tt0113277' }, { id: 'tmdb://949' }], Media: part('C:\\m\\Heat.mkv', 5000) },
        { ratingKey: '11', title: 'Home Video', addedAt: 200, Media: part('C:\\m\\home.mp4', 700) },
      ],
    },
    '/library/sections/2/all?includeGuids=1': {
      Metadata: [{ ratingKey: '20', title: 'The Wire', year: 2002, thumb: '/library/metadata/20/thumb/2', addedAt: 50, Guid: [{ id: 'tmdb://1438' }] }],
    },
    '/library/sections/2/all?type=3': {
      Metadata: [
        { ratingKey: '22', parentRatingKey: '20', index: 1, title: 'Season 1' },
        { ratingKey: '21', parentRatingKey: '20', index: 0, title: 'Specials' },
      ],
    },
    '/library/sections/2/all?type=4': {
      Metadata: [
        { ratingKey: '32', grandparentRatingKey: '20', parentRatingKey: '22', index: 2, title: 'The Detail', addedAt: 300, Media: part('C:\\tv\\s01e02.mkv', 2000) },
        { ratingKey: '31', grandparentRatingKey: '20', parentRatingKey: '22', index: 1, title: 'The Target', viewCount: 1, lastViewedAt: 900, Media: part('C:\\tv\\s01e01.mkv', 1000) },
        { ratingKey: '30', grandparentRatingKey: '20', parentRatingKey: '21', index: 1, title: 'Extra', Media: part('C:\\tv\\s00e01.mkv', 10) },
      ],
    },
  };
}

/**
 * Upstream handler serving `plexFixture()` (or a mutated copy) on the Plex port.
 * @param {Record<string, unknown>} fixture
 */
function plexHandler(fixture) {
  return (/** @type {{ method: string, url: URL }} */ call) => {
    if (call.url.port !== '32400') return undefined;
    const key = call.url.pathname + call.url.search;
    if (call.method === 'GET' && key in fixture) return json({ MediaContainer: fixture[key] });
    if (call.method === 'GET' && call.url.pathname === '/identity') return json({ MediaContainer: { machineIdentifier: 'machine-1' } });
    return undefined;
  };
}

/** Pixels per module when the SVG is drawn for the decoder. */
const SCALE = 4;

/**
 * Draws the SVG back into pixels, from the module runs in its path, and lets a
 * real QR decoder (jsQR, a dev dependency) read it. So the test checks the
 * bytes the server sends, not the encoder's own matrix.
 *
 * @param {string} svg
 * @returns {{ data: string, width: number, height: number, pixels: Uint8ClampedArray, scale: number }}
 */
function decodeQrSvg(svg) {
  const size = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)?.[1]);
  assert.ok(size > 0, 'the SVG has a square viewBox');
  const px = size * SCALE;
  const pixels = new Uint8ClampedArray(px * px * 4).fill(255);
  for (const run of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    const [x, y, len] = [Number(run[1]), Number(run[2]), Number(run[3])];
    for (let dy = 0; dy < SCALE; dy += 1) {
      for (let dx = 0; dx < len * SCALE; dx += 1) {
        const i = ((y * SCALE + dy) * px + x * SCALE + dx) * 4;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
      }
    }
  }
  const decoded = jsQR(pixels, px, px);
  return { data: decoded ? decoded.data : '', width: px, height: px, pixels, scale: SCALE };
}

module.exports = { startApp, fakeUpstream, json, text, plexFixture, plexHandler, decodeQrSvg };
