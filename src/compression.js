'use strict';

/**
 * Compression for API answers. Page files are compressed once and kept, in
 * staticAssets.js; JSON changes with every answer, so it is compressed here,
 * per response, at a fast level.
 *
 * Only JSON is touched. Posters (/api/plex/thumb), the TV APK and other media
 * are already compressed formats; compressing them again costs CPU and
 * breaks byte ranges for nothing.
 */

const zlib = require('node:zlib');

/** Smaller than this, compression costs more than it saves (headers, CPU). */
const MIN_COMPRESS_BYTES = 1024;
/** Brotli 5 is close to gzip's speed with smaller output; 11 is for files compressed once. */
const API_BROTLI_QUALITY = 5;
const API_GZIP_LEVEL = 6;

/**
 * The encoding to use for a request: brotli if the client takes it, else gzip,
 * else none. A q=0 entry means "not this one".
 *
 * @param {string | string[] | undefined} header Accept-Encoding
 * @returns {'br' | 'gzip' | null}
 */
function acceptedEncoding(header) {
  const value = Array.isArray(header) ? header.join(',') : String(header || '');
  /** @type {Map<string, number>} */
  const q = new Map();
  for (const part of value.toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const weight = qParam ? Number(qParam.slice(2)) : 1;
    q.set(name.trim(), Number.isFinite(weight) ? weight : 0);
  }
  const allowed = (/** @type {string} */ name) => (q.get(name) ?? q.get('*') ?? 0) > 0;
  if (allowed('br')) return 'br';
  if (allowed('gzip')) return 'gzip';
  return null;
}

/**
 * Compress JSON answers (res.json and res.send of a JSON body). Express then
 * sets Content-Length and the ETag from the compressed bytes and answers 304
 * itself; Vary keeps caches from mixing encodings.
 *
 * @returns {import('express').RequestHandler}
 */
function jsonCompression() {
  return (req, res, next) => {
    const send = res.send.bind(res);
    res.send = (/** @type {unknown} */ body) => {
      const type = String(res.get('Content-Type') || '');
      const compressible = (typeof body === 'string' || Buffer.isBuffer(body)) && /^application\/json\b/i.test(type);
      if (!compressible || res.get('Content-Encoding')) return send(body);
      res.vary('Accept-Encoding');
      const raw = typeof body === 'string' ? Buffer.from(body) : /** @type {Buffer} */ (body);
      const encoding = raw.length >= MIN_COMPRESS_BYTES ? acceptedEncoding(req.headers['accept-encoding']) : null;
      if (!encoding) return send(body);
      const packed = encoding === 'br'
        ? zlib.brotliCompressSync(raw, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: API_BROTLI_QUALITY,
            [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
          },
        })
        : zlib.gzipSync(raw, { level: API_GZIP_LEVEL });
      res.set('Content-Encoding', encoding);
      return send(packed);
    };
    next();
  };
}

module.exports = { acceptedEncoding, jsonCompression, MIN_COMPRESS_BYTES };
