'use strict';

const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { AppError, UpstreamError } = require('./errors');

const READ_TIMEOUT_MS = 15000; // a full library listing can be slow on a busy PC
const READ_RETRIES = 2;
const DELETE_TIMEOUT_MS = 60000; // Plex removes the files before it answers
const PLEX_REGISTRY_KEY = 'HKCU\\Software\\Plex, Inc.\\Plex Media Server';
/** Where Plex's Linux package keeps the settings Windows has in the registry. */
const PLEX_PREFERENCES = '/var/lib/plexmediaserver/Library/Application Support/Plex Media Server/Preferences.xml';

/**
 * Read the signed-in Plex token from the Windows registry.
 * Resolves to '' when Plex is not installed or not signed in for this user.
 *
 * @returns {Promise<string>}
 */
function readTokenFromRegistry() {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', PLEX_REGISTRY_KEY, '/v', 'PlexOnlineToken'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve('');
        const match = String(stdout).match(/PlexOnlineToken\s+REG_SZ\s+(\S+)/);
        resolve(match ? match[1] : '');
      }
    );
  });
}

/**
 * Read the token from Plex's Preferences.xml (Linux). Resolves to '' when Plex
 * is not signed in, or when this user may not read the file: plex.token in
 * jarvis-config.json is the way in then.
 *
 * @param {string} [file]
 * @returns {Promise<string>}
 */
async function readTokenFromPreferences(file = PLEX_PREFERENCES) {
  try {
    return (await fs.promises.readFile(file, 'utf8')).match(/\sPlexOnlineToken="([^"\s]+)"/)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** @returns {Promise<string>} */
const readLocalToken = () => (process.platform === 'win32' ? readTokenFromRegistry() : readTokenFromPreferences());

/**
 * Plex Media Server client. The token lives only in this closure: it is sent
 * to Plex as a header and never logged, returned, or placed in a URL.
 *
 * @param {object} deps
 * @param {string} deps.baseUrl
 * @param {(url: string, options?: import('./http').RequestOptions) => Promise<Response>} deps.request
 * @param {string} [deps.token] Explicit token; otherwise `readToken` is used
 * @param {() => Promise<string>} [deps.readToken]
 */
function createPlex({ baseUrl, request, token = '', readToken = readLocalToken }) {
  /** @type {Promise<string> | null} */
  let tokenPromise = token ? Promise.resolve(token) : null;

  async function getToken() {
    if (!tokenPromise) tokenPromise = readToken();
    const value = await tokenPromise;
    if (!value) {
      tokenPromise = null; // look again next time; Plex may be signed in later
      throw new AppError(503, 'Plex is not connected: sign in to Plex on the PC, or set PLEX_TOKEN in .env', {
        code: 'plex_unconfigured',
      });
    }
    return value;
  }

  /**
   * @param {string} endpoint Path beginning with "/", built from validated parts only
   * @param {import('./http').RequestOptions} [options]
   */
  async function raw(endpoint, options = {}) {
    const value = await getToken();
    const res = await request(`${baseUrl}${endpoint}`, {
      timeoutMs: READ_TIMEOUT_MS,
      retries: READ_RETRIES,
      ...options,
      headers: { 'X-Plex-Token': value, Accept: 'application/json', ...options.headers },
    });
    if (res.status === 401) {
      tokenPromise = null;
      await res.arrayBuffer().catch(() => undefined);
      throw new UpstreamError('Plex', 'Plex rejected the saved sign-in. Sign in to Plex on the PC again.');
    }
    return res;
  }

  /**
   * @param {string} endpoint
   * @returns {Promise<any>} The response's MediaContainer
   */
  async function json(endpoint) {
    const res = await raw(endpoint);
    if (!res.ok) throw new UpstreamError('Plex', `Plex answered with an error (HTTP ${res.status})`);
    const body = await res.json();
    return body?.MediaContainer ?? {};
  }

  /**
   * Delete a library item and its files. Never retried.
   * @param {string} ratingKey digits only, or "<digits>/media/<digits>" for one of its versions
   */
  function deleteItem(ratingKey) {
    return raw(`/library/metadata/${ratingKey}`, { method: 'DELETE', timeoutMs: DELETE_TIMEOUT_MS, retries: 0 });
  }

  /** @returns {Promise<boolean>} */
  async function hasToken() {
    try {
      await getToken();
      return true;
    } catch {
      return false;
    }
  }

  return { json, raw, deleteItem, hasToken };
}

module.exports = { createPlex, readTokenFromRegistry, readTokenFromPreferences };
