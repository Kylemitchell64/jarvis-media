'use strict';

/**
 * Jellyfin, which runs beside Plex on the same folders (see
 * scripts/admin/enable-jellyfin.ps1). Jarvis tells it about new and removed
 * folders, reports whether it is up, finds a title by its TMDB id so the page
 * can offer "Play in Jellyfin", and reads the library for the Library tab. The
 * API key is sent in a header only and never appears in an error.
 */

const { UpstreamError } = require('./errors');

const CLIENT = 'MediaBrowser Client="Jarvis Media", Device="Jarvis", DeviceId="jarvis-media", Version="1"';
const TYPE_TO_KIND = { movie: 'Movie', tv: 'Series' };
const TMDB_ID = /^\d{1,10}$/;
// Jellyfin's server id: 32 hex characters.
const SERVER_ID = /^[0-9a-f]{32}$/i;
const ITEM_ID = /^[0-9a-f]{32}$/i;
// A page of episodes with their file sizes is the heaviest answer; give it room.
const LIST_TIMEOUT_MS = 30 * 1000;
const LIST_PAGE_SIZE = 500;
// 100,000 titles at most; a library this size is not a home library.
const LIST_MAX_PAGES = 200;

/**
 * @param {object} deps
 * @param {string} deps.baseUrl Where Jarvis reaches Jellyfin, e.g. http://127.0.0.1:8096
 * @param {string} deps.apiKey Empty when Jellyfin is not set up
 * @param {string} deps.publicUrl Address people open Jellyfin at, e.g. https://jarvis.example.ts.net:8920
 * @param {ReturnType<typeof import('./http').createRequest>} deps.request
 * @param {import('./logger').Logger} [deps.logger]
 */
