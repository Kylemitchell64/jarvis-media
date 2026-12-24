'use strict';

/**
 * qBittorrent's torrent list, kept up to date with its sync API
 * (/api/v2/sync/maindata). The first call returns everything; every later call
 * returns only what changed since the last one (a progress number, a speed),
 * so each phone watching Downloads every few seconds and the Plex scanner
 * every five no longer make qBittorrent serialise the full list each time.
 */

/** Callers within this long of the last sync share its answer. */
const DEFAULT_MAX_AGE_MS = 1000;

/** States qBittorrent's own "Completed" filter counts as finished. */
const COMPLETED_STATES = new Set(['uploading', 'stalledUP', 'pausedUP', 'stoppedUP', 'queuedUP', 'forcedUP', 'checkingUP']);

/**
 * @param {object} deps
 * @param {{ call: (endpoint: string) => Promise<any> }} deps.qbt
 * @param {() => number} [deps.now]
 * @param {number} [deps.maxAgeMs]
 */
function createTorrentSync({ qbt, now = Date.now, maxAgeMs = DEFAULT_MAX_AGE_MS }) {
  /** @type {Map<string, Record<string, any>>} */
  const torrents = new Map();
  let rid = 0;
  let syncedAt = -Infinity;
  /** @type {Promise<void> | null} */
  let inFlight = null;

  async function sync() {
    const data = await qbt.call(`/api/v2/sync/maindata?rid=${rid}`);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      rid = 0; // start over next time
      throw new Error('qBittorrent did not return its torrent list');
    }
    if (data.full_update) torrents.clear();
    for (const [hash, changes] of Object.entries(data.torrents || {})) {
      torrents.set(hash, { ...torrents.get(hash), ...changes, hash });
    }
    for (const hash of data.torrents_removed || []) torrents.delete(hash);
    rid = Number(data.rid) || 0;
    syncedAt = now();
  }

  /**
   * Every torrent, newest first, as /torrents/info would list them.
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async function list() {
    if (now() - syncedAt >= maxAgeMs) {
      if (!inFlight) inFlight = sync().finally(() => { inFlight = null; });
      await inFlight;
    }
    return [...torrents.values()].sort((a, b) => (Number(b.added_on) || 0) - (Number(a.added_on) || 0));
  }

  return {
    list,
    /** Finished torrents, as qBittorrent's "Completed" filter lists them. */
    completed: async () => (await list()).filter((t) => COMPLETED_STATES.has(t.state)),
    /** After a change Jarvis made (add, pause, remove), the next list asks qBittorrent again. */
    markStale() {
      syncedAt = -Infinity;
    },
  };
}

module.exports = { createTorrentSync, COMPLETED_STATES };
