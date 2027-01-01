'use strict';

const { AppError, UpstreamError } = require('./errors');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** How long each kind of TMDB answer stays fresh. */
const TTL = Object.freeze({
  lists: 15 * MINUTE, // trending, popular, discover, now playing, top rated
  search: 5 * MINUTE,
  details: 6 * HOUR,
});
/** How long a past answer may still be served when TMDB cannot be reached. */
const STALE_MS = 24 * HOUR;

const REQUEST_TIMEOUT_MS = 8000;
// Resets on this network come in bursts of a second or more: four retries,
// 0.5 s doubling to 4 s, wait one out where two quick retries all failed.
const REQUEST_RETRIES = 4;
const REQUEST_BACKOFF_MS = 500;

/**
 * TMDB v3 client. Every call is cached, retried on transient failures, guarded
 * by a circuit breaker, and falls back to the last good answer.
 *
 * @param {object} deps
 * @param {string} deps.apiKey Empty when not configured
 * @param {string} deps.baseUrl
 * @param {(url: string, options?: import('./http').RequestOptions) => Promise<Response>} deps.request
 * @param {import('./cache').TtlCache<any>} deps.cache
 * @param {import('./http').CircuitBreaker} deps.breaker
 */
function createTmdb({ apiKey, baseUrl, request, cache, breaker }) {
  /** @param {Record<string, string | number | undefined>} params */
  const queryOf = (params) => {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(params).sort(([a], [b]) => a.localeCompare(b))) {
      if (value !== undefined && value !== '') query.set(name, String(value));
    }
    return query;
  };

  /**
   * What the cache holds for a call, without asking TMDB.
   * @param {string} endpoint
   */
  const peek = (endpoint) => cache.peek(`${endpoint}?${queryOf({})}`);

  /**
   * @param {string} endpoint Path beginning with "/", built from validated parts only
   * @param {Record<string, string | number | undefined>} [params]
   * @param {{ ttlMs?: number, refresh?: boolean, keep?: boolean }} [options] refresh: ask TMDB even if the cached answer is fresh;
   *   keep: false for a large answer the caller reduces itself, which then stays out of the cache
   * @returns {Promise<any>}
   */
  async function get(endpoint, params = {}, { ttlMs = TTL.lists, refresh = false, keep = true } = {}) {
    if (!apiKey) {
      throw new AppError(503, 'TMDB is not set up: add TMDB_API_KEY to .env on the PC', { code: 'tmdb_unconfigured' });
    }
    const query = queryOf(params);
    const cacheKey = `${endpoint}?${query}`;

    const load = async () => {
      // A 404 is a correct answer, not an outage, so it must not trip the breaker.
      const outcome = await breaker.exec(async () => {
        const withKey = new URLSearchParams(query);
        withKey.set('api_key', apiKey);
        const res = await request(`${baseUrl}${endpoint}?${withKey}`, {
          timeoutMs: REQUEST_TIMEOUT_MS,
          retries: REQUEST_RETRIES,
          backoffMs: REQUEST_BACKOFF_MS,
        });
        if (res.status === 404) return { notFound: true, body: null };
        if (res.status === 401) {
          throw new UpstreamError('TMDB', 'TMDB rejected the API key. Check tmdbApiKey in jarvis-config.json (or TMDB_API_KEY in .env).', { status: 502 });
        }
        if (!res.ok) throw new UpstreamError('TMDB', `TMDB answered with an error (HTTP ${res.status})`);
        return { notFound: false, body: await res.json() };
      });
      if (outcome.notFound) throw new AppError(404, 'TMDB has no such title');
      return outcome.body;
    };
    return keep ? cache.wrap(cacheKey, { ttlMs, staleMs: STALE_MS, refresh }, load) : load();
  }

  return { get, peek, configured: Boolean(apiKey) };
}

module.exports = { createTmdb, TTL };
