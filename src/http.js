'use strict';

const { AppError, UpstreamError, CircuitOpenError } = require('./errors');

/** Statuses that usually mean "try again", not "you asked wrong". */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 4000;

/** @param {number} ms */
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Delay before the next attempt: the server's Retry-After if it sent one,
 * otherwise exponential backoff with "equal jitter" (half fixed, half random).
 *
 * @param {number} attempt 0 for the first retry
 * @param {{ backoffMs: number, maxBackoffMs: number, random: () => number }} policy
 * @param {string | null} [retryAfter] Retry-After header value, in seconds
 */
function retryDelay(attempt, policy, retryAfter) {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, policy.maxBackoffMs);
  }
  const ceiling = Math.min(policy.backoffMs * 2 ** attempt, policy.maxBackoffMs);
  return Math.round(ceiling / 2 + (policy.random() * ceiling) / 2);
}

/**
 * @typedef {object} RequestOptions
 * @property {string} [method]
 * @property {Record<string, string>} [headers]
 * @property {string | FormData} [body]
 * @property {RequestRedirect} [redirect] 'manual' to read a redirect (e.g. to a magnet link) instead of following it
 * @property {number} [timeoutMs] Per attempt
 * @property {boolean} [stream] The timeout covers only the wait for headers, so the body can stay open (an event stream)
 * @property {AbortSignal} [signal] Ends the request (and a stream) early
 * @property {number} [retries] Extra attempts, used for GET and HEAD only
 * @property {number} [backoffMs]
 * @property {number} [maxBackoffMs]
 */

/**
 * One fetch with its timeout. For a stream the timer stops once headers arrive.
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ timeoutMs: number, stream: boolean, callerSignal?: AbortSignal }} options
 */
async function attemptFetch(fetchImpl, url, init, { timeoutMs, stream, callerSignal }) {
  if (!stream) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetchImpl(url, { ...init, signal: callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('No headers in time', 'TimeoutError')), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build a fetch wrapper for one dependency with a timeout on every attempt and
 * retries for idempotent requests. A non-retryable response is returned as-is
 * for the caller to interpret; only "could not get any answer" throws.
 *
 * @param {{ service: string, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<unknown>, random?: () => number, trial?: boolean }} deps
 * @returns {(url: string, options?: RequestOptions) => Promise<Response>}
 */
function createRequest({ service, fetchImpl = fetch, sleep = defaultSleep, random = Math.random, trial = false }) {
  return async function request(url, options = {}) {
    // A trial copy reaches no other program or service, so its checks cannot change anything.
    if (trial) throw new AppError(503, `${service} is not contacted by a trial copy`);
    const {
      timeoutMs = DEFAULT_TIMEOUT_MS,
      retries = 0,
      backoffMs = DEFAULT_BACKOFF_MS,
      maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
      stream = false,
      signal: callerSignal,
      ...init
    } = options;
    const method = (init.method || 'GET').toUpperCase();
    const attempts = IDEMPOTENT_METHODS.has(method) ? retries + 1 : 1;
    const policy = { backoffMs, maxBackoffMs, random };

    /** @type {any} */
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const isLast = attempt === attempts - 1;
      try {
        const res = await attemptFetch(fetchImpl, url, init, { timeoutMs, stream, callerSignal });
        if (isLast || !RETRYABLE_STATUS.has(res.status)) return res;
        const delay = retryDelay(attempt, policy, res.headers.get('retry-after'));
        await res.arrayBuffer().catch(() => undefined); // release the connection
        await sleep(delay);
      } catch (err) {
        lastError = err;
        if (isLast) break;
        await sleep(retryDelay(attempt, policy));
      }
    }

    const timedOut = lastError?.name === 'TimeoutError' || lastError?.name === 'AbortError';
    throw new UpstreamError(
      service,
      timedOut ? `${service} did not answer in time` : `${service} is unreachable`,
      { status: timedOut ? 504 : 502, cause: lastError }
    );
  };
}

/**
 * Minimal circuit breaker. After `failureThreshold` failures in a row it stops
 * calling the dependency for `cooldownMs`, then lets one trial call through.
 */
class CircuitBreaker {
  /**
   * @param {{ service: string, failureThreshold?: number, cooldownMs?: number, now?: () => number }} options
   */
  constructor({ service, failureThreshold = 5, cooldownMs = 30000, now = Date.now }) {
    this.service = service;
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.failures = 0;
    this.openedAt = 0;
    this.trialInFlight = false;
  }

  /** @returns {'closed' | 'open' | 'half-open'} */
  get state() {
    if (this.failures < this.failureThreshold) return 'closed';
    return this.now() - this.openedAt >= this.cooldownMs ? 'half-open' : 'open';
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async exec(fn) {
    const state = this.state;
    if (state === 'open' || (state === 'half-open' && this.trialInFlight)) {
      throw new CircuitOpenError(this.service);
    }
    const isTrial = state === 'half-open';
    if (isTrial) this.trialInFlight = true;
    try {
      const result = await fn();
      this.failures = 0;
      return result;
    } catch (err) {
      this.failures += 1;
      if (this.failures >= this.failureThreshold) this.openedAt = this.now();
      throw err;
    } finally {
      if (isTrial) this.trialInFlight = false;
    }
  }
}

exports.createRequest = createRequest;
exports.CircuitBreaker = CircuitBreaker;
exports.retryDelay = retryDelay;
exports.RETRYABLE_STATUS = RETRYABLE_STATUS;
