'use strict';

/**
 * Is the WARP tunnel (stack preset "warp", server-tools\install-warp.ps1) up?
 * "Up" means a request sent through its proxy really comes out of Cloudflare
 * WARP: Cloudflare's own trace page says warp=on. Checked at most once a
 * minute; the page shows the result as a dot next to qBittorrent's.
 */

const net = require('node:net');
const tls = require('node:tls');

const CHECK_TTL_MS = 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
const TRACE_HOST = 'www.cloudflare.com';

/**
 * GET https://www.cloudflare.com/cdn-cgi/trace through an HTTP CONNECT proxy.
 * @param {number} port the tunnel's proxy port on 127.0.0.1
 * @returns {Promise<string>} the trace text
 */
function traceThroughProxy(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const fail = (/** @type {any} */ err) => { socket.destroy(); reject(err instanceof Error ? err : new Error(String(err))); };
    socket.setTimeout(TIMEOUT_MS, () => fail(new Error('timed out')));
    socket.once('error', fail);
    // Closed without a word: nothing else would ever come, not even the timeout.
    const closed = () => fail(new Error('the tunnel closed the connection'));
    socket.once('close', closed);
    socket.once('connect', () => socket.write(`CONNECT ${TRACE_HOST}:443 HTTP/1.1\r\nHost: ${TRACE_HOST}:443\r\n\r\n`));
    let head = '';
    const onData = (/** @type {Buffer} */ chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(head)) return fail(new Error(`proxy said ${head.split('\r\n')[0]}`));
      const secure = tls.connect({ socket, servername: TRACE_HOST });
      socket.off('close', closed);
      secure.once('close', closed);
      secure.setTimeout(TIMEOUT_MS, () => { secure.destroy(); fail(new Error('timed out')); });
      secure.once('error', fail);
      let body = '';
      secure.on('data', (/** @type {Buffer} */ d) => { body += d.toString('utf8'); });
      secure.once('end', () => { socket.destroy(); resolve(body); });
      secure.once('secureConnect', () => secure.write(`GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${TRACE_HOST}\r\nConnection: close\r\nUser-Agent: jarvis-media\r\n\r\n`));
    };
    socket.on('data', onData);
  });
}

/**
 * @param {object} deps
 * @param {boolean} deps.configured the stack includes the tunnel
 * @param {number} [deps.port]
 * @param {() => number} [deps.now]
 * @param {(port: number) => Promise<string>} [deps.trace]
 */
function createVpnCheck({ configured, port = 40000, now = Date.now, trace = traceThroughProxy }) {
  /** @type {{ state: 'on' | 'off' | 'unconfigured', checkedAt: number, error?: string } | null} */
  let last = null;
  /** @type {Promise<any> | null} */
  let running = null;

  /** @typedef {{ state: 'on' | 'off' | 'unconfigured', checkedAt: number, error?: string }} VpnState */
  /** @returns {Promise<VpnState>} */
  async function check() {
    if (!configured) return { state: /** @type {const} */ ('unconfigured'), checkedAt: now() };
    try {
      const text = await trace(port);
      return /(^|\n)warp=(on|plus)(\r?\n|$)/.test(text)
        ? { state: /** @type {const} */ ('on'), checkedAt: now() }
        : { state: /** @type {const} */ ('off'), checkedAt: now(), error: 'traffic is not leaving through WARP' };
    } catch (/** @type {any} */ err) {
      return { state: /** @type {const} */ ('off'), checkedAt: now(), error: String(err?.message || err) };
    }
  }

  return {
    /** The latest result, refreshed when older than a minute. */
    async status() {
      if (last && now() - last.checkedAt < CHECK_TTL_MS) return last;
      running ??= check().then((r) => { last = r; return r; }).finally(() => { running = null; });
      return running;
    },
  };
}

module.exports = { createVpnCheck, traceThroughProxy };
