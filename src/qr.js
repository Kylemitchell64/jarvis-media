'use strict';

const qrcode = require('qrcode-generator');

/**
 * QR codes for the Connect panel, drawn on the server as SVG so no script or
 * outside service is needed. The text encoded is always chosen by the server
 * (the page's public address or a fixed download link), never by a request.
 */

/** Blank modules around the code. The QR standard asks for four. */
const QUIET_ZONE = 4;

/**
 * An SVG document with the code in black on a white square, quiet zone included,
 * so it reads the same on a dark page.
 *
 * The dark modules are drawn as one path, one run of modules per row, which keeps
 * the document small. The error correction level M recovers about 15% damage.
 *
 * @param {string} text ASCII text to encode, e.g. an https:// address
 * @returns {string} the SVG document
 */
function qrSvg(text) {
  const code = qrcode(0, 'M');
  code.addData(text, 'Byte');
  code.make();
  const count = code.getModuleCount();
  const size = count + QUIET_ZONE * 2;
  let path = '';
  for (let row = 0; row < count; row += 1) {
    let col = 0;
    while (col < count) {
      if (!code.isDark(row, col)) {
        col += 1;
        continue;
      }
      const start = col;
      while (col < count && code.isDark(row, col)) col += 1;
      path += `M${start + QUIET_ZONE} ${row + QUIET_ZONE}h${col - start}v1h-${col - start}z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">`
    + `<rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
}

module.exports = { qrSvg, QUIET_ZONE };
