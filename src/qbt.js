'use strict';

const { UpstreamError } = require('./errors');

const REQUEST_TIMEOUT_MS = 10000;
const LOGIN_RETRY_MS = 60 * 1000;
const LOGIN_REFUSED = 'qBittorrent refused the login. In qBittorrent: Tools > Options > Web UI, tick "Bypass authentication for clients on localhost" (Setup.cmd sets this).';

/**
 * qBittorrent Web API client. Relies on qBittorrent's "bypass authentication
 * for clients on localhost" setting: the login call only obtains a session
 * cookie, it carries no real credentials.
 *
 * @param {object} deps
 * @param {string} deps.baseUrl
 * @param {(url: string, options?: import('./http').RequestOptions) => Promise<Response>} deps.request
 */
function createQbt({ baseUrl, request }) {
  let cookie = '';
  /** Logged in (with or without a cookie: the localhost bypass may send none). */
  let loggedIn = false;
  /** After a refused login, wait before trying again: qBittorrent bans an address that keeps failing. */
  let retryLoginAt = 0;
  /** @type {Promise<void> | null} */
  let loginInFlight = null;

  // Concurrent callers share one login instead of each starting their own.
  function login() {
    if (Date.now() < retryLoginAt) {
      return Promise.reject(new UpstreamError('qBittorrent', LOGIN_REFUSED));
    }
    if (!loginInFlight) {
      loginInFlight = (async () => {
        const res = await request(`${baseUrl}/api/v2/auth/login`, {
          method: 'POST',
          headers: { Referer: baseUrl, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'username=x&password=x',
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        const setCookie = res.headers.get('set-cookie');
        const answer = (await res.text().catch(() => '')).trim();
        if (!res.ok || /fails/i.test(answer)) {
          retryLoginAt = Date.now() + LOGIN_RETRY_MS;
          loggedIn = false;
          throw new UpstreamError('qBittorrent', LOGIN_REFUSED);
        }
        if (setCookie) cookie = setCookie.split(';')[0];
        loggedIn = true;
      })().finally(() => {
        loginInFlight = null;
      });
    }
    return loginInFlight;
  }

  /**
   * @param {string} endpoint
   * @param {{ method?: string, headers?: Record<string, string>, body?: string | FormData }} [options]
   * @returns {Promise<any>} Parsed JSON when the answer is JSON, otherwise the text
   */
  async function call(endpoint, options = {}) {
    if (!loggedIn) await login();
    const send = async () => {
      const sent = cookie;
      const res = await request(`${baseUrl}${endpoint}`, {
        ...options,
        headers: { Referer: baseUrl, Cookie: sent, ...options.headers },
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      // After qBittorrent restarts it does not know our session: with the
      // localhost bypass it answers anyway, in a new one. Without moving to it,
      // every call gets its own session and no search can be found again.
      const setCookie = res.headers.get('set-cookie');
      if (setCookie && sent === cookie) cookie = setCookie.split(';')[0];
      return res;
    };
    let res = await send();
    // Only 403 means "log in again". A 404 is a real answer (e.g. an unknown
    // search id), and logging in again starts a new qBittorrent session, which
    // silently drops every search still running for the old one.
    if (res.status === 403) {
      await res.arrayBuffer().catch(() => undefined);
      loggedIn = false;
      await login();
      res = await send();
    }
    const text = await res.text();
    // Its refusals are 4xx answers with a text that callers read. An error of
    // its own can come without any text, which would pass for a yes.
    if (res.status >= 500) throw new UpstreamError('qBittorrent', `qBittorrent could not do that (error ${res.status}).`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return { call };
}

module.exports = { createQbt };
