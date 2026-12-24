'use strict';

/**
 * Links handed to qBittorrent come from third-party search sites. qBittorrent
 * would also accept a local file path, a \\host\share path (Windows then sends
 * the user's network credentials to that host), a newline-separated list of
 * several links, or an http address on the home network or this PC. Only a
 * magnet link or an http(s) address on a public host is let through.
 */

const net = require('node:net');

/** @param {string} ip */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || /^fe[89ab]/.test(v) || v.startsWith('::ffff:');
  }
  return false;
}

/**
 * @param {unknown} link
 * @returns {boolean}
 */
function isSafeTorrentLink(link) {
  // Whitespace or control characters could smuggle a second link; a backslash
  // means a Windows or network path.
  // eslint-disable-next-line no-control-regex
  if (typeof link !== 'string' || !link || /[\s\u0000-\u001f\\]/.test(link)) return false;
  if (/^magnet:\?/i.test(link)) return /[?&]xt=urn:bt(ih|mh):[0-9a-z]+/i.test(link);
  let url;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  // "localhost." is the same name as "localhost", so the closing dot goes first.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) return false;
  if (!host.includes('.') && !net.isIP(host)) return false; // a bare name resolves on the home network
  return !isPrivateIp(host);
}

module.exports = { isSafeTorrentLink, isPrivateIp };
