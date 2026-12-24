'use strict';

/**
 * Listens to Plex's own event stream, so caches of Plex answers can be kept
 * for longer and still drop the moment Plex changes: an item added or deleted
 * (in Jarvis, the Plex app, or a scan), or playback paused or stopped, which
 * moves Continue Watching. When the stream is down, callers fall back to their
 * short TTLs, as before.
 */

const EVENTS_PATH = '/:/eventsource/notifications?filters=timeline,activity,playing';
const CONNECT_TIMEOUT_MS = 10 * 1000;
/** Plex pings every few seconds; this much silence means the stream is dead. */
const IDLE_LIMIT_MS = 90 * 1000;
const FIRST_RETRY_MS = 5 * 1000;
const MAX_RETRY_MS = 5 * 60 * 1000;
/** A scan or a season delete is a burst of events; act once it settles. */
const SETTLE_MS = 2 * 1000;

/**
 * @param {object} deps
 * @param {{ raw: (endpoint: string, options?: import('./http').RequestOptions) => Promise<Response> }} deps.plex
 * @param {() => void} deps.onLibraryChange items were added, changed or removed
 * @param {() => void} deps.onHomeChange playback paused or stopped (Continue Watching moved)
 * @param {import('./logger').Logger} [deps.logger]
 * @param {{ idleLimitMs?: number, settleMs?: number, firstRetryMs?: number }} [deps.timing] shorter waits for tests
 */
function createPlexEvents({ plex, onLibraryChange, onHomeChange, logger, timing = {} }) {
  const idleLimitMs = timing.idleLimitMs ?? IDLE_LIMIT_MS;
  const settleMs = timing.settleMs ?? SETTLE_MS;
  const firstRetryMs = timing.firstRetryMs ?? FIRST_RETRY_MS;

  let connected = false;
  let stopped = true;
  let failures = 0;
  /** @type {AbortController | null} */
  let current = null;
  /** @type {NodeJS.Timeout | null} */
  let retryTimer = null;
  /** @type {{ library: NodeJS.Timeout | null, home: NodeJS.Timeout | null }} */
  const settle = { library: null, home: null };

  /** @param {'library' | 'home'} which */
  function soon(which) {
    if (settle[which]) return;
    const t = setTimeout(() => {
      settle[which] = null;
      if (which === 'library') {
        onLibraryChange();
        onHomeChange(); // Recently Added lives in the home cache
      } else {
        onHomeChange();
      }
    }, settleMs);
    t.unref?.();
    settle[which] = t;
  }

  /**
   * @param {string} event
   * @param {string} data
   */
  function handle(event, data) {
    if (event === 'timeline') soon('library');
    else if (event === 'activity' && /"event"\s*:\s*"ended"/.test(data) && /"type"\s*:\s*"library\./.test(data)) soon('library');
    else if (event === 'playing' && /"state"\s*:\s*"(stopped|paused)"/.test(data)) soon('home');
  }

  async function connect() {
    retryTimer = null;
    if (stopped) return;
    const controller = new AbortController();
    current = controller;
    /** @type {NodeJS.Timeout | undefined} */
    let idle;
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(), idleLimitMs);
      idle.unref?.();
    };
    try {
      const res = await plex.raw(EVENTS_PATH, {
        stream: true,
        signal: controller.signal,
        timeoutMs: CONNECT_TIMEOUT_MS,
        retries: 0,
        headers: { Accept: 'text/event-stream' },
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      resetIdle();
      connected = true;
      if (failures) logger?.info('Plex event stream connected again');
      failures = 0;
      // Anything missed while disconnected is unknown, so start from fresh answers.
      onLibraryChange();
      onHomeChange();

      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body))) {
        resetIdle();
        buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = 'message';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          handle(event, data.join('\n'));
        }
      }
      throw new Error('stream ended');
    } catch (err) {
      if (stopped) return;
      // Answers cached while the stream was up were kept for long; drop them.
      if (connected) {
        onLibraryChange();
        onHomeChange();
      }
      failures += 1;
      if (failures === 1) {
        logger?.warn('Plex event stream lost; caches fall back to short lifetimes until it is back', {
          error: String(err instanceof Error ? err.message : err),
        });
      }
    } finally {
      clearTimeout(idle);
      connected = false; // after the catch, which needs to know whether we were up
      if (current === controller) current = null;
    }
    if (stopped) return;
    const wait = Math.min(firstRetryMs * 2 ** (failures - 1), MAX_RETRY_MS);
    retryTimer = setTimeout(() => void connect(), wait);
    retryTimer.unref?.();
  }

  return {
    /** Whether Plex is telling us about changes right now. */
    connected: () => connected,
    start() {
      if (!stopped) return;
      stopped = false;
      void connect();
    },
    stop() {
      stopped = true;
      current?.abort();
      if (retryTimer) clearTimeout(retryTimer);
      for (const t of Object.values(settle)) if (t) clearTimeout(t);
      settle.library = settle.home = null;
    },
  };
}

module.exports = { createPlexEvents };
