'use strict';

/**
 * Serves the page's text files (HTML, JS, CSS, SVG, manifest) compressed, and
 * with long-lived caching where that is safe.
 *
 * - Each file is read once and kept in memory with its brotli and gzip forms
 *   until its modified time changes, so editing the live copy still shows at once.
 * - HTML pages get their local script and style links rewritten to
 *   `/file?v=<content hash>`. Such a URL always means the same bytes, so it is
 *   cached for a year as immutable and a phone never re-checks it. Every visit
 *   used to re-check five files, each a round trip through Tailscale.
 *   The manifest and icons keep fixed URLs: the installed app is tied to them.
 * - The page itself stays `no-cache`, so a deploy is picked up on the next visit.
 * - Compression runs off the main thread (brotli at full quality takes about
 *   half a second for Vue) and only once per file version.
 * - A `?v=` that no longer matches (a page loaded before a deploy) still gets
 *   the current file, but `no-cache`, so nothing stale is pinned for a year.
 * - Only GET and HEAD, no dotfiles, nothing outside the folder, no listings.
 * Anything else (images, the APK) falls through to express.static.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { acceptedEncoding, MIN_COMPRESS_BYTES } = require('./compression');

const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';
const HASH_LENGTH = 12;

/** @type {Record<string, string>} */
const TEXT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

/** Local links in a page that get a version: src="/x.js" and href="/x.css" only. */
const LINK_PATTERN = /\b(src|href)="(\/[A-Za-z0-9_\-./]+\.(?:js|css))"/g;

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/** @param {Buffer} data */
const hashOf = (data) => crypto.createHash('sha256').update(data).digest('hex').slice(0, HASH_LENGTH);

/**
 * @typedef {object} Asset
 * @property {number} mtimeMs
 * @property {string} hash content hash of what is served (a page after its links are versioned)
 * @property {string} type
 * @property {Buffer} raw the bytes served
 * @property {Map<string, string | null>} [links] a page's linked paths and the versions put in it
 * @property {Promise<Buffer>} [br] started on first request, shared by requests that arrive meanwhile
 * @property {Promise<Buffer>} [gzip]
 */

/**
 * @param {object} options
 * @param {string} options.publicDir
 * @param {Record<string, string>} [options.extra] URL path -> file outside publicDir (Vue in node_modules)
 * @returns {import('express').RequestHandler}
 */
function staticAssets({ publicDir, extra = {} }) {
  const root = path.resolve(publicDir);
  /** @type {Map<string, Asset>} keyed by file path */
  const cache = new Map();

  /**
   * The file behind a URL path, or null for anything outside the folder or hidden.
   * @param {string} urlPath
   */
  function fileFor(urlPath) {
    if (Object.hasOwn(extra, urlPath)) return extra[urlPath];
    let rel;
    try {
      rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
    } catch {
      return null; // malformed %-escape
    }
    if (rel.split(/[\\/]/).some((part) => part.startsWith('.'))) return null;
    const file = path.resolve(root, rel);
    return file.startsWith(root + path.sep) ? file : null;
  }

  /**
   * Load (or reuse) the text file behind a URL path.
   * @param {string} urlPath
   * @param {Set<string>} [visiting] pages being built, so pages linking each other can't loop
   * @returns {Promise<Asset | null>}
   */
  async function load(urlPath, visiting = new Set()) {
    const file = fileFor(urlPath);
    if (!file) return null;
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile()) return null;
    const ext = path.extname(file).toLowerCase();
    const type = TEXT_TYPES[ext];
    if (!type) return null;
    const cached = cache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && (!cached.links || (await linksUnchanged(cached.links, visiting, urlPath)))) {
      return cached;
    }

    const data = await fsp.readFile(file);
    /** @type {Asset} */
    const asset = { mtimeMs: stat.mtimeMs, hash: '', type, raw: data };
    if (ext === '.html') {
      asset.links = new Map();
      asset.raw = Buffer.from(await versionLinks(data.toString('utf8'), asset.links, new Set(visiting).add(urlPath)));
    }
    asset.hash = hashOf(asset.raw);
    if (cached && cached.hash === asset.hash) {
      // Touched but identical: keep the compressed forms already made.
      Object.assign(cached, { mtimeMs: asset.mtimeMs, links: asset.links });
      return cached;
    }
    cache.set(file, asset);
    return asset;
  }

  /**
   * @param {Map<string, string | null>} links
   * @param {Set<string>} visiting
   * @param {string} self
   */
  async function linksUnchanged(links, visiting, self) {
    const inner = new Set(visiting).add(self);
    for (const [target, version] of links) {
      if (inner.has(target)) continue;
      if (((await load(target, inner))?.hash ?? null) !== version) return false;
    }
    return true;
  }

  /**
   * @param {string} html
   * @param {Map<string, string | null>} links filled with each linked path and its version
   * @param {Set<string>} visiting
   */
  async function versionLinks(html, links, visiting) {
    for (const match of html.matchAll(LINK_PATTERN)) {
      const target = match[2];
      if (links.has(target) || visiting.has(target)) continue;
      links.set(target, (await load(target, visiting))?.hash ?? null);
    }
    return html.replace(LINK_PATTERN, (whole, attr, target) => {
      const version = links.get(target);
      return version ? `${attr}="${target}?v=${version}"` : whole;
    });
  }

  /** @param {Asset} asset @param {'br' | 'gzip'} encoding */
  function encoded(asset, encoding) {
    if (encoding === 'br') {
      asset.br ??= brotli(asset.raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: asset.raw.length,
        },
      });
      return asset.br;
    }
    asset.gzip ??= gzip(asset.raw, { level: zlib.constants.Z_BEST_COMPRESSION });
    return asset.gzip;
  }

  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const urlPath = req.path;
    if (!Object.hasOwn(extra, urlPath) && urlPath !== '/' && !TEXT_TYPES[path.extname(urlPath).toLowerCase()]) return next();
    let asset;
    try {
      asset = await load(urlPath);
    } catch (err) {
      return next(err);
    }
    if (!asset) return next();

    const fixed = typeof req.query.v === 'string' && req.query.v === asset.hash;
    const encoding = asset.raw.length >= MIN_COMPRESS_BYTES ? acceptedEncoding(req.headers['accept-encoding']) : null;
    const etag = `"${asset.hash}${encoding ? `-${encoding}` : ''}"`;
    res.set({
      'Content-Type': asset.type,
      'Cache-Control': fixed ? IMMUTABLE : REVALIDATE,
      ETag: etag,
      Vary: 'Accept-Encoding',
    });
    if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(etag)) {
      res.status(304).end();
      return;
    }
    let body = asset.raw;
    if (encoding) {
      try {
        body = await encoded(asset, encoding);
      } catch (err) {
        return next(err);
      }
      res.set('Content-Encoding', encoding);
    }
    res.set('Content-Length', String(body.length));
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  };
}

module.exports = { staticAssets, IMMUTABLE, REVALIDATE };
