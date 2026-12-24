'use strict';

/**
 * Small in-memory cache with three jobs:
 *  - serve a fresh value without calling the loader (TTL),
 *  - share one loader call between concurrent requests for the same key,
 *  - fall back to the last good value when the loader fails (stale-if-error),
 *  - reload a fresh value on request, so a background job can keep it warm.
 * Least-recently-used entries are dropped once `maxEntries` is reached.
 *
 * @template V
 */
class TtlCache {
  /** @param {{ maxEntries?: number, now?: () => number }} [options] */
  constructor({ maxEntries = 500, now = Date.now } = {}) {
    this.maxEntries = maxEntries;
    this.now = now;
    /** @type {Map<string, { value: V, freshUntil: number, staleUntil: number }>} */
    this.entries = new Map();
    /** @type {Map<string, Promise<V>>} */
    this.inFlight = new Map();
  }

  get size() {
    return this.entries.size;
  }

  /**
   * @param {string} key
   * @returns {{ value: V, fresh: boolean } | undefined} undefined once even the stale window has passed
   */
  peek(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = this.now();
    if (now >= entry.staleUntil) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key); // re-insert to mark as most recently used
    this.entries.set(key, entry);
    return { value: entry.value, fresh: now < entry.freshUntil };
  }

  /**
   * @param {string} key
   * @param {V} value
   * @param {number} ttlMs How long the value counts as fresh
   * @param {number} [staleMs] Extra time it may still be used if a refresh fails
   */
  set(key, value, ttlMs, staleMs = 0) {
    const now = this.now();
    this.entries.delete(key);
    this.entries.set(key, { value, freshUntil: now + ttlMs, staleUntil: now + ttlMs + staleMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** @param {string} key */
  delete(key) {
    this.entries.delete(key);
  }

  /** What is being loaded now was asked for before this, so it is not kept either. */
  clear() {
    this.entries.clear();
    this.inFlight.clear();
  }

  /**
   * @param {string} key
   * @param {{ ttlMs: number, staleMs?: number, refresh?: boolean }} policy
   *   refresh: load again even when fresh (a background warm); a failure still falls back to the cached value
   * @param {() => Promise<V>} loader
   * @returns {Promise<V>}
   */
  async wrap(key, { ttlMs, staleMs = 0, refresh = false }, loader) {
    const cached = this.peek(key);
    if (cached?.fresh && !refresh) return cached.value;

    let pending = this.inFlight.get(key);
    if (!pending) {
      /** @type {Promise<V>} */
      const loading = loader()
        .then((value) => {
          if (this.inFlight.get(key) === loading) this.set(key, value, ttlMs, staleMs);
          return value;
        })
        .finally(() => { if (this.inFlight.get(key) === loading) this.inFlight.delete(key); });
      pending = loading;
      this.inFlight.set(key, loading);
    }

    try {
      return await pending;
    } catch (err) {
      if (cached) return cached.value; // stale, but better than an error page
      throw err;
    }
  }
}

exports.TtlCache = TtlCache;