function createJellyfin({ baseUrl, apiKey, publicUrl, request, logger }) {
  const configured = Boolean(apiKey && baseUrl);
  /** @type {string} */
  let serverId = '';

  /**
   * One request to Jellyfin. The caller decides what a failure means.
   * @param {string} path
   * @param {{ method?: string, body?: unknown, retries?: number, timeoutMs?: number }} [options]
   */
  async function send(path, { method = 'GET', body, retries, timeoutMs } = {}) {
    if (!configured) throw new UpstreamError('Jellyfin', 'Jellyfin is not set up');
    /** @type {Record<string, string>} */
    const headers = { Authorization: `${CLIENT}, Token="${apiKey}"` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return request(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      retries,
      timeoutMs,
    });
  }

  /**
   * @param {string} path
   * @param {{ method?: string, body?: unknown, retries?: number, timeoutMs?: number }} [options]
   */
  async function call(path, options = {}) {
    const res = await send(path, options);
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new UpstreamError('Jellyfin', `Jellyfin answered HTTP ${res.status}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  /** @returns {Promise<'ok' | 'down' | 'unconfigured'>} */
  async function status() {
    if (!configured) return 'unconfigured';
    try {
      const info = await call('/System/Info', { retries: 0 });
      if (typeof info?.Id === 'string' && SERVER_ID.test(info.Id)) serverId = info.Id;
      return 'ok';
    } catch {
      return 'down';
    }
  }

  /**
   * Tell Jellyfin a folder changed (a download finished, or something was deleted).
   * @param {string} folder
   * @param {'Created' | 'Modified' | 'Deleted'} [kind]
   */
  async function folderChanged(folder, kind = 'Created') {
    if (!configured) return false;
    await call('/Library/Media/Updated', { method: 'POST', body: { Updates: [{ Path: folder, UpdateType: kind }] }, retries: 0 });
    logger?.info('told Jellyfin about a folder', { folder, kind });
    return true;
  }

  /** Scan every library (the Library tab's Refresh). */
  async function scanAll() {
    if (!configured) return false;
    await call('/Library/Refresh', { method: 'POST', retries: 0 });
    return true;
  }

  /** Whether somebody is watching something. @returns {Promise<boolean>} */
  async function playing() {
    if (!configured) return false;
    const list = await call('/Sessions');
    return (Array.isArray(list) ? list : []).some((s) => s?.NowPlayingItem);
  }

  /** Files of films and episodes that the owner (an administrator there) has watched. @returns {Promise<Set<string>>} */
  async function watchedFiles() {
    /** @type {Set<string>} */
    const files = new Set();
    if (!configured) return files;
    const users = await call('/Users');
    for (const user of Array.isArray(users) ? users : []) {
      if (!user?.Policy?.IsAdministrator || !ITEM_ID.test(String(user.Id))) continue;
      const found = await call(`/Items?${new URLSearchParams({ userId: user.Id, Recursive: 'true', IsPlayed: 'true', IncludeItemTypes: 'Movie,Episode', Fields: 'Path' })}`);
      for (const item of found?.Items || []) if (item?.Path && item.UserData?.Played) files.add(String(item.Path));
    }
    return files;
  }

  /** The libraries and their folders. @returns {Promise<{ name: string, type: string, paths: string[] }[]>} */
  async function folders() {
    const list = await call('/Library/VirtualFolders');
    return (Array.isArray(list) ? list : []).map((l) => ({ name: String(l?.Name || ''), type: String(l?.CollectionType || ''), paths: (l?.Locations || []).map(String) }));
  }
  /** Neither scans by itself. The files are not touched. @param {string} name the library @param {string} folder */
  const addFolder = (name, folder) => call('/Library/VirtualFolders/Paths?refreshLibrary=false', { method: 'POST', body: { Name: name, PathInfo: { Path: folder } }, retries: 0 });
  /** @param {string} name the library @param {string} folder */
  const removeFolder = (name, folder) => call(`/Library/VirtualFolders/Paths?${new URLSearchParams({ name, path: folder, refreshLibrary: 'false' })}`, { method: 'DELETE', retries: 0 });

  /**
   * The page address of an item (the Jellyfin web app), on the public address.
   * Only ever built from a validated id.
   * @param {string} itemId
   */
  function webUrl(itemId) {
    const base = (publicUrl || baseUrl).replace(/\/+$/, '');
    const server = serverId ? `&serverId=${serverId}` : '';
    return `${base}/web/#/details?id=${itemId}${server}`;
  }

  /**
   * The Jellyfin item for a TMDB title, or null when Jellyfin does not have it.
   * @param {'movie' | 'tv'} type
   * @param {number} tmdbId
   * @returns {Promise<{ id: string, url: string } | null>}
   */
  async function findByTmdb(type, tmdbId) {
    const id = String(tmdbId);
    if (!configured || !TMDB_ID.test(id)) return null;
    if (!serverId) await status();
    const kind = TYPE_TO_KIND[type];
    const query = new URLSearchParams({
      Recursive: 'true',
      IncludeItemTypes: kind,
      AnyProviderIdEquals: `tmdb.${id}`,
      Fields: 'ProviderIds',
      Limit: '5',
    });
    const found = await call(`/Items?${query}`);
    // Check the id ourselves: an older Jellyfin ignores the filter and lists everything.
    const item = (found?.Items || []).find((/** @type {any} */ i) => i?.Type === kind && String(i?.ProviderIds?.Tmdb ?? '') === id);
    if (!item || typeof item.Id !== 'string' || !ITEM_ID.test(item.Id)) return null;
    return { id: item.Id, url: webUrl(item.Id) };
  }

  /**
   * The page address of one item, for "Play in Jellyfin" from the Library tab.
   * @param {string} itemId
   * @returns {Promise<string | null>}
   */
  async function openUrl(itemId) {
    if (!configured || !ITEM_ID.test(itemId)) return null;
    if (!serverId) await status();
    return webUrl(itemId);
  }

  /**
   * Every movie, show and episode, a page at a time. Only the fields the
   * Library needs are asked for: Jellyfin sends the rest of each item otherwise.
   * @param {'Movie' | 'Series' | 'Episode'} type
   * @param {string} fields comma-separated Jellyfin field names
   * @returns {Promise<any[]>}
   */
  async function listAll(type, fields) {
    /** @type {any[]} */
    const out = [];
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      const query = new URLSearchParams({
        Recursive: 'true',
        IncludeItemTypes: type,
        // Placeholders for episodes that are not on disk are not in the library.
        IsVirtualItem: 'false',
        Fields: fields,
        EnableImageTypes: 'Primary',
        ImageTypeLimit: '1',
        StartIndex: String(out.length),
        Limit: String(LIST_PAGE_SIZE),
      });
      const found = await call(`/Items?${query}`, { retries: 1, timeoutMs: LIST_TIMEOUT_MS });
      const items = Array.isArray(found?.Items) ? found.Items : [];
      out.push(...items);
      const total = Number(found?.TotalRecordCount) || 0;
      if (!items.length || out.length >= total) break;
    }
    return out;
  }

  /**
   * The raw library items the Library tab is built from.
   * @returns {Promise<{ movies: any[], series: any[], episodes: any[] }>}
   */
  async function listLibrary() {
    const [movies, series, episodes] = await Promise.all([
      listAll('Movie', 'MediaSources,ProviderIds,DateCreated'),
      listAll('Series', 'ProviderIds,DateCreated'),
      listAll('Episode', 'MediaSources'),
    ]);
    return { movies, series, episodes };
  }

  /** What a title's page says about the copy on disk; empty for one that is gone. @param {string} itemId */
  async function titleInfo(itemId) {
    const found = ITEM_ID.test(itemId) ? await call(`/Items?${new URLSearchParams({ Ids: itemId, Fields: 'Overview,MediaSources' })}`) : null;
    const item = found?.Items?.[0];
    const streams = item?.MediaSources?.[0]?.MediaStreams || [];
    const of = (/** @type {string} */ type) => streams.filter((/** @type {any} */ s) => s?.Type === type);
    const [video] = of('Video');
    const [audio] = of('Audio');
    return {
      summary: String(item?.Overview || ''),
      video: String(video?.Codec || '').toUpperCase(),
      audio: [String(audio?.Codec || '').toUpperCase(), audio?.Channels ? `${Number(audio.Channels)}ch` : ''].filter(Boolean).join(' '),
      subtitles: [...new Set(of('Subtitle').map((/** @type {any} */ s) => String(s.Language || 'Unknown')))],
    };
  }

  /**
   * A poster, as Jellyfin resizes it. The response is returned for the caller
   * to check, so a missing poster can be a 404 rather than an outage.
   * @param {string} itemId
   * @param {number} width
   * @returns {Promise<Response>}
   */
  async function image(itemId, width) {
    if (!ITEM_ID.test(itemId)) throw new UpstreamError('Jellyfin', 'Not a Jellyfin item id');
    return send(`/Items/${itemId}/Images/Primary?maxWidth=${width}&quality=90`, { retries: 1 });
  }

  /**
   * Identify a title as the given TMDB one (Jellyfin's "Identify"), and refresh its details and images.
   * @param {string} itemId
   * @param {number} tmdbId
   */
  async function identify(itemId, tmdbId) {
    if (!configured || !ITEM_ID.test(itemId) || !TMDB_ID.test(String(tmdbId))) return false;
    await call(`/Items/RemoteSearch/Apply/${itemId}?ReplaceAllImages=true`, {
      method: 'POST',
      body: { ProviderIds: { Tmdb: String(tmdbId) }, SearchProviderName: 'TheMovieDb' },
    });
    return true;
  }

  /**
   * Every movie and show, with where it is on disk and the ids Jellyfin gave it.
   * @returns {Promise<{ id: string, type: 'movie' | 'tv', path: string, tmdbId: string }[]>}
   */
  async function listTitles() {
    if (!configured) return [];
    const query = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: 'Movie,Series', Fields: 'ProviderIds,Path' });
    const found = await call(`/Items?${query}`);
    return (found?.Items || [])
      .filter((/** @type {any} */ i) => typeof i?.Id === 'string' && typeof i?.Path === 'string' && (i.Type === 'Movie' || i.Type === 'Series'))
      .map((/** @type {any} */ i) => ({
        id: i.Id,
        type: i.Type === 'Movie' ? 'movie' : 'tv',
        path: i.Path,
        tmdbId: String(i.ProviderIds?.Tmdb ?? ''),
      }));
  }

  return { configured, status, folderChanged, scanAll, playing, watchedFiles, findByTmdb, openUrl, listLibrary, titleInfo, image, listTitles, identify, folders, addFolder, removeFolder };
}

module.exports = { createJellyfin };
