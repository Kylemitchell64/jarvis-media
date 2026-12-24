'use strict';

/** The info-hash of a .torrent file: the name qBittorrent lists it under. */

const crypto = require('node:crypto');

const MAX_DEPTH = 50;

/**
 * Where the bencoded value that starts at `at` ends.
 * @param {Buffer} data @param {number} at @param {number} [depth]
 * @returns {number}
 */
function endOf(data, at, depth = 0) {
  const kind = String.fromCharCode(data[at]);
  if (depth > MAX_DEPTH) throw new Error('nested too deep');
  if (kind === 'i') return data.indexOf('e', at) + 1 || fail();
  if (kind === 'l' || kind === 'd') {
    let next = at + 1;
    while (data[next] !== 0x65) next = endOf(data, next, depth + 1);
    return next + 1;
  }
  const { start, end } = textAt(data, at);
  return end < start ? fail() : end;
}

/** @returns {never} */
function fail() {
  throw new Error('not a .torrent');
}

/** The string "4:info" at `at`: where its text starts and ends. @param {Buffer} data @param {number} at */
function textAt(data, at) {
  const colon = data.indexOf(':', at);
  const length = colon > at && colon - at < 10 ? data.toString('latin1', at, colon) : '';
  if (!/^\d+$/.test(length) || colon + 1 + Number(length) > data.length) return fail();
  return { start: colon + 1, end: colon + 1 + Number(length) };
}

/**
 * @param {ArrayBuffer} file
 * @returns {string | undefined} undefined when it cannot be told, and for a v2 torrent, which is listed under another hash
 */
function torrentFileHash(file) {
  const data = Buffer.from(file);
  try {
    if (data[0] !== 0x64) return undefined;
    let at = 1;
    while (data[at] !== 0x65) {
      const key = textAt(data, at);
      const end = endOf(data, key.end);
      if (data.toString('latin1', key.start, key.end) === 'info') {
        const info = data.subarray(key.end, end);
        return info.includes('12:meta version') ? undefined : crypto.createHash('sha1').update(info).digest('hex');
      }
      at = end;
    }
  } catch { /* not a .torrent */ }
  return undefined;
}

module.exports = { torrentFileHash };
